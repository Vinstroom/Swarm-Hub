"""Proceso de inferencia compartido: carga el modelo una sola vez en la GPU y atiende a los workers.

Protocolo (multiprocessing.connection sobre TCP loopback con authkey):
    worker → {"id", "stream_id", "audio": bytes int16, "language", "prompt"}
    inferencia → {"id", "words": [[s, e, texto, p], …], "language", "inference_ms"} | {"id", "error"}

Cada worker tiene como mucho una petición en vuelo, así que una cola FIFO equivale a round-robin
entre streams: ninguno puede acaparar la GPU.
"""

from __future__ import annotations

import queue
import sys
import threading
import time
import traceback
from multiprocessing.connection import Client, Connection, Listener

import numpy as np


def serve(settings_dict: dict, ready_conn: Connection, authkey: bytes, port: int = 0) -> None:
    from .config import settings_from_dict
    from .engine import create_engine

    settings = settings_from_dict(settings_dict)
    _exit_with_parent()
    try:
        engine = create_engine(settings)
    except Exception as exc:  # noqa: BLE001
        ready_conn.send({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        return

    listener = Listener(("127.0.0.1", port), authkey=authkey)
    ready_conn.send({"ok": True, "address": listener.address, "engine": engine.name, "model": engine.model})

    requests: queue.Queue[tuple[Connection, dict]] = queue.Queue()
    stats = {"served": 0, "busy_ms": 0.0, "since": time.monotonic()}

    def reader(conn: Connection) -> None:
        try:
            while True:
                requests.put((conn, conn.recv()))
        except (EOFError, OSError):
            pass

    def acceptor() -> None:
        while True:
            try:
                conn = listener.accept()
            except Exception:  # noqa: BLE001 (handshake fallido: se ignora)
                continue
            threading.Thread(target=reader, args=(conn,), daemon=True).start()

    threading.Thread(target=acceptor, daemon=True).start()

    while True:
        conn, req = requests.get()
        if req.get("op") == "stats":
            elapsed = time.monotonic() - stats["since"]
            _send(conn, {"id": req["id"], "served": stats["served"], "busy_pct": 100 * stats["busy_ms"] / 1000 / max(elapsed, 1e-6)})
            stats.update(served=0, busy_ms=0.0, since=time.monotonic())
            continue
        try:
            audio = np.frombuffer(req["audio"], dtype=np.int16).astype(np.float32) / 32768.0
            hyp = engine.transcribe(audio, req.get("language"), req.get("prompt"))
            stats["served"] += 1
            stats["busy_ms"] += hyp.inference_ms
            _send(conn, {
                "id": req["id"],
                "words": [w.to_list() for w in hyp.words],
                "language": hyp.language,
                "inference_ms": hyp.inference_ms,
                "dropped_segments": hyp.dropped_segments,
            })
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc(file=sys.stderr)
            _send(conn, {"id": req.get("id"), "error": f"{type(exc).__name__}: {exc}"})


def _exit_with_parent() -> None:
    """En Windows un hijo `daemon` sobrevive si el padre muere de golpe: lo vigilamos y salimos (libera la VRAM)."""
    import multiprocessing
    import os
    from multiprocessing.connection import wait

    parent = multiprocessing.parent_process()
    if parent is None:
        return

    def watch() -> None:
        wait([parent.sentinel])
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def _send(conn: Connection, msg: dict) -> None:
    try:
        conn.send(msg)
    except (OSError, EOFError):
        pass


class InferenceClient:
    """Cliente bloqueante (se usa desde un hilo vía asyncio.to_thread). Reconecta si el proceso se reinicia."""

    def __init__(self, address, authkey: bytes) -> None:
        self.address = tuple(address)
        self.authkey = authkey
        self._conn: Connection | None = None
        self._next = 0
        self._lock = threading.Lock()

    def _connection(self) -> Connection:
        if self._conn is None:
            self._conn = Client(self.address, authkey=self.authkey)
        return self._conn

    def request(self, payload: dict, timeout: float = 30.0) -> dict:
        with self._lock:
            self._next += 1
            payload = {**payload, "id": self._next}
            try:
                conn = self._connection()
                conn.send(payload)
                if not conn.poll(timeout):
                    raise TimeoutError(f"inferencia sin respuesta en {timeout:.0f} s")
                resp = conn.recv()
            except (OSError, EOFError, TimeoutError):
                self.close()
                raise
            if resp.get("error"):
                raise RuntimeError(resp["error"])
            return resp

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except OSError:
                pass
            self._conn = None
