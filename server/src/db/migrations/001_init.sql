-- Swarm Hub — esquema inicial (SQLite >= 3.38, FTS5).
-- PRAGMAs (WAL, foreign_keys) se aplican desde db.ts.

-- Perfiles: metadatos del Hub + vínculo con el perfil de Donut.
--   engine_spec      = configuración deseada para el motor (lo que el Hub empuja a Donut)
--   engine_snapshot  = último estado observado en Donut (EngineProfile normalizado)
CREATE TABLE profiles (
  id               TEXT PRIMARY KEY,
  donut_id         TEXT UNIQUE,
  name             TEXT NOT NULL,
  description      TEXT,
  persona_config   TEXT NOT NULL DEFAULT '',
  persona_format   TEXT NOT NULL DEFAULT 'text'
                   CHECK (persona_format IN ('text','markdown','json','yaml')),
  cloned_from_id   TEXT REFERENCES profiles(id) ON DELETE SET NULL,

  engine_spec      TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(engine_spec)),
  engine_snapshot  TEXT CHECK (engine_snapshot IS NULL OR json_valid(engine_snapshot)),
  fingerprint_os   TEXT GENERATED ALWAYS AS (
                     coalesce(json_extract(engine_snapshot, '$.fingerprintOs'), json_extract(engine_spec, '$.os'))
                   ) VIRTUAL,
  proxy_id         TEXT GENERATED ALWAYS AS (json_extract(engine_spec, '$.proxyId')) VIRTUAL,

  sync_state       TEXT NOT NULL DEFAULT 'pending_create'
                   CHECK (sync_state IN ('pending_create','synced','pending_update','pending_delete','error','orphaned')),
  sync_error       TEXT,
  row_version      INTEGER NOT NULL DEFAULT 1,

  last_launched_at TEXT,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  deleted_at       TEXT
);

CREATE UNIQUE INDEX ux_profiles_name_live ON profiles(name COLLATE NOCASE) WHERE deleted_at IS NULL;
CREATE INDEX ix_profiles_sync  ON profiles(sync_state) WHERE sync_state <> 'synced';
CREATE INDEX ix_profiles_os    ON profiles(fingerprint_os);
CREATE INDEX ix_profiles_proxy ON profiles(proxy_id);

CREATE VIRTUAL TABLE profiles_fts USING fts5(
  name, description, persona_config,
  content='profiles', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER profiles_ai AFTER INSERT ON profiles BEGIN
  INSERT INTO profiles_fts(rowid, name, description, persona_config)
  VALUES (new.rowid, new.name, new.description, new.persona_config);
END;
CREATE TRIGGER profiles_ad AFTER DELETE ON profiles BEGIN
  INSERT INTO profiles_fts(profiles_fts, rowid, name, description, persona_config)
  VALUES ('delete', old.rowid, old.name, old.description, old.persona_config);
END;
CREATE TRIGGER profiles_au AFTER UPDATE OF name, description, persona_config ON profiles BEGIN
  INSERT INTO profiles_fts(profiles_fts, rowid, name, description, persona_config)
  VALUES ('delete', old.rowid, old.name, old.description, old.persona_config);
  INSERT INTO profiles_fts(rowid, name, description, persona_config)
  VALUES (new.rowid, new.name, new.description, new.persona_config);
END;

-- Tags: catálogo del Hub; los nombres se espejan al campo tags[] de Donut.
-- Convención opcional "namespace:valor" (geo:es, env:staging).
CREATE TABLE tags (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL COLLATE NOCASE UNIQUE CHECK (length(name) BETWEEN 1 AND 64),
  namespace   TEXT GENERATED ALWAYS AS (
                CASE WHEN instr(name, ':') > 1 THEN lower(substr(name, 1, instr(name, ':') - 1)) END
              ) VIRTUAL,
  color       TEXT,
  description TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX ix_tags_namespace ON tags(namespace);

CREATE TABLE profile_tags (
  profile_id TEXT    NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tag_id     INTEGER NOT NULL REFERENCES tags(id)     ON DELETE CASCADE,
  created_at TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  PRIMARY KEY (profile_id, tag_id)
) WITHOUT ROWID;
CREATE INDEX ix_profile_tags_tag ON profile_tags(tag_id, profile_id);

CREATE TABLE saved_filters (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  query       TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Batch Launcher
CREATE TABLE launch_batches (
  id                      TEXT PRIMARY KEY,
  name                    TEXT,
  filter_json             TEXT NOT NULL CHECK (json_valid(filter_json)),
  target_url              TEXT,
  headless                INTEGER NOT NULL DEFAULT 0 CHECK (headless IN (0,1)),
  stagger_ms              INTEGER NOT NULL CHECK (stagger_ms >= 0),
  jitter_ms               INTEGER NOT NULL CHECK (jitter_ms >= 0),
  max_concurrency         INTEGER NOT NULL CHECK (max_concurrency >= 1),
  max_starting            INTEGER NOT NULL CHECK (max_starting >= 1),
  cpu_ceiling_pct         INTEGER NOT NULL CHECK (cpu_ceiling_pct BETWEEN 1 AND 100),
  mem_floor_mb            INTEGER NOT NULL CHECK (mem_floor_mb >= 0),
  est_mem_per_instance_mb INTEGER NOT NULL CHECK (est_mem_per_instance_mb >= 0),
  ready_timeout_ms        INTEGER NOT NULL CHECK (ready_timeout_ms >= 1000),
  max_attempts            INTEGER NOT NULL CHECK (max_attempts >= 1),
  on_existing             TEXT NOT NULL CHECK (on_existing IN ('attach','skip','restart')),
  status                  TEXT NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending','running','paused','completed','cancelled')),
  created_at              TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at              TEXT,
  finished_at             TEXT
);
CREATE INDEX ix_batches_status ON launch_batches(status);

CREATE TABLE browser_sessions (
  id              TEXT PRIMARY KEY,
  profile_id      TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  batch_id        TEXT REFERENCES launch_batches(id) ON DELETE SET NULL,
  donut_id        TEXT NOT NULL,
  cdp_port        INTEGER NOT NULL CHECK (cdp_port BETWEEN 1 AND 65535),
  ws_path         TEXT NOT NULL,
  browser_version TEXT,
  headless        INTEGER NOT NULL DEFAULT 0,
  attached        INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'running'
                  CHECK (status IN ('running','stopping','ended')),
  started_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  last_seen_at    TEXT,
  ended_at        TEXT,
  end_reason      TEXT
);
CREATE UNIQUE INDEX ux_sessions_active_profile ON browser_sessions(profile_id)
  WHERE status IN ('running','stopping');
CREATE INDEX ix_sessions_status ON browser_sessions(status);
CREATE INDEX ix_sessions_batch  ON browser_sessions(batch_id);

CREATE TABLE launch_jobs (
  id           TEXT PRIMARY KEY,
  batch_id     TEXT NOT NULL REFERENCES launch_batches(id) ON DELETE CASCADE,
  profile_id   TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL,
  status       TEXT NOT NULL DEFAULT 'queued'
               CHECK (status IN ('queued','launching','running','failed','skipped','cancelled','stopped')),
  attempt      INTEGER NOT NULL DEFAULT 0,
  session_id   TEXT REFERENCES browser_sessions(id) ON DELETE SET NULL,
  error        TEXT,
  started_at   TEXT,
  finished_at  TEXT,
  UNIQUE (batch_id, seq),
  UNIQUE (batch_id, profile_id)
);
CREATE INDEX ix_jobs_batch_status ON launch_jobs(batch_id, status, seq);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
