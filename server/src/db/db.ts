import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export type Db = DatabaseSync;

const MIGRATIONS = ['001_init.sql', '002_bot_logs.sql', '003_channels.sql', '004_channel_browsers.sql', '005_channel_context.sql', '006_listen_guard.sql', '007_token_usage.sql'];

export function openDb(file: string): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  migrate(db);
  return db;
}

function migrate(db: Db) {
  const { user_version } = db.prepare('PRAGMA user_version').get() as { user_version: number };
  for (let i = user_version; i < MIGRATIONS.length; i++) {
    const sql = fs.readFileSync(path.join(import.meta.dirname, 'migrations', MIGRATIONS[i]), 'utf8');
    tx(db, () => {
      db.exec(sql);
      db.exec(`PRAGMA user_version = ${i + 1}`);
    });
  }
}

let spCounter = 0;

/** Transacción síncrona (anidable vía SAVEPOINT). Nunca hacer `await` dentro. */
export function tx<T>(db: Db, fn: () => T): T {
  const sp = `sp_${++spCounter}`;
  db.exec(`SAVEPOINT ${sp}`);
  try {
    const result = fn();
    db.exec(`RELEASE ${sp}`);
    return result;
  } catch (err) {
    db.exec(`ROLLBACK TO ${sp}`);
    db.exec(`RELEASE ${sp}`);
    throw err;
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}
