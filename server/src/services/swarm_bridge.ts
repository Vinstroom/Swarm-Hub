import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { nowIso, type Db } from '../db/db.ts';
import type { EventBus } from '../lib/events.ts';
import { errorMessage, HubError, sleep } from '../lib/util.ts';
import { FREQUENCY_ORDER, FREQUENCY_PRESETS, type ChannelRow, type ChannelService, type Frequency } from './channels.ts';

export interface BotLogRow {
  id: string;
  profile_id: string;
  batch_id: string | null;
  stream_id: string | null;
  stream_url: string | null;
  channel_id: string | null;
  broadcast_id: string | null;
  text: string;
  trigger_text: string | null;
  delay_ms: number | null;
  model: string | null;
  status: 'emitted' | 'discarded';
  reason: string | null;
  detail: string | null;
  created_at: string;
}

export interface BatchSwarmRow {
  batch_id: string;
  stream_url: string;
  stream_id: string | null;
  mode: 'logs_only' | 'browser_and_logs';
  target_selector: string | null;
  status: 'active' | 'stopped' | 'error';
  error: string | null;
  updated_at: string;
}

export interface BatchSwarmStatus extends BatchSwarmRow {
  listen_state?: string | null;
  listen_bytes?: number;
  listen_finals?: number;
  listen_error?: string | null;
}

export interface ListenLive {
  state: string | null;
  bytes: number;
  finals: number;
  error: string | null;
}

interface AgentMessage {
  type?: string;
  id?: string;
  agent_id?: string;
  stream_id?: string;
  text?: string;
  delay_ms?: number;
  created_at?: string;
  at?: string;
  reason?: string;
  similar_to?: string;
  by?: string;
  trigger?: string | { text?: string };
  llm?: { model?: string };
}

interface ListenMessage {
  type?: string;
  stream_id?: string;
  seq?: number;
  data?: {
    id?: string;
    text?: string;
    lang?: string | null;
    wall?: { start?: string; end?: string };
    confidence?: number | null;
  };
}

/** Decisiones de Agents que guardamos como "lo pensó pero no lo dijo" (solo las que traen texto). */
const DISCARD_REASONS = new Set(['duplicate']);

export class SwarmBridge {
  #db: Db;
  #events: EventBus;
  #channels: ChannelService;
  #listenUrl: string | null;
  #agentsUrl: string | null;
  #sockets = new Set<WebSocket>();
  #abort: AbortController | null = null;
  #timers: NodeJS.Timeout[] = [];
  #syncChain: Promise<void> = Promise.resolve();

  constructor(
    db: Db,
    events: EventBus,
    channels: ChannelService,
    opts: { listenUrl: string | null; agentsUrl: string | null },
  ) {
    this.#db = db;
    this.#events = events;
    this.#channels = channels;
    this.#listenUrl = opts.listenUrl ? opts.listenUrl.replace(/\/+$/, '') : null;
    this.#agentsUrl = opts.agentsUrl ? opts.agentsUrl.replace(/\/+$/, '') : null;
  }

  start(): void {
    if (this.#abort) return;
    this.#abort = new AbortController();
    const signal = this.#abort.signal;
    if (this.#agentsUrl) {
      void this.#wsLoop(`${this.#agentsUrl.replace(/^http/i, 'ws')}/ws?types=agent.output,agent.decision`, signal, {
        onOpen: () => void this.#syncActiveAgents().catch(() => {}),
        onMessage: (raw) => this.#onAgentMessage(raw),
      });
    }
    if (this.#listenUrl) {
      void this.#wsLoop(`${this.#listenUrl.replace(/^http/i, 'ws')}/ws?types=transcript.final`, signal, {
        onOpen: () => void this.backfillTranscripts().catch(() => {}),
        onMessage: (raw) => this.#onListenMessage(raw),
      });
    }
    const lease = setInterval(() => void this.#renewLeases(), 45_000);
    const sweep = setInterval(() => this.#channels.sweep(), 60_000);
    lease.unref();
    sweep.unref();
    this.#timers.push(lease, sweep);
  }

  stop(): void {
    this.#abort?.abort();
    this.#abort = null;
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    for (const ws of this.#sockets) ws.close(1000, 'hub shutdown');
    this.#sockets.clear();
  }

  async status() {
    const ping = async (url: string | null) => {
      if (!url) return { configured: false, ok: false, url: null };
      try {
        const res = await fetch(`${url}/api/v1/health`, { signal: AbortSignal.timeout(1500) });
        return { configured: true, ok: res.ok, url };
      } catch {
        return { configured: true, ok: false, url };
      }
    };
    const [listen, agents] = await Promise.all([ping(this.#listenUrl), ping(this.#agentsUrl)]);
    return { listen, agents };
  }

  // ----- logs de perfiles ------------------------------------------------------

  clearLogs(profileId: string): void {
    this.#db.prepare('DELETE FROM profile_bot_logs WHERE profile_id = ?').run(profileId);
    this.#events.emit({ type: 'profile.log', profileId });
    this.#events.emit({ type: 'profiles.changed', ids: [profileId] });
  }

  // ----- canales -----------------------------------------------------------------

  async #listenStatus(streamId: string): Promise<ListenLive | null> {
    if (!this.#listenUrl) return null;
    try {
      const res = await fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(streamId)}`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return null;
      const st = (await res.json()) as { state?: string; finals?: number; status?: { reason?: string | null }; metrics?: { bytes?: number } };
      return { state: st.state ?? null, bytes: st.metrics?.bytes ?? 0, finals: st.finals ?? 0, error: st.status?.reason ?? null };
    } catch {
      return null;
    }
  }

  /** Estado en vivo de Listen para un canal que está escuchando (null si no aplica o Listen no responde). */
  async channelLive(c: ChannelRow): Promise<ListenLive | null> {
    if (c.listen_state !== 'listening' || !c.stream_id) return null;
    return this.#listenStatus(c.stream_id);
  }

  async startChannel(channelId: string, profileIds?: string[]): Promise<ChannelRow> {
    if (!this.#listenUrl) {
      throw new HubError(503, 'swarm_unconfigured', 'Configura HUB_LISTEN_URL para poder escuchar canales');
    }
    if (profileIds) this.#channels.setProfiles(channelId, profileIds);
    const c = this.#channels.row(channelId);
    if (profileIds?.length && !this.#agentsUrl) {
      throw new HubError(503, 'swarm_unconfigured', 'Configura HUB_AGENTS_URL para que los perfiles participen');
    }

    try {
      const res = await fetch(`${this.#listenUrl}/api/v1/streams`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: c.url,
          label: c.name.slice(0, 60),
          ...(c.language ? { language: c.language } : {}),
          keep: 'lease',
          lease_ttl_s: 120,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new HubError(502, 'listen_error', `Swarm Listen (${res.status}): ${await res.text()}`);
      const dto = (await res.json()) as { stream_id: string };
      this.#channels.setListenState(channelId, 'listening', null, dto.stream_id);
    } catch (err) {
      const msg = errorMessage(err);
      this.#channels.setListenState(channelId, 'error', msg);
      throw err instanceof HubError ? err : new HubError(502, 'listen_unreachable', `No se pudo contactar con Swarm Listen: ${msg}`);
    }

    await this.#syncActiveAgents().catch((err) => {
      this.#channels.setListenState(channelId, 'listening', `Agents: ${errorMessage(err)}`);
    });
    void this.backfillTranscripts([this.#channels.row(channelId)]).catch(() => {});
    return this.#channels.row(channelId);
  }

  async stopChannel(channelId: string): Promise<ChannelRow> {
    const c = this.#channels.row(channelId);
    this.#channels.setListenState(channelId, 'idle');
    if (c.stream_id) {
      // Un lote antiguo con escucha sobre este mismo stream también cuenta como "escuchar este canal": si no se
      // detuviera aquí, el stream seguiría transcribiéndose (y gastando GPU) aunque el canal figure como detenido.
      const legacy = this.#db
        .prepare("SELECT batch_id FROM batch_swarms WHERE stream_id = ? AND status = 'active'")
        .all(c.stream_id) as Array<{ batch_id: string }>;
      for (const b of legacy) await this.stopBatchSwarm(b.batch_id);
      await this.#releaseStream(c.stream_id);
    }
    await this.#syncActiveAgents().catch(() => {});
    return this.#channels.row(channelId);
  }

  /** Reenvía a Agents personas, ritmo y contexto de canales (p. ej. tras editar el contexto de un canal que escucha). */
  refreshAgents(): Promise<void> {
    return this.#syncActiveAgents();
  }

  /** Cambia los perfiles asignados y, si el canal está escuchando, los sincroniza con Agents. */
  async setChannelProfiles(channelId: string, profileIds: string[]) {
    this.#channels.setProfiles(channelId, profileIds);
    if (this.#channels.row(channelId).listen_state === 'listening') await this.#syncActiveAgents();
  }

  /** Detiene el stream en Listen si ningún canal ni lote lo sigue usando. */
  async #releaseStream(streamId: string) {
    if (!this.#listenUrl) return;
    const stillUsed =
      this.#db.prepare("SELECT 1 FROM batch_swarms WHERE stream_id = ? AND status = 'active' LIMIT 1").get(streamId) ||
      this.#db.prepare("SELECT 1 FROM channels WHERE stream_id = ? AND listen_state = 'listening' LIMIT 1").get(streamId);
    if (stillUsed) return;
    await fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(streamId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(5000),
    }).catch(() => {});
  }

  /** Trae de Listen las frases que falten (tras reinicios o cortes del WebSocket). */
  async backfillTranscripts(channels?: ChannelRow[]): Promise<void> {
    if (!this.#listenUrl) return;
    const list = channels ?? this.#channels.rows().filter((c) => c.stream_id);
    for (const c of list) {
      if (!c.stream_id) continue;
      const since = this.#channels.lastTranscriptAt(c.id);
      const qs = new URLSearchParams({ limit: '10000', ...(since ? { since } : {}) });
      try {
        const res = await fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(c.stream_id)}/transcript?${qs}`, {
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) continue;
        const rows = (await res.json()) as Array<{
          id: string;
          seq: number;
          text: string;
          lang: string | null;
          wall_start: string;
          wall_end: string;
          confidence: number | null;
        }>;
        if (Array.isArray(rows) && rows.length) this.#channels.addTranscripts(c.id, c.stream_id, rows);
      } catch {
        // Listen caído: se reintenta en la próxima reconexión
      }
    }
  }

  // ----- lotes con escucha (modo anterior a los canales) -----------------------------

  getBatchSwarm(batchId: string): BatchSwarmRow | null {
    return (
      (this.#db.prepare('SELECT * FROM batch_swarms WHERE batch_id = ?').get(batchId) as unknown as BatchSwarmRow | undefined) ??
      null
    );
  }

  async getBatchSwarmLive(batchId: string): Promise<BatchSwarmStatus | null> {
    const row = this.getBatchSwarm(batchId);
    if (!row) return null;
    if (row.status !== 'active' || !row.stream_id) return row;
    const st = await this.#listenStatus(row.stream_id);
    if (!st) return row;
    return { ...row, listen_state: st.state, listen_bytes: st.bytes, listen_finals: st.finals, listen_error: st.error };
  }

  isLogsOnly(batchId: string): boolean {
    const row = this.getBatchSwarm(batchId);
    return row?.mode === 'logs_only';
  }

  async startBatchSwarm(opts: {
    batchId: string;
    streamUrl: string;
    mode: 'logs_only' | 'browser_and_logs';
    targetSelector?: string | null;
  }): Promise<BatchSwarmRow> {
    if (!this.#listenUrl || !this.#agentsUrl) {
      throw new HubError(503, 'swarm_unconfigured', 'Configura HUB_LISTEN_URL y HUB_AGENTS_URL para activar Listen + Agents');
    }

    this.#db
      .prepare(
        `INSERT INTO batch_swarms(batch_id, stream_url, mode, target_selector, status, error, updated_at)
         VALUES (?, ?, ?, ?, 'active', NULL, ?)
         ON CONFLICT(batch_id) DO UPDATE SET stream_url = excluded.stream_url, mode = excluded.mode,
           target_selector = excluded.target_selector, status = 'active', error = NULL, updated_at = excluded.updated_at`,
      )
      .run(opts.batchId, opts.streamUrl, opts.mode, opts.targetSelector ?? null, nowIso());

    try {
      const streamRes = await fetch(`${this.#listenUrl}/api/v1/streams`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          url: opts.streamUrl,
          label: `batch:${opts.batchId.slice(0, 8)}`,
          keep: 'lease',
          lease_ttl_s: 120,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!streamRes.ok) {
        const msg = await streamRes.text();
        throw new HubError(502, 'listen_error', `Swarm Listen (${streamRes.status}): ${msg}`);
      }
      const streamDto = (await streamRes.json()) as { stream_id: string };

      this.#db
        .prepare("UPDATE batch_swarms SET stream_id = ?, status = 'active', error = NULL, updated_at = ? WHERE batch_id = ?")
        .run(streamDto.stream_id, nowIso(), opts.batchId);
      // Todo lo que se escucha queda registrado en un canal, aunque se haya lanzado desde un lote.
      this.#channels.ensureForUrl(opts.streamUrl, streamDto.stream_id);

      await this.#syncActiveAgents();
      this.#events.emit({ type: 'batch.updated', batchId: opts.batchId });
      return this.getBatchSwarm(opts.batchId)!;
    } catch (err) {
      const msg = errorMessage(err);
      this.#db
        .prepare("UPDATE batch_swarms SET status = 'error', error = ?, updated_at = ? WHERE batch_id = ?")
        .run(msg, nowIso(), opts.batchId);
      this.#events.emit({ type: 'batch.updated', batchId: opts.batchId });
      throw err instanceof HubError ? err : new HubError(502, 'swarm_start_failed', msg);
    }
  }

  async stopBatchSwarm(batchId: string): Promise<void> {
    const row = this.getBatchSwarm(batchId);
    if (!row || row.status === 'stopped') return;

    this.#db
      .prepare("UPDATE batch_swarms SET status = 'stopped', updated_at = ? WHERE batch_id = ?")
      .run(nowIso(), batchId);

    if (row.stream_id) {
      await this.#releaseStream(row.stream_id);
      const c = this.#channels.byStreamId(row.stream_id);
      if (c && !this.#channels.isListening(c.id)) this.#channels.closeOpenBroadcasts(c.id);
    }

    await this.#syncActiveAgents().catch(() => {});
    this.#events.emit({ type: 'batch.updated', batchId });
  }

  // ----- Agents --------------------------------------------------------------------

  /** Serializado: cada sync lee el estado actual al ejecutarse, así el último PUT siempre es el correcto. */
  #syncActiveAgents(): Promise<void> {
    const run = this.#syncChain.then(() => this.#doSyncAgents());
    this.#syncChain = run.catch(() => {});
    return run;
  }

  async #doSyncAgents(): Promise<void> {
    if (!this.#agentsUrl) return;
    const rows = this.#db
      .prepare(
        `SELECT p.id, p.name, p.persona_config, bs.stream_id
           FROM batch_swarms bs
           JOIN launch_jobs j ON j.batch_id = bs.batch_id
           JOIN profiles p ON p.id = j.profile_id
          WHERE bs.status = 'active' AND bs.stream_id IS NOT NULL AND p.deleted_at IS NULL
         UNION
         SELECT p.id, p.name, p.persona_config, c.stream_id
           FROM channels c
           JOIN channel_profiles cp ON cp.channel_id = c.id
           JOIN profiles p ON p.id = cp.profile_id
          WHERE c.listen_state = 'listening' AND c.stream_id IS NOT NULL AND p.deleted_at IS NULL`,
      )
      .all() as Array<{ id: string; name: string; persona_config: string; stream_id: string }>;

    const byProfile = new Map<string, { id: string; name: string; prompt: string; streams: Set<string>; slowest: Frequency }>();
    const channelInfo: Record<string, { name: string; context: string }> = {};
    for (const r of rows) {
      const channel = this.#channels.byStreamId(r.stream_id);
      if (channel) channelInfo[r.stream_id] = { name: channel.name, context: channel.context };
      const frequency: Frequency = channel?.frequency ?? 'normal';

      let item = byProfile.get(r.id);
      if (!item) {
        item = {
          id: r.id,
          name: r.name,
          prompt: r.persona_config.trim() || `Participa de forma natural con la personalidad de ${r.name}.`,
          streams: new Set(),
          slowest: frequency,
        };
        byProfile.set(r.id, item);
      } else if (FREQUENCY_ORDER.indexOf(frequency) > FREQUENCY_ORDER.indexOf(item.slowest)) {
        item.slowest = frequency;
      }
      item.streams.add(r.stream_id);
    }

    const personas = [...byProfile.values()].map((p) => ({
      id: p.id,
      display_name: p.name.slice(0, 60),
      system_prompt: p.prompt,
      raw_persona: true,
      enabled: true,
      streams: [...p.streams],
      ...FREQUENCY_PRESETS[p.slowest],
    }));

    const res = await fetch(`${this.#agentsUrl}/api/v1/agents/sync`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personas, channels: channelInfo, replace: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new HubError(502, 'agents_error', `Swarm Agents (${res.status}): ${await res.text()}`);
    }
  }

  async #renewLeases(): Promise<void> {
    if (!this.#listenUrl) return;
    const active = this.#db
      .prepare(
        `SELECT stream_id FROM batch_swarms WHERE status = 'active' AND stream_id IS NOT NULL
         UNION SELECT stream_id FROM channels WHERE listen_state = 'listening' AND stream_id IS NOT NULL`,
      )
      .all() as Array<{ stream_id: string }>;
    await Promise.allSettled(
      active.map(({ stream_id }) =>
        fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(stream_id)}/lease`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ttl_s: 120 }),
          signal: AbortSignal.timeout(3000),
        }),
      ),
    );
  }

  // ----- WebSockets -------------------------------------------------------------------

  async #wsLoop(url: string, signal: AbortSignal, handlers: { onOpen: () => void; onMessage: (raw: string) => void }): Promise<void> {
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(url);
          this.#sockets.add(ws);
          let opened = false;
          ws.on('open', () => {
            opened = true;
            backoff = 1000;
            handlers.onOpen();
          });
          ws.on('message', (raw) => {
            try {
              handlers.onMessage(raw.toString());
            } catch (err) {
              console.error('[swarm] mensaje no procesado:', errorMessage(err));
            }
          });
          ws.on('close', () => {
            this.#sockets.delete(ws);
            resolve();
          });
          ws.on('error', (err) => {
            this.#sockets.delete(ws);
            if (!opened) reject(err);
            else resolve();
          });
        });
      } catch {
        // Reintenta con backoff hasta que el servicio esté levantado
      }
      if (signal.aborted) break;
      try {
        await sleep(backoff, signal);
        backoff = Math.min(backoff * 2, 10_000);
      } catch {
        break;
      }
    }
  }

  #onListenMessage(raw: string): void {
    let msg: ListenMessage;
    try {
      msg = JSON.parse(raw) as ListenMessage;
    } catch {
      return;
    }
    if (msg.type !== 'transcript.final' || !msg.stream_id || !msg.data?.id || !msg.data.text) return;
    const c = this.#channels.byStreamId(msg.stream_id);
    if (!c) return;
    this.#channels.addTranscripts(c.id, msg.stream_id, [
      {
        id: msg.data.id,
        seq: msg.seq ?? null,
        text: msg.data.text,
        lang: msg.data.lang ?? null,
        wall_start: msg.data.wall?.start ?? nowIso(),
        wall_end: msg.data.wall?.end ?? msg.data.wall?.start ?? nowIso(),
        confidence: msg.data.confidence ?? null,
      },
    ]);
  }

  #onAgentMessage(raw: string): void {
    let msg: AgentMessage;
    try {
      msg = JSON.parse(raw) as AgentMessage;
    } catch {
      return;
    }
    const isOutput = msg.type === 'agent.output';
    const isDiscard = msg.type === 'agent.decision' && DISCARD_REASONS.has(msg.reason ?? '');
    if ((!isOutput && !isDiscard) || !msg.agent_id || !msg.text) return;

    const profile = this.#db
      .prepare('SELECT id FROM profiles WHERE id = ? AND deleted_at IS NULL')
      .get(msg.agent_id) as { id: string } | undefined;
    if (!profile) return;

    const swarm = msg.stream_id
      ? (this.#db
          .prepare("SELECT batch_id, stream_url FROM batch_swarms WHERE stream_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1")
          .get(msg.stream_id) as { batch_id: string; stream_url: string } | undefined)
      : undefined;
    const channel = msg.stream_id
      ? (this.#channels.byStreamId(msg.stream_id) ?? (swarm ? this.#channels.ensureForUrl(swarm.stream_url, msg.stream_id) : null))
      : null;

    const createdAt = msg.created_at || msg.at || nowIso();
    const broadcastId = channel ? this.#channels.touch(channel.id, createdAt) : null;
    const triggerText = typeof msg.trigger === 'string' ? msg.trigger : (msg.trigger?.text ?? null);

    this.#db
      .prepare(
        `INSERT OR IGNORE INTO profile_bot_logs(id, profile_id, batch_id, stream_id, stream_url, channel_id, broadcast_id, text,
           trigger_text, delay_ms, model, status, reason, detail, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.id || randomUUID(),
        profile.id,
        swarm?.batch_id ?? null,
        msg.stream_id ?? null,
        swarm?.stream_url ?? channel?.url ?? null,
        channel?.id ?? null,
        broadcastId,
        msg.text,
        triggerText,
        msg.delay_ms ?? null,
        msg.llm?.model ?? null,
        isOutput ? 'emitted' : 'discarded',
        isOutput ? null : (msg.reason ?? null),
        isOutput ? null : msg.similar_to ? `Parecido a: «${msg.similar_to}»${msg.by ? ` (${msg.by})` : ''}` : null,
        new Date(Date.parse(createdAt) || Date.now()).toISOString(),
      );

    this.#events.emit({ type: 'profile.log', profileId: profile.id });
    this.#events.emit({ type: 'profiles.changed', ids: [profile.id] });
    if (channel) this.#events.emit({ type: 'channel.activity', channelId: channel.id });
  }
}
