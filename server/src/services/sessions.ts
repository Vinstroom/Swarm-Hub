import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { nowIso, tx, type Db } from '../db/db.ts';
import type { BrowserEngine, EngineProfile } from '../engine/types.ts';
import { probeCdp } from '../lib/cdp.ts';
import type { EventBus } from '../lib/events.ts';
import { compileFilter, resolveFilter } from '../filter/filter.ts';
import { notFound, parseJson } from '../lib/util.ts';

export interface SessionRow {
  id: string;
  profile_id: string;
  batch_id: string | null;
  donut_id: string;
  cdp_port: number;
  ws_path: string;
  browser_version: string | null;
  headless: number;
  attached: number;
  /** URL a la que se abrió el navegador (null = las URLs de inicio del perfil). */
  target_url: string | null;
  status: 'running' | 'stopping' | 'ended';
  started_at: string;
  last_seen_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
}

interface SessionListRow extends SessionRow {
  profile_name: string;
  tags_json: string;
}

export interface Closable {
  close(code?: number, reason?: string): void;
}

const FAILS_BEFORE_END = 2;

export class SessionService {
  #db: Db;
  #engine: BrowserEngine;
  #events: EventBus;
  #fails = new Map<string, number>();
  #connections = new Map<string, Set<Closable>>();
  #watching = false;

  constructor(db: Db, engine: BrowserEngine, events: EventBus) {
    this.#db = db;
    this.#engine = engine;
    this.#events = events;
  }

  row(id: string): SessionRow | undefined {
    return this.#db.prepare('SELECT * FROM browser_sessions WHERE id = ?').get(id) as unknown as SessionRow | undefined;
  }

  activeFor(profileId: string): SessionRow | undefined {
    return this.#db
      .prepare("SELECT * FROM browser_sessions WHERE profile_id = ? AND status IN ('running','stopping')")
      .get(profileId) as unknown as SessionRow | undefined;
  }

  activeCount(): number {
    return (
      this.#db.prepare("SELECT count(*) AS n FROM browser_sessions WHERE status IN ('running','stopping')").get() as {
        n: number;
      }
    ).n;
  }

  list(opts: { status?: 'active' | 'ended' | 'all'; batchId?: string; filter?: unknown; limit?: number } = {}) {
    const params: SQLInputValue[] = [];
    const where: string[] = [];
    const status = opts.status ?? 'active';
    if (status === 'active') where.push("s.status IN ('running','stopping')");
    if (status === 'ended') where.push("s.status = 'ended'");
    if (opts.batchId) {
      where.push('s.batch_id = ?');
      params.push(opts.batchId);
    }
    if (opts.filter) where.push(compileFilter(resolveFilter(opts.filter), params));
    const rows = this.#db
      .prepare(
        `SELECT s.*, p.name AS profile_name,
           (SELECT json_group_array(t.name) FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
             WHERE pt.profile_id = p.id) AS tags_json
         FROM browser_sessions s JOIN profiles p ON p.id = s.profile_id
         ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
         ORDER BY s.started_at DESC LIMIT ?`,
      )
      .all(...params, opts.limit ?? 500) as unknown as SessionListRow[];
    return rows.map((r) => ({ ...r, tags: parseJson<string[]>(r.tags_json, []) }));
  }

  get(id: string) {
    const row = this.list({ status: 'all', limit: 100_000 }).find((s) => s.id === id);
    if (!row) throw notFound('Sesión');
    return row;
  }

  register(input: {
    profileId: string;
    batchId: string | null;
    donutId: string;
    cdpPort: number;
    wsPath: string;
    browserVersion: string | null;
    headless: boolean;
    attached: boolean;
    targetUrl?: string | null;
  }): SessionRow {
    const existing = this.activeFor(input.profileId);
    if (existing && existing.cdp_port === input.cdpPort && existing.ws_path === input.wsPath) {
      if (input.batchId && existing.batch_id !== input.batchId) {
        this.#db.prepare('UPDATE browser_sessions SET batch_id = ? WHERE id = ?').run(input.batchId, existing.id);
      }
      this.setTargetUrl(existing.id, input.targetUrl);
      return this.row(existing.id)!;
    }
    if (existing) this.end(existing.id, 'replaced');

    const id = randomUUID();
    const now = nowIso();
    tx(this.#db, () => {
      this.#db
        .prepare(
          `INSERT INTO browser_sessions(id, profile_id, batch_id, donut_id, cdp_port, ws_path, browser_version,
             headless, attached, status, started_at, last_seen_at, target_url)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, ?)`,
        )
        .run(
          id,
          input.profileId,
          input.batchId,
          input.donutId,
          input.cdpPort,
          input.wsPath,
          input.browserVersion,
          input.headless ? 1 : 0,
          input.attached ? 1 : 0,
          now,
          now,
          input.targetUrl ?? null,
        );
      this.#db.prepare('UPDATE profiles SET last_launched_at = ? WHERE id = ?').run(now, input.profileId);
    });
    this.#events.emit({ type: 'session.started', sessionId: id, profileId: input.profileId });
    this.#events.emit({ type: 'profiles.changed', ids: [input.profileId] });
    return this.row(id)!;
  }

  /** Recuerda la URL a la que se abrió (o se llevó) el navegador. Sin URL no cambia nada. */
  setTargetUrl(id: string, url: string | null | undefined) {
    if (url) this.#db.prepare('UPDATE browser_sessions SET target_url = ? WHERE id = ?').run(url, id);
  }

  end(id: string, reason: string) {
    const row = this.row(id);
    if (!row || row.status === 'ended') return;
    const now = nowIso();
    tx(this.#db, () => {
      this.#db
        .prepare("UPDATE browser_sessions SET status = 'ended', ended_at = ?, end_reason = ? WHERE id = ?")
        .run(now, reason, id);
      this.#db
        .prepare("UPDATE launch_jobs SET status = 'stopped', finished_at = ? WHERE session_id = ? AND status = 'running'")
        .run(now, id);
    });
    this.#fails.delete(id);
    for (const c of this.#connections.get(id) ?? []) c.close(1001, 'session ended');
    this.#connections.delete(id);
    this.#events.emit({ type: 'session.ended', sessionId: id, profileId: row.profile_id, reason });
    this.#events.emit({ type: 'profiles.changed', ids: [row.profile_id] });
    if (row.batch_id) this.#events.emit({ type: 'batch.updated', batchId: row.batch_id });
  }

  async stopProfile(profileId: string): Promise<void> {
    const s = this.activeFor(profileId);
    if (!s) return;
    this.#db.prepare("UPDATE browser_sessions SET status = 'stopping' WHERE id = ?").run(s.id);
    try {
      await this.#engine.stop(s.donut_id);
      this.end(s.id, 'stopped');
    } catch (err) {
      this.#db.prepare("UPDATE browser_sessions SET status = 'running' WHERE id = ? AND status = 'stopping'").run(s.id);
      throw err;
    }
  }

  trackConnection(sessionId: string, conn: Closable): () => void {
    let set = this.#connections.get(sessionId);
    if (!set) this.#connections.set(sessionId, (set = new Set()));
    set.add(conn);
    return () => set.delete(conn);
  }

  connectionCount(sessionId: string): number {
    return this.#connections.get(sessionId)?.size ?? 0;
  }

  /** Sondea el CDP de cada sesión activa; tras 2 fallos seguidos la da por terminada. */
  async watch(): Promise<void> {
    if (this.#watching) return;
    this.#watching = true;
    try {
      const active = this.#db
        .prepare("SELECT * FROM browser_sessions WHERE status = 'running'")
        .all() as unknown as SessionRow[];
      await Promise.all(
        active.map(async (s) => {
          try {
            await probeCdp(s.cdp_port, 1500);
            this.#fails.delete(s.id);
            this.#db.prepare('UPDATE browser_sessions SET last_seen_at = ? WHERE id = ?').run(nowIso(), s.id);
          } catch {
            const n = (this.#fails.get(s.id) ?? 0) + 1;
            this.#fails.set(s.id, n);
            if (n >= FAILS_BEFORE_END) this.end(s.id, 'exited');
          }
        }),
      );
    } finally {
      this.#watching = false;
    }
  }

  /** Si Donut reporta el perfil como detenido y el CDP no responde, la sesión terminó. */
  async reconcile(engineProfiles: EngineProfile[]) {
    const running = new Map(engineProfiles.map((e) => [e.engineId, e.isRunning]));
    const active = this.#db
      .prepare("SELECT * FROM browser_sessions WHERE status = 'running'")
      .all() as unknown as SessionRow[];
    for (const s of active) {
      if (running.get(s.donut_id) === true) continue;
      try {
        await probeCdp(s.cdp_port, 1000);
      } catch {
        this.end(s.id, running.has(s.donut_id) ? 'exited' : 'profile_missing');
      }
    }
  }
}
