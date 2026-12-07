-- Canales: URLs de stream guardadas, sus transmisiones (agrupadas por actividad) y una copia local de las
-- transcripciones finales de Swarm Listen. Los logs de los bots pasan a referenciar canal y transmisión.

CREATE TABLE channels (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  url           TEXT NOT NULL,
  url_norm      TEXT NOT NULL UNIQUE,
  platform      TEXT NOT NULL,
  language      TEXT,
  stream_id     TEXT,
  listen_state  TEXT NOT NULL DEFAULT 'idle' CHECK (listen_state IN ('idle','listening','error')),
  listen_error  TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_channels_stream ON channels(stream_id);

CREATE TABLE channel_profiles (
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  PRIMARY KEY (channel_id, profile_id)
);
CREATE INDEX ix_channel_profiles_profile ON channel_profiles(profile_id);

-- Una transmisión es un bloque continuo de actividad (transcripción o mensajes de bots) en un canal.
-- Se corta cuando pasan más de 15 min sin actividad o al detener la escucha.
CREATE TABLE channel_broadcasts (
  id               TEXT PRIMARY KEY,
  channel_id       TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  started_at       TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  closed           INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX ix_broadcasts_channel_time ON channel_broadcasts(channel_id, started_at DESC);

CREATE TABLE channel_transcripts (
  id           TEXT PRIMARY KEY,
  channel_id   TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  broadcast_id TEXT REFERENCES channel_broadcasts(id) ON DELETE SET NULL,
  stream_id    TEXT,
  seq          INTEGER,
  text         TEXT NOT NULL,
  lang         TEXT,
  wall_start   TEXT NOT NULL,
  wall_end     TEXT NOT NULL,
  confidence   REAL
);
CREATE INDEX ix_transcripts_broadcast ON channel_transcripts(broadcast_id, wall_start);
CREATE INDEX ix_transcripts_channel ON channel_transcripts(channel_id, wall_end);

ALTER TABLE profile_bot_logs ADD COLUMN channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL;
ALTER TABLE profile_bot_logs ADD COLUMN broadcast_id TEXT REFERENCES channel_broadcasts(id) ON DELETE SET NULL;
-- emitted: la IA lo generó y lo aprobó · discarded: lo generó pero se descartó (p. ej. duplicado)
ALTER TABLE profile_bot_logs ADD COLUMN status TEXT NOT NULL DEFAULT 'emitted';
ALTER TABLE profile_bot_logs ADD COLUMN reason TEXT;
ALTER TABLE profile_bot_logs ADD COLUMN detail TEXT;
CREATE INDEX ix_bot_logs_broadcast ON profile_bot_logs(broadcast_id, created_at);
CREATE INDEX ix_bot_logs_channel ON profile_bot_logs(channel_id, created_at);
