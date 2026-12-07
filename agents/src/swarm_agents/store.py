"""SQLite: personas (editables por API) y log de salidas."""

from __future__ import annotations

import json
import sqlite3
import threading
from pathlib import Path

from .personas import Persona

SCHEMA = """
CREATE TABLE IF NOT EXISTS personas (
  id         TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS outputs (
  id         TEXT PRIMARY KEY,
  agent_id   TEXT NOT NULL,
  stream_id  TEXT NOT NULL,
  created_at TEXT NOT NULL,
  text       TEXT NOT NULL,
  payload    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_outputs_created ON outputs(created_at);
CREATE INDEX IF NOT EXISTS ix_outputs_agent ON outputs(agent_id, created_at);
"""


class Store:
    def __init__(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(str(path), check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._lock = threading.Lock()
        with self._lock:
            self._db.executescript("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;")
            self._db.executescript(SCHEMA)

    def close(self) -> None:
        with self._lock:
            self._db.close()

    def personas(self) -> list[Persona]:
        with self._lock:
            rows = self._db.execute("SELECT data FROM personas ORDER BY id").fetchall()
        return [Persona(**json.loads(r["data"])) for r in rows]

    def save_persona(self, p: Persona) -> None:
        with self._lock:
            self._db.execute(
                """INSERT INTO personas(id, data) VALUES (?, ?)
                   ON CONFLICT(id) DO UPDATE SET data = excluded.data,
                     updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')""",
                (p.id, p.model_dump_json()),
            )

    def delete_persona(self, agent_id: str) -> bool:
        with self._lock:
            return self._db.execute("DELETE FROM personas WHERE id = ?", (agent_id,)).rowcount > 0

    def replace_personas(self, personas: list[Persona]) -> None:
        with self._lock:
            self._db.execute("DELETE FROM personas")
            for p in personas:
                self._db.execute(
                    "INSERT INTO personas(id, data) VALUES (?, ?)",
                    (p.id, p.model_dump_json()),
                )

    def add_output(self, payload: dict) -> None:
        with self._lock:
            self._db.execute(
                "INSERT OR IGNORE INTO outputs(id, agent_id, stream_id, created_at, text, payload) VALUES (?,?,?,?,?,?)",
                (payload["id"], payload["agent_id"], payload["stream_id"], payload["created_at"], payload["text"], json.dumps(payload, ensure_ascii=False)),
            )

    def outputs(self, limit: int = 100, agent_id: str | None = None) -> list[dict]:
        sql = "SELECT payload FROM outputs"
        params: list = []
        if agent_id:
            sql += " WHERE agent_id = ?"
            params.append(agent_id)
        sql += " ORDER BY created_at DESC LIMIT ?"
        params.append(limit)
        with self._lock:
            rows = self._db.execute(sql, params).fetchall()
        return [json.loads(r["payload"]) for r in rows]
