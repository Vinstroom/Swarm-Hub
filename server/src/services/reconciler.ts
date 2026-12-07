import type { BrowserEngine, EngineHealth } from '../engine/types.ts';
import type { EventBus } from '../lib/events.ts';
import { errorMessage } from '../lib/util.ts';
import type { ProfileService } from './profiles.ts';
import type { SessionService } from './sessions.ts';

/** Bucle periódico: salud de Donut, reintentos de sync, reconciliación de perfiles y sesiones. */
export class Reconciler {
  #engine: BrowserEngine;
  #profiles: ProfileService;
  #sessions: SessionService;
  #events: EventBus;
  #running = false;
  #timers: NodeJS.Timeout[] = [];
  lastHealth: EngineHealth | null = null;
  lastRunAt: string | null = null;
  lastResult: unknown = null;

  constructor(engine: BrowserEngine, profiles: ProfileService, sessions: SessionService, events: EventBus) {
    this.#engine = engine;
    this.#profiles = profiles;
    this.#sessions = sessions;
    this.#events = events;
  }

  start(intervals: { reconcileMs: number; watchMs: number }) {
    void this.runOnce();
    this.#timers.push(setInterval(() => void this.runOnce(), intervals.reconcileMs));
    this.#timers.push(setInterval(() => void this.#sessions.watch(), intervals.watchMs));
  }

  stop() {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
  }

  async health(): Promise<EngineHealth> {
    const h = await this.#engine.health();
    const prev = this.lastHealth;
    this.lastHealth = h;
    if (!prev || prev.ok !== h.ok || (!h.ok && !prev.ok && prev.reason !== h.reason)) {
      this.#events.emit({ type: 'engine.health', ok: h.ok, reason: h.ok ? undefined : h.reason });
    }
    return h;
  }

  async runOnce() {
    if (this.#running) return this.lastResult;
    this.#running = true;
    try {
      const h = await this.health();
      if (!h.ok) {
        this.lastResult = { skipped: h.reason };
        return this.lastResult;
      }
      await this.#profiles.retryPending();
      const list = await this.#engine.listProfiles();
      const result = await this.#profiles.reconcile(list);
      await this.#sessions.reconcile(list);
      this.lastResult = result;
      return result;
    } catch (err) {
      this.lastResult = { error: errorMessage(err) };
      console.error('[reconciler]', errorMessage(err));
      return this.lastResult;
    } finally {
      this.lastRunAt = new Date().toISOString();
      this.#running = false;
    }
  }
}
