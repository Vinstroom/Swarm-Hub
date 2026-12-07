-- Logs de respuestas generadas por cada perfil (modo escucha / simulación) y vínculo lote ↔ stream.

CREATE TABLE profile_bot_logs (
  id           TEXT PRIMARY KEY,
  profile_id   TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  batch_id     TEXT REFERENCES launch_batches(id) ON DELETE SET NULL,
  stream_id    TEXT,
  stream_url   TEXT,
  text         TEXT NOT NULL,
  trigger_text TEXT,
  delay_ms     INTEGER,
  model        TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_bot_logs_profile_time ON profile_bot_logs(profile_id, created_at DESC);

CREATE TABLE batch_swarms (
  batch_id        TEXT PRIMARY KEY REFERENCES launch_batches(id) ON DELETE CASCADE,
  stream_url      TEXT NOT NULL,
  stream_id       TEXT,
  mode            TEXT NOT NULL CHECK (mode IN ('logs_only','browser_and_logs')),
  target_selector TEXT,
  status          TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','stopped','error')),
  error           TEXT,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
