import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { nowIso, type Db } from '../db/db.ts';
import type { EventBus } from '../lib/events.ts';
import { errorMessage, HubError, sleep } from '../lib/util.ts';

export interface BotLogRow {
  id: string;
  profile_id: string;
  batch_id: string | null;
  stream_id: string | null;
  stream_url: string | null;
  text: string;
  trigger_text: string | null;
  delay_ms: number | null;
  model: string | null;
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

interface AgentOutputMessage {
  type?: string;
  id?: string;
  agent_id?: string;
  stream_id?: string;
  text?: string;
  delay_ms?: number;
  created_at?: string;
  trigger?: { text?: string };
  llm?: { model?: string };
}

export class SwarmBridge {
  #db: Db;
  #events: EventBus;
  #listenUrl: string | null;
  #agentsUrl: string | null;
  #ws: WebSocket | null = null;
  #abort: AbortController | null = null;
  #leaseTimer: NodeJS.Timeout | null = null;

  constructor(db: Db, events: EventBus, opts: { listenUrl: string | null; agentsUrl: string | null }) {
    this.#db = db;
    this.#events = events;
    this.#listenUrl = opts.listenUrl ? opts.listenUrl.replace(/\/+$/, '') : null;
    this.#agentsUrl = opts.agentsUrl ? opts.agentsUrl.replace(/\/+$/, '') : null;
  }

  start(): void {
    if (!this.#agentsUrl || this.#abort) return;
    this.#abort = new AbortController();
    void this.#wsLoop(this.#abort.signal);
    this.#leaseTimer = setInterval(() => void this.#renewLeases(), 45_000);
    this.#leaseTimer.unref();
  }

  stop(): void {
    this.#abort?.abort();
    this.#abort = null;
    if (this.#leaseTimer) {
      clearInterval(this.#leaseTimer);
      this.#leaseTimer = null;
    }
    if (this.#ws) {
      this.#ws.close(1000, 'hub shutdown');
      this.#ws = null;
    }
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

  listLogs(profileId: string, limit = 100): BotLogRow[] {
    return this.#db
      .prepare('SELECT * FROM profile_bot_logs WHERE profile_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(profileId, limit) as unknown as BotLogRow[];
  }

  clearLogs(profileId: string): void {
    this.#db.prepare('DELETE FROM profile_bot_logs WHERE profile_id = ?').run(profileId);
    this.#events.emit({ type: 'profile.log', profileId });
    this.#events.emit({ type: 'profiles.changed', ids: [profileId] });
  }

  getBatchSwarm(batchId: string): BatchSwarmRow | null {
    return (
      (this.#db.prepare('SELECT * FROM batch_swarms WHERE batch_id = ?').get(batchId) as unknown as BatchSwarmRow | undefined) ??
      null
    );
  }

  async getBatchSwarmLive(batchId: string): Promise<BatchSwarmStatus | null> {
    const row = this.getBatchSwarm(batchId);
    if (!row) return null;
    if (row.status !== 'active' || !row.stream_id || !this.#listenUrl) return row;
    try {
      const res = await fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(row.stream_id)}`, {
        signal: AbortSignal.timeout(1000),
      });
      if (!res.ok) return row;
      const st = (await res.json()) as {
        state?: string;
        finals?: number;
        status?: { reason?: string | null };
        metrics?: { bytes?: number };
      };
      return {
        ...row,
        listen_state: st.state ?? null,
        listen_bytes: st.metrics?.bytes ?? 0,
        listen_finals: st.finals ?? 0,
        listen_error: st.status?.reason ?? null,
      };
    } catch {
      return row;
    }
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

    if (row.stream_id && this.#listenUrl) {
      const stillUsed = this.#db
        .prepare("SELECT 1 FROM batch_swarms WHERE stream_id = ? AND status = 'active' LIMIT 1")
        .get(row.stream_id);
      if (!stillUsed) {
        await fetch(`${this.#listenUrl}/api/v1/streams/${encodeURIComponent(row.stream_id)}`, {
          method: 'DELETE',
          signal: AbortSignal.timeout(5000),
        }).catch(() => {});
      }
    }

    await this.#syncActiveAgents().catch(() => {});
    this.#events.emit({ type: 'batch.updated', batchId });
  }

  async #syncActiveAgents(): Promise<void> {
    if (!this.#agentsUrl) return;
    const rows = this.#db
      .prepare(
        `SELECT p.id, p.name, p.persona_config, bs.stream_id
           FROM batch_swarms bs
           JOIN launch_jobs j ON j.batch_id = bs.batch_id
           JOIN profiles p ON p.id = j.profile_id
          WHERE bs.status = 'active' AND bs.stream_id IS NOT NULL AND p.deleted_at IS NULL`,
      )
      .all() as Array<{ id: string; name: string; persona_config: string; stream_id: string }>;

    const byProfile = new Map<string, { id: string; name: string; prompt: string; streams: Set<string> }>();
    for (const r of rows) {
      let item = byProfile.get(r.id);
      if (!item) {
        item = {
          id: r.id,
          name: r.name,
          prompt: r.persona_config.trim() || `Participa de forma natural con la personalidad de ${r.name}.`,
          streams: new Set(),
        };
        byProfile.set(r.id, item);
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
    }));

    const res = await fetch(`${this.#agentsUrl}/api/v1/agents/sync`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ personas, replace: true }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      throw new HubError(502, 'agents_error', `Swarm Agents (${res.status}): ${await res.text()}`);
    }
  }

  async #renewLeases(): Promise<void> {
    if (!this.#listenUrl) return;
    const active = this.#db
      .prepare("SELECT DISTINCT stream_id FROM batch_swarms WHERE status = 'active' AND stream_id IS NOT NULL")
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

  async #wsLoop(signal: AbortSignal): Promise<void> {
    const wsBase = this.#agentsUrl!.replace(/^http/i, 'ws');
    let backoff = 1000;
    while (!signal.aborted) {
      try {
        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(`${wsBase}/ws?types=agent.output`);
          this.#ws = ws;
          let opened = false;
          ws.on('open', () => {
            opened = true;
            backoff = 1000;
          });
          ws.on('message', (raw) => this.#onAgentMessage(raw.toString()));
          ws.on('close', () => {
            if (this.#ws === ws) this.#ws = null;
            resolve();
          });
          ws.on('error', (err) => {
            if (this.#ws === ws) this.#ws = null;
            if (!opened) reject(err);
            else resolve();
          });
        });
      } catch {
        // Reintenta con backoff hasta que Agents esté levantado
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

  #onAgentMessage(raw: string): void {
    let msg: AgentOutputMessage;
    try {
      msg = JSON.parse(raw) as AgentOutputMessage;
    } catch {
      return;
    }
    if (msg.type !== 'agent.output' || !msg.agent_id || !msg.text) return;

    const profile = this.#db
      .prepare('SELECT id FROM profiles WHERE id = ? AND deleted_at IS NULL')
      .get(msg.agent_id) as { id: string } | undefined;
    if (!profile) return;

    const swarm = msg.stream_id
      ? (this.#db
          .prepare("SELECT batch_id, stream_url FROM batch_swarms WHERE stream_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1")
          .get(msg.stream_id) as { batch_id: string; stream_url: string } | undefined)
      : undefined;

    const id = msg.id || randomUUID();
    const createdAt = msg.created_at || nowIso();
    this.#db
      .prepare(
        `INSERT OR IGNORE INTO profile_bot_logs(id, profile_id, batch_id, stream_id, stream_url, text, trigger_text, delay_ms, model, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        profile.id,
        swarm?.batch_id ?? null,
        msg.stream_id ?? null,
        swarm?.stream_url ?? null,
        msg.text,
        msg.trigger?.text ?? null,
        msg.delay_ms ?? null,
        msg.llm?.model ?? null,
        createdAt,
      );

    this.#events.emit({ type: 'profile.log', profileId: profile.id });
    this.#events.emit({ type: 'profiles.changed', ids: [profile.id] });
  }
}
