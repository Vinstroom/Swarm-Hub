import type { Db } from '../db/db.ts';
import type { HubConfig } from '../config.ts';

const DEFAULT_DONUT_URL = 'http://127.0.0.1:10108';

/** Ajustes persistidos en SQLite. Las variables de entorno tienen prioridad. */
export class Settings {
  #db: Db;
  #cfg: HubConfig;

  constructor(db: Db, cfg: HubConfig) {
    this.#db = db;
    this.#cfg = cfg;
  }

  #get(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  #set(key: string, value: string | null) {
    if (value === null) this.#db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    else
      this.#db
        .prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, value);
  }

  get donutUrl(): string {
    return this.#cfg.donutUrlEnv ?? this.#get('donut.url') ?? DEFAULT_DONUT_URL;
  }

  get donutToken(): string | null {
    return this.#cfg.donutTokenEnv ?? this.#get('donut.token');
  }

  get maxInstances(): number {
    return Number(this.#get('global.max_instances') ?? 20);
  }

  toJSON() {
    return {
      donut_url: this.donutUrl,
      donut_url_from_env: this.#cfg.donutUrlEnv !== null,
      donut_token_set: !!this.donutToken,
      donut_token_from_env: this.#cfg.donutTokenEnv !== null,
      max_instances: this.maxInstances,
      hub_token_required: this.#cfg.hubToken !== null,
    };
  }

  update(input: { donut_url?: string; donut_token?: string | null; max_instances?: number }) {
    if (input.donut_url !== undefined) this.#set('donut.url', input.donut_url.trim() || null);
    if (input.donut_token !== undefined) this.#set('donut.token', input.donut_token?.trim() || null);
    if (input.max_instances !== undefined) this.#set('global.max_instances', String(input.max_instances));
  }
}
