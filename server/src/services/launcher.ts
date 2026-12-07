import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { nowIso, tx, type Db } from '../db/db.ts';
import { EngineError, type BrowserEngine } from '../engine/types.ts';
import { waitForCdp } from '../lib/cdp.ts';
import type { EventBus } from '../lib/events.ts';
import type { SystemMonitor } from '../lib/monitor.ts';
import { HubError, errorMessage, notFound, parseJson, randInt, sleep } from '../lib/util.ts';
import { resolveFilter } from '../filter/filter.ts';
import type { ChannelService } from './channels.ts';
import type { ProfileRow, ProfileService } from './profiles.ts';
import type { SessionRow, SessionService } from './sessions.ts';
import type { Settings } from './settings.ts';
import type { SwarmBridge } from './swarm_bridge.ts';

const TargetUrl = z
  .string()
  .trim()
  .refine((u) => /^https?:\/\/\S+$/i.test(u) || u === 'about:blank', 'URL http(s) o about:blank');

const SwarmInput = z.strictObject({
  enabled: z.boolean().default(false),
  mode: z.enum(['logs_only', 'browser_and_logs']).default('logs_only'),
  stream_url: TargetUrl.nullable().optional(),
});

export const BatchCreateInput = z.strictObject({
  /** Si se omite, el lote se llama «<canal> · <fecha> · <código>» (o «Lote · …» si no hay canal). */
  name: z.string().trim().max(120).optional(),
  /** Canal guardado al que se abrirán los navegadores: aporta la URL (si no se indica otra) y el nombre del lote. */
  channel_id: z.string().optional(),
  filter: z.unknown(),
  target_url: TargetUrl.nullable().optional(),
  headless: z.boolean().default(false),
  stagger_ms: z.int().min(0).max(600_000).default(4000),
  jitter_ms: z.int().min(0).max(60_000).default(1000),
  max_concurrency: z.int().min(1).max(500).default(8),
  max_starting: z.int().min(1).max(20).default(1),
  cpu_ceiling_pct: z.int().min(1).max(100).default(85),
  mem_floor_mb: z.int().min(0).default(1024),
  est_mem_per_instance_mb: z.int().min(0).default(400),
  ready_timeout_ms: z.int().min(1000).max(300_000).default(45_000),
  max_attempts: z.int().min(1).max(5).default(2),
  on_existing: z.enum(['attach', 'skip', 'restart']).default('attach'),
  start: z.boolean().default(true),
  swarm: SwarmInput.optional(),
});

export const LaunchInput = z.strictObject({
  url: TargetUrl.optional(),
  headless: z.boolean().optional(),
});

/** dd/mm/aaaa en hora local. */
export function formatBatchDate(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export type BatchStatus = 'pending' | 'running' | 'paused' | 'completed' | 'cancelled';

interface BatchRow {
  id: string;
  name: string | null;
  filter_json: string;
  target_url: string | null;
  headless: number;
  stagger_ms: number;
  jitter_ms: number;
  max_concurrency: number;
  max_starting: number;
  cpu_ceiling_pct: number;
  mem_floor_mb: number;
  est_mem_per_instance_mb: number;
  ready_timeout_ms: number;
  max_attempts: number;
  on_existing: 'attach' | 'skip' | 'restart';
  status: BatchStatus;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface JobRow {
  id: string;
  batch_id: string;
  profile_id: string;
  seq: number;
  status: string;
  attempt: number;
  session_id: string | null;
  error: string | null;
}

interface LoopState {
  abort: AbortController;
  wake: () => void;
  wakeSignal: Promise<void>;
  waitReason: string | null;
  inflight: Set<Promise<void>>;
}

export class Launcher {
  #db: Db;
  #engine: BrowserEngine;
  #profiles: ProfileService;
  #sessions: SessionService;
  #settings: Settings;
  #monitor: SystemMonitor;
  #events: EventBus;
  #swarm: SwarmBridge | null;
  #channels: ChannelService | null;
  #loops = new Map<string, LoopState>();
  #starting = 0;

  constructor(deps: {
    db: Db;
    engine: BrowserEngine;
    profiles: ProfileService;
    sessions: SessionService;
    settings: Settings;
    monitor: SystemMonitor;
    events: EventBus;
    swarm?: SwarmBridge | null;
    channels?: ChannelService | null;
  }) {
    this.#db = deps.db;
    this.#engine = deps.engine;
    this.#profiles = deps.profiles;
    this.#sessions = deps.sessions;
    this.#settings = deps.settings;
    this.#monitor = deps.monitor;
    this.#events = deps.events;
    this.#swarm = deps.swarm ?? null;
    this.#channels = deps.channels ?? null;
  }

  /** «<canal> · 07/12/2026 · A3F9». El código sale del id del lote; se alarga si ya hay otro lote con ese nombre. */
  #batchName(id: string, channelName: string | null): string {
    const base = channelName ?? 'Lote';
    const date = formatBatchDate(new Date());
    const hex = id.replaceAll('-', '').toUpperCase();
    for (let len = 4; len < hex.length; len++) {
      const name = `${base} · ${date} · ${hex.slice(0, len)}`;
      if (!this.#db.prepare('SELECT 1 FROM launch_batches WHERE name = ?').get(name)) return name;
    }
    return `${base} · ${date} · ${hex}`;
  }

  // ----- lanzamiento individual -------------------------------------------

  async launchOne(profileId: string, opts: z.infer<typeof LaunchInput>): Promise<SessionRow> {
    const profile = this.#launchableProfile(profileId);
    const existing = this.#sessions.activeFor(profileId);
    if (existing) {
      if (opts.url) {
        await this.#engine.openUrl(profile.donut_id!, opts.url);
        this.#sessions.setTargetUrl(existing.id, opts.url);
      }
      return existing;
    }
    const max = this.#settings.maxInstances;
    if (this.#sessions.activeCount() + this.#starting >= max) {
      throw new HubError(429, 'max_instances', `Límite global de instancias alcanzado (${max}); ajústalo en Ajustes`);
    }
    return this.#launch(profile, { url: opts.url, headless: opts.headless ?? false, batchId: null, readyTimeoutMs: 45_000 });
  }

  #launchableProfile(profileId: string): ProfileRow {
    const p = this.#profiles.row(profileId);
    if (!p || p.deleted_at) throw notFound('Perfil');
    if (!p.donut_id) throw new HubError(409, 'not_synced', 'El perfil todavía no existe en Donut');
    if (p.sync_state === 'orphaned') throw new HubError(409, 'orphaned', 'El perfil ya no existe en Donut');
    return p;
  }

  async #launch(
    profile: ProfileRow,
    opts: { url?: string | null; headless: boolean; batchId: string | null; readyTimeoutMs: number; signal?: AbortSignal },
  ): Promise<SessionRow> {
    this.#starting++;
    try {
      const r = await this.#engine.launch(profile.donut_id!, { url: opts.url ?? undefined, headless: opts.headless });
      let version;
      try {
        version = await waitForCdp(r.cdpPort, opts.readyTimeoutMs, opts.signal);
      } catch (err) {
        if (!r.attached) await this.#engine.stop(profile.donut_id!).catch(() => {});
        throw err;
      }
      // Si ya estaba abierto, Donut solo se "adjunta": navegamos explícitamente.
      if (r.attached && opts.url) await this.#engine.openUrl(profile.donut_id!, opts.url).catch(() => {});
      return this.#sessions.register({
        profileId: profile.id,
        batchId: opts.batchId,
        targetUrl: opts.url ?? null,
        donutId: profile.donut_id!,
        cdpPort: r.cdpPort,
        wsPath: new URL(version.webSocketDebuggerUrl).pathname,
        browserVersion: version.Browser ?? null,
        headless: r.headless,
        attached: r.attached,
      });
    } finally {
      this.#starting--;
    }
  }

  // ----- batches -----------------------------------------------------------

  async createBatch(input: z.infer<typeof BatchCreateInput>) {
    const filter = resolveFilter(input.filter);
    const swarmEnabled = !!input.swarm?.enabled;
    const logsOnly = swarmEnabled && input.swarm!.mode === 'logs_only';
    const ids = this.#profiles.resolveLaunchable(filter, logsOnly);
    if (ids.length === 0) {
      throw new HubError(
        400,
        'empty_batch',
        logsOnly ? 'Ningún perfil coincide con la selección' : 'Ningún perfil (sincronizado con Donut) coincide con el filtro',
      );
    }
    // Canal de destino: el elegido por id o, si solo hay URL, el que la tenga guardada. Una URL web que no sea de ningún
    // canal se guarda como canal nuevo: todo navegador que se abre en una URL tiene que tener algo que la escuche.
    let channel = input.channel_id
      ? (this.#channels?.row(input.channel_id) ?? null)
      : input.target_url
        ? (this.#channels?.byUrl(input.target_url) ?? null)
        : null;
    if (!channel && input.target_url && /^https?:\/\//i.test(input.target_url) && this.#channels) {
      channel = this.#channels.ensureForUrl(input.target_url);
    }
    const targetUrl = input.target_url ?? (channel && /^https?:\/\//i.test(channel.url) ? channel.url : null);
    const streamUrl = input.swarm?.stream_url ?? targetUrl ?? null;
    if (swarmEnabled && (!streamUrl || streamUrl === 'about:blank')) {
      throw new HubError(400, 'missing_stream_url', 'Indica una URL de destino o de stream para escuchar');
    }
    const id = randomUUID();
    const name = input.name || this.#batchName(id, channel?.name ?? null);
    tx(this.#db, () => {
      this.#db
        .prepare(
          `INSERT INTO launch_batches(id, name, filter_json, target_url, headless, stagger_ms, jitter_ms, max_concurrency,
             max_starting, cpu_ceiling_pct, mem_floor_mb, est_mem_per_instance_mb, ready_timeout_ms, max_attempts, on_existing)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          name,
          JSON.stringify(filter),
          targetUrl ?? streamUrl ?? null,
          input.headless ? 1 : 0,
          input.stagger_ms,
          input.jitter_ms,
          input.max_concurrency,
          input.max_starting,
          input.cpu_ceiling_pct,
          input.mem_floor_mb,
          input.est_mem_per_instance_mb,
          input.ready_timeout_ms,
          input.max_attempts,
          input.on_existing,
        );
      const ins = this.#db.prepare('INSERT INTO launch_jobs(id, batch_id, profile_id, seq, status) VALUES (?, ?, ?, ?, ?)');
      ids.forEach((pid, i) => ins.run(randomUUID(), id, pid, i + 1, logsOnly ? 'running' : 'queued'));
    });

    if (swarmEnabled && this.#swarm) {
      try {
        await this.#swarm.startBatchSwarm({
          batchId: id,
          streamUrl: streamUrl!,
          mode: input.swarm!.mode,
        });
      } catch (err) {
        this.#db.prepare('DELETE FROM launch_batches WHERE id = ?').run(id);
        throw err;
      }
    }

    if (logsOnly) {
      this.#setStatus(id, 'running');
    } else if (input.start) {
      await this.start(id);
    }
    this.#events.emit({ type: 'batch.updated', batchId: id });

    // Siempre se escucha: el canal empieza a escuchar con los perfiles del lote. Si falla (p. ej. Listen apagado) el lote
    // ya está creado: se devuelve el motivo y el vigilante (ListenGuard) lo reintenta solo.
    let listenError: string | null = null;
    // logs_only ya inició su stream en startBatchSwarm: no debe abrir otra referencia desde el canal, pues impediría
    // liberarlo al detener el lote.
    if (channel && !logsOnly) {
      try {
        if (!this.#swarm) throw new HubError(503, 'swarm_unconfigured', 'La escucha no está disponible');
        await this.#swarm.startChannel(channel.id, ids);
      } catch (err) {
        listenError = errorMessage(err);
      }
    }
    return {
      ...(await this.get(id)),
      listen_error: listenError,
      listen_channel: channel ? { id: channel.id, name: channel.name } : null,
    };
  }

  #batch(id: string): BatchRow | undefined {
    return this.#db.prepare('SELECT * FROM launch_batches WHERE id = ?').get(id) as unknown as BatchRow | undefined;
  }

  #setStatus(id: string, status: BatchStatus) {
    const finished = status === 'completed' || status === 'cancelled';
    this.#db
      .prepare(
        `UPDATE launch_batches SET status = ?,
           started_at = CASE WHEN ? AND started_at IS NULL THEN ? ELSE started_at END,
           finished_at = CASE WHEN ? THEN ? ELSE NULL END
         WHERE id = ?`,
      )
      .run(status, status === 'running' ? 1 : 0, nowIso(), finished ? 1 : 0, nowIso(), id);
    this.#events.emit({ type: 'batch.updated', batchId: id });
  }

  async list() {
    const rows = this.#db
      .prepare('SELECT * FROM launch_batches ORDER BY created_at DESC LIMIT 200')
      .all() as unknown as BatchRow[];
    return Promise.all(rows.map((b) => this.#toDto(b)));
  }

  async get(id: string) {
    const b = this.#batch(id);
    if (!b) throw notFound('Lote');
    const jobs = this.#db
      .prepare(
        `SELECT j.*, p.name AS profile_name, s.cdp_port, s.status AS session_status
           FROM launch_jobs j JOIN profiles p ON p.id = j.profile_id
           LEFT JOIN browser_sessions s ON s.id = j.session_id
          WHERE j.batch_id = ? ORDER BY j.seq`,
      )
      .all(id);
    return { ...(await this.#toDto(b)), jobs };
  }

  async #toDto(b: BatchRow) {
    const counts = Object.fromEntries(
      (
        this.#db
          .prepare('SELECT status, count(*) AS n FROM launch_jobs WHERE batch_id = ? GROUP BY status')
          .all(b.id) as { status: string; n: number }[]
      ).map((r) => [r.status, r.n]),
    );
    const total = Object.values(counts).reduce((a: number, n) => a + Number(n), 0);
    return {
      ...b,
      headless: !!b.headless,
      filter: parseJson(b.filter_json, null),
      filter_json: undefined,
      counts,
      total,
      wait_reason: this.#loops.get(b.id)?.waitReason ?? null,
      swarm: (await this.#swarm?.getBatchSwarmLive(b.id)) ?? null,
    };
  }

  async start(id: string) {
    const b = this.#batch(id);
    if (!b) throw notFound('Lote');
    if (b.status === 'completed' || b.status === 'cancelled') {
      throw new HubError(409, 'batch_finished', 'El lote ya terminó');
    }
    if (b.status !== 'running') this.#setStatus(id, 'running');
    this.#spawnLoop(id);
    return this.get(id);
  }

  async pause(id: string) {
    const b = this.#batch(id);
    if (!b) throw notFound('Lote');
    if (b.status !== 'running') throw new HubError(409, 'not_running', 'El lote no está en ejecución');
    this.#setStatus(id, 'paused');
    this.#loops.get(id)?.wake();
    return this.get(id);
  }

  async cancel(id: string) {
    const b = this.#batch(id);
    if (!b) throw notFound('Lote');
    if (b.status === 'completed' || b.status === 'cancelled') {
      await this.#swarm?.stopBatchSwarm(id);
      return this.get(id);
    }
    this.#db
      .prepare("UPDATE launch_jobs SET status = 'cancelled', finished_at = ? WHERE batch_id = ? AND status IN ('queued','running')")
      .run(nowIso(), id);
    this.#setStatus(id, 'cancelled');
    this.#loops.get(id)?.abort.abort();
    await this.#swarm?.stopBatchSwarm(id);
    return this.get(id);
  }

  async stopAll(id: string) {
    if (!this.#batch(id)) throw notFound('Lote');
    await this.#swarm?.stopBatchSwarm(id);
    const sessions = this.#db
      .prepare("SELECT profile_id FROM browser_sessions WHERE batch_id = ? AND status IN ('running','stopping')")
      .all(id) as { profile_id: string }[];
    const errors: string[] = [];
    for (const s of sessions) await this.#sessions.stopProfile(s.profile_id).catch((e) => errors.push(errorMessage(e)));
    if (this.#swarm?.isLogsOnly(id)) {
      this.#db
        .prepare("UPDATE launch_jobs SET status = 'stopped', finished_at = ? WHERE batch_id = ? AND status = 'running'")
        .run(nowIso(), id);
      this.#setStatus(id, 'completed');
    }
    return { stopped: sessions.length - errors.length, errors };
  }

  delete(id: string) {
    const b = this.#batch(id);
    if (!b) throw notFound('Lote');
    if (b.status === 'running' || this.#loops.has(id)) throw new HubError(409, 'batch_running', 'Cancela el lote antes de borrarlo');
    this.#db.prepare('DELETE FROM launch_batches WHERE id = ?').run(id);
    this.#events.emit({ type: 'batch.updated', batchId: id });
  }

  /** Tras reiniciar el Hub: retoma lotes que estaban en marcha. */
  recover() {
    tx(this.#db, () => {
      const launching = this.#db
        .prepare("SELECT * FROM launch_jobs WHERE status = 'launching'")
        .all() as unknown as JobRow[];
      for (const j of launching) {
        const s = this.#sessions.activeFor(j.profile_id);
        if (s) this.#db.prepare("UPDATE launch_jobs SET status = 'running', session_id = ? WHERE id = ?").run(s.id, j.id);
        else this.#db.prepare("UPDATE launch_jobs SET status = 'queued' WHERE id = ?").run(j.id);
      }
    });
    const running = this.#db.prepare("SELECT id FROM launch_batches WHERE status = 'running'").all() as { id: string }[];
    for (const b of running) {
      if (!this.#swarm?.isLogsOnly(b.id)) this.#spawnLoop(b.id);
    }
  }

  shutdown() {
    for (const st of this.#loops.values()) st.abort.abort();
  }

  // ----- bucle de lanzamiento escalonado -----------------------------------

  #spawnLoop(id: string) {
    const existing = this.#loops.get(id);
    if (existing) {
      existing.wake();
      return;
    }
    const st: LoopState = {
      abort: new AbortController(),
      wake: () => {},
      wakeSignal: Promise.resolve(),
      waitReason: null,
      inflight: new Set(),
    };
    this.#resetWake(st);
    this.#loops.set(id, st);
    void this.#loop(id, st)
      .catch((err) => console.error(`[launcher] lote ${id}:`, err))
      .finally(() => {
        this.#loops.delete(id);
        this.#events.emit({ type: 'batch.updated', batchId: id });
      });
  }

  #resetWake(st: LoopState) {
    st.wakeSignal = new Promise<void>((resolve) => {
      st.wake = () => {
        resolve();
        this.#resetWake(st);
      };
    });
  }

  async #loop(id: string, st: LoopState) {
    for (;;) {
      for (;;) {
        const b = this.#batch(id);
        if (!b || b.status === 'cancelled' || b.status === 'completed' || st.abort.signal.aborted) break;
        if (b.status === 'paused') {
          this.#setWait(id, st, 'En pausa');
          await Promise.race([st.wakeSignal, sleep(60_000, st.abort.signal)]);
          continue;
        }
        const job = this.#db
          .prepare("SELECT * FROM launch_jobs WHERE batch_id = ? AND status = 'queued' ORDER BY seq LIMIT 1")
          .get(id) as unknown as JobRow | undefined;
        if (!job) break;
        if (!(await this.#admit(id, st))) continue;

        this.#db
          .prepare("UPDATE launch_jobs SET status = 'launching', attempt = attempt + 1, started_at = ?, error = NULL WHERE id = ?")
          .run(nowIso(), job.id);
        this.#events.emit({ type: 'batch.updated', batchId: id });
        const p: Promise<void> = this.#runJob(this.#batch(id)!, job, st).finally(() => st.inflight.delete(p));
        st.inflight.add(p);

        const delay = Math.max(0, b.stagger_ms + randInt(-b.jitter_ms, b.jitter_ms));
        await sleep(delay, st.abort.signal);
      }
      await Promise.allSettled([...st.inflight]);
      const b = this.#batch(id);
      const pending = this.#db
        .prepare("SELECT count(*) AS n FROM launch_jobs WHERE batch_id = ? AND status = 'queued'")
        .get(id) as { n: number };
      if (b?.status === 'running' && pending.n > 0 && !st.abort.signal.aborted) continue; // reintentos re-encolados
      if (b?.status === 'running') this.#setStatus(id, 'completed');
      st.waitReason = null;
      return;
    }
  }

  #setWait(id: string, st: LoopState, reason: string | null) {
    if (st.waitReason === reason) return;
    st.waitReason = reason;
    this.#events.emit({ type: 'batch.updated', batchId: id });
  }

  /** Control de admisión: concurrencia del lote, límite global, arranques simultáneos, CPU y RAM. */
  async #admit(id: string, st: LoopState): Promise<boolean> {
    for (;;) {
      const b = this.#batch(id);
      if (!b || b.status !== 'running' || st.abort.signal.aborted) return false;
      const reason = this.#blockReason(b);
      this.#setWait(id, st, reason);
      if (!reason) return true;
      await Promise.race([sleep(500, st.abort.signal), st.wakeSignal]);
    }
  }

  #blockReason(b: BatchRow): string | null {
    const live = (
      this.#db
        .prepare("SELECT count(*) AS n FROM launch_jobs WHERE batch_id = ? AND status IN ('launching','running')")
        .get(b.id) as { n: number }
    ).n;
    if (live >= b.max_concurrency) return `Concurrencia del lote al máximo (${live}/${b.max_concurrency})`;
    const max = this.#settings.maxInstances;
    if (this.#sessions.activeCount() + this.#starting >= max) return `Límite global de instancias (${max})`;
    if (this.#starting >= b.max_starting) return 'Esperando a que termine de arrancar otra instancia';
    const cpu = this.#monitor.cpuPct();
    if (cpu > b.cpu_ceiling_pct) return `CPU ${Math.round(cpu)}% > ${b.cpu_ceiling_pct}%`;
    const free = this.#monitor.freeMemMb();
    if (free - b.est_mem_per_instance_mb < b.mem_floor_mb) {
      return `RAM libre ${Math.round(free)} MB (se reservan ${b.mem_floor_mb} MB + ${b.est_mem_per_instance_mb} MB por instancia)`;
    }
    return null;
  }

  async #runJob(b: BatchRow, job: JobRow, st: LoopState) {
    const finish = (status: string, extra: { session_id?: string; error?: string } = {}) => {
      this.#db
        .prepare(
          `UPDATE launch_jobs SET status = ?, session_id = coalesce(?, session_id), error = ?,
             finished_at = CASE WHEN ? IN ('failed','skipped','cancelled') THEN ? ELSE finished_at END
           WHERE id = ?`,
        )
        .run(status, extra.session_id ?? null, extra.error ?? null, status, nowIso(), job.id);
      this.#events.emit({ type: 'batch.updated', batchId: b.id });
    };

    try {
      let profile: ProfileRow;
      try {
        profile = this.#launchableProfile(job.profile_id);
      } catch (err) {
        return finish('skipped', { error: errorMessage(err) });
      }

      const existing = this.#sessions.activeFor(profile.id);
      if (existing) {
        if (b.on_existing === 'skip') return finish('skipped', { error: 'Ya estaba abierto' });
        if (b.on_existing === 'attach') {
          if (b.target_url) await this.#engine.openUrl(profile.donut_id!, b.target_url).catch(() => {});
          this.#db.prepare('UPDATE browser_sessions SET batch_id = ? WHERE id = ?').run(b.id, existing.id);
          this.#sessions.setTargetUrl(existing.id, b.target_url);
          return finish('running', { session_id: existing.id });
        }
        await this.#sessions.stopProfile(profile.id); // restart
      }

      const session = await this.#launch(profile, {
        url: b.target_url,
        headless: !!b.headless,
        batchId: b.id,
        readyTimeoutMs: b.ready_timeout_ms,
        signal: st.abort.signal,
      });
      finish('running', { session_id: session.id });
    } catch (err) {
      const current = this.#db.prepare('SELECT attempt FROM launch_jobs WHERE id = ?').get(job.id) as { attempt: number };
      const retryable = !(err instanceof EngineError) || err.retryable || err.kind === 'conflict';
      const batch = this.#batch(b.id);
      if (retryable && current.attempt < b.max_attempts && batch?.status === 'running') {
        finish('queued', { error: `Intento ${current.attempt} falló: ${errorMessage(err)}` });
      } else {
        finish('failed', { error: errorMessage(err) });
      }
    }
  }
}
