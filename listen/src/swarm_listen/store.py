"""Persistencia local (SQLite, WAL): streams deseados, transcripciones finales y eventos inyectados."""

from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path

SCHEMA = """
CREATE TABLE IF NOT EXISTS streams (
  id            TEXT PRIMARY KEY,
  url           TEXT NOT NULL,
  url_norm      TEXT NOT NULL UNIQUE,
  label         TEXT,
  language      TEXT,
  window_s      INTEGER NOT NULL,
  keep          TEXT NOT NULL CHECK (keep IN ('pinned','lease')),
  desired_state TEXT NOT NULL CHECK (desired_state IN ('running','stopped')),
  registered_at REAL NOT NULL,
  last_seq      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS transcripts (
  id          TEXT PRIMARY KEY,
  stream_id   TEXT NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  session     INTEGER NOT NULL,
  text        TEXT NOT NULL,
  lang        TEXT,
  audio_start REAL NOT NULL,
  audio_end   REAL NOT NULL,
  wall_start  TEXT NOT NULL,
  wall_end    TEXT NOT NULL,
  confidence  REAL,
  truncated   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_transcripts_stream_wall ON transcripts(stream_id, wall_end);
CREATE TABLE IF NOT EXISTS events (
  id        TEXT PRIMARY KEY,
  stream_id TEXT NOT NULL REFERENCES streams(id) ON DELETE CASCADE,
  seq       INTEGER NOT NULL,
  source    TEXT NOT NULL,
  author    TEXT,
  text      TEXT NOT NULL,
  wall      TEXT NOT NULL,
  meta      TEXT
);
CREATE INDEX IF NOT EXISTS ix_events_stream_wall ON events(stream_id, wall);
"""


class Store:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            self._db.executescript("PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL;")
            self._db.executescript(SCHEMA)

    def _exec(self, sql: str, params=()) -> sqlite3.Cursor:
        with self._lock:
            return self._db.execute(sql, params)

    def close(self) -> None:
        with self._lock:
            self._db.close()

    # streams
    def upsert_stream(self, s: dict) -> None:
        self._exec(
            """INSERT INTO streams(id, url, url_norm, label, language, window_s, keep, desired_state, registered_at)
               VALUES (:id, :url, :url_norm, :label, :language, :window_s, :keep, :desired_state, :registered_at)
               ON CONFLICT(id) DO UPDATE SET label=excluded.label, language=excluded.language,
                 window_s=excluded.window_s, keep=excluded.keep, desired_state=excluded.desired_state""",
            s,
        )

    def set_desired(self, stream_id: str, state: str) -> None:
        self._exec("UPDATE streams SET desired_state = ? WHERE id = ?", (state, stream_id))

    def set_last_seq(self, stream_id: str, seq: int) -> None:
        self._exec("UPDATE streams SET last_seq = ? WHERE id = ? AND last_seq < ?", (seq, stream_id, seq))

    def streams(self) -> list[dict]:
        return [dict(r) for r in self._exec("SELECT * FROM streams ORDER BY created_at")]

    def delete_stream(self, stream_id: str) -> None:
        self._exec("DELETE FROM streams WHERE id = ?", (stream_id,))

    # transcripciones / eventos
    def add_transcript(self, stream_id: str, seq: int, d: dict) -> None:
        self._exec(
            """INSERT OR REPLACE INTO transcripts(id, stream_id, seq, session, text, lang, audio_start, audio_end,
                 wall_start, wall_end, confidence, truncated) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)""",
            (d["id"], stream_id, seq, d["session"], d["text"], d.get("lang"), d["audio"]["start"], d["audio"]["end"],
             d["wall"]["start"], d["wall"]["end"], d.get("confidence"), int(bool(d.get("truncated")))),
        )

    def add_event(self, stream_id: str, seq: int, e: dict) -> None:
        self._exec(
            "INSERT OR REPLACE INTO events(id, stream_id, seq, source, author, text, wall, meta) VALUES (?,?,?,?,?,?,?,?)",
            (e["id"], stream_id, seq, e["source"], e.get("author"), e["text"], e["wall"], json.dumps(e.get("meta") or {})),
        )

    def transcripts(self, stream_id: str, since_iso: str | None = None, until_iso: str | None = None, limit: int = 5000) -> list[dict]:
        sql = "SELECT * FROM transcripts WHERE stream_id = ?"
        params: list = [stream_id]
        if since_iso:
            sql += " AND wall_end >= ?"
            params.append(since_iso)
        if until_iso:
            sql += " AND wall_start <= ?"
            params.append(until_iso)
        sql += " ORDER BY wall_start LIMIT ?"
        params.append(limit)
        return [dict(r) for r in self._exec(sql, params)]

    def events(self, stream_id: str, since_iso: str) -> list[dict]:
        rows = self._exec("SELECT * FROM events WHERE stream_id = ? AND wall >= ? ORDER BY wall", (stream_id, since_iso))
        return [{**dict(r), "meta": json.loads(r["meta"] or "{}")} for r in rows]
