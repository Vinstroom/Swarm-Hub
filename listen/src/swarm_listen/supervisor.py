"""Supervisor: registro 1-URL→1-worker, proceso de inferencia, context buffers, leases y reinicios."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import multiprocessing as mp
import os
import secrets
import socket
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

from .bus import Bus, RedisBridge
from .config import Settings
from .context import ContextBuffer, ContextEntry, parse_iso, to_iso
from .inference import serve
from .store import Store
from .worker import run_worker

log = logging.getLogger("swarm_listen")
MP = mp.get_context("spawn")


class ListenError(Exception):
    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def normalize_url(url: str) -> str:
    url = url.strip()
    parts = urlsplit(url)
    if not parts.scheme:
        return os.path.normcase(os.path.abspath(url))
    query = urlencode([(k, v) for k, v in parse_qsl(parts.query) if not k.lower().startswith("utm_")])
    path = parts.path.rstrip("/") or ""
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), path, query, ""))


def stream_id_for(url: str) -> str:
    return "st_" + hashlib.sha1(normalize_url(url).encode()).hexdigest()[:10]


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@dataclass
class StreamHandle:
    id: str
    url: str
    label: str | None
    language: str | None
    window_s: int
    keep: str
    registered_at: float
    ctx: ContextBuffer
    desired: str = "running"
    state: str = "stopped"
    status: dict = field(default_factory=dict)
    metrics: dict = field(default_factory=dict)
    session: int = 0
    proc: mp.Process | None = None
    conn: object | None = None
    leases: dict[str, float] = field(default_factory=dict)
    crashes: deque = field(default_factory=lambda: deque(maxlen=10))
    restart_task: asyncio.Task | None = None
    finals: int = 0
    events: int = 0
    reconnects: int = 0
    last_final_at: str | None = None

    def to_json(self, bus: Bus) -> dict:
        return {
            "stream_id": self.id, "url": self.url, "label": self.label, "language": self.language,
            "window_s": self.window_s, "keep": self.keep, "desired_state": self.desired, "state": self.state,
            "session": self.session, "status": self.status, "metrics": self.metrics,
            "leases": len(self.leases), "subscribers": bus.subscriber_count(self.id),
            "finals": self.finals, "events": self.events, "reconnects": self.reconnects,
            "last_final_at": self.last_final_at, "last_seq": bus.last_seq(self.id),
            "context": {"entries": len(self.ctx), "window_s": self.window_s},
            "worker_pid": self.proc.pid if self.proc and self.proc.is_alive() else None,
        }


class InferenceHost:
    """Proceso de inferencia con puerto fijo (los workers reconectan solos si se reinicia)."""

    def __init__(self, settings: Settings) -> None:
        self.settings = settings
        self.authkey = secrets.token_bytes(32)
        self.port = free_port()
        self.proc: mp.Process | None = None
        self.info: dict = {}
        self.restarts = 0
        self._stopping = False

    @property
    def address(self) -> tuple[str, int]:
        return ("127.0.0.1", self.port)

    def start_blocking(self, timeout: float = 600) -> dict:
        parent, child = MP.Pipe(duplex=False)
        d = self.settings.to_worker_dict()
        self.proc = MP.Process(target=serve, args=(d, child, self.authkey, self.port), daemon=True, name="listen-inference")
        self.proc.start()
        child.close()
        if not parent.poll(timeout):
            raise RuntimeError("el proceso de inferencia no arrancó a tiempo")
        info = parent.recv()
        if not info.get("ok"):
            raise RuntimeError(f"inferencia: {info.get('error')}")
        self.info = info
        return info

    async def watch(self) -> None:
        while not self._stopping:
            await asyncio.sleep(2)
            if self.proc and not self.proc.is_alive() and not self._stopping:
                self.restarts += 1
                log.error("proceso de inferencia caído (código %s); reiniciando", self.proc.exitcode)
                try:
                    await asyncio.to_thread(self.start_blocking)
                except Exception as exc:  # noqa: BLE001
                    log.error("no se pudo reiniciar la inferencia: %s", exc)
                    await asyncio.sleep(10)

    def stop(self) -> None:
        self._stopping = True
        if self.proc and self.proc.is_alive():
            self.proc.terminate()
            self.proc.join(5)


class StreamManager:
    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self.store = Store(settings.db_path)
        self.bus = Bus(settings.replay_size, on_seq=self.store.set_last_seq)
        self.inference = InferenceHost(settings)
        self.streams: dict[str, StreamHandle] = {}
        self.loop: asyncio.AbstractEventLoop | None = None
        self.started_at = time.time()
        self._tasks: list[asyncio.Task] = []
        self._stopping = False

    # ------------------------------------------------------------------ ciclo de vida

    async def start(self) -> None:
        self.loop = asyncio.get_running_loop()
        info = await asyncio.to_thread(self.inference.start_blocking)
        log.info("inferencia lista: %s %s en %s", info["engine"], info["model"], self.inference.address)
        if self.s.redis_url:
            self.bus.redis = RedisBridge(self.s.redis_url, self.inject_threadsafe)
            await self.bus.redis.start()
        self._tasks.append(asyncio.create_task(self.inference.watch()))
        self._tasks.append(asyncio.create_task(self._lease_reaper()))
        for row in self.store.streams():
            h = self._handle_from_row(row)
            self.bus.init_seq(h.id, row["last_seq"])
            self._restore_context(h)
            self.streams[h.id] = h
            if h.desired == "running":
                self._spawn(h)

    async def stop(self) -> None:
        self._stopping = True
        for t in self._tasks:
            t.cancel()
        for h in self.streams.values():
            self._stop_worker(h)
        for h in self.streams.values():
            if h.proc:
                await asyncio.to_thread(h.proc.join, 10)
        self.inference.stop()
        if self.bus.redis:
            await self.bus.redis.close()
        self.store.close()

    def _handle_from_row(self, row: dict) -> StreamHandle:
        return StreamHandle(
            id=row["id"], url=row["url"], label=row["label"], language=row["language"], window_s=row["window_s"],
            keep=row["keep"], registered_at=row["registered_at"], desired=row["desired_state"],
            ctx=ContextBuffer(row["window_s"], self.s.max_context_chars),
        )

    def _restore_context(self, h: StreamHandle) -> None:
        since = to_iso(datetime.now(timezone.utc) - timedelta(seconds=h.window_s))
        for t in self.store.transcripts(h.id, since_iso=since):
            h.ctx.add(ContextEntry(parse_iso(t["wall_start"]), t["id"], "transcript", parse_iso(t["wall_end"]), t["text"], "stt", seq=t["seq"]))
        for e in self.store.events(h.id, since):
            w = parse_iso(e["wall"])
            h.ctx.add(ContextEntry(w, e["id"], "event", w, e["text"], e["source"], e["author"], e["meta"], seq=e["seq"]))

    # ------------------------------------------------------------------ API pública

    def get(self, stream_id: str) -> StreamHandle:
        h = self.streams.get(stream_id)
        if not h:
            raise ListenError(404, "stream_not_found", "Stream no encontrado")
        return h

    def create(self, url: str, label: str | None, language: str | None, window_s: int | None, keep: str, lease_ttl_s: float | None) -> tuple[StreamHandle, bool]:
        sid = stream_id_for(url)
        h = self.streams.get(sid)
        created = h is None
        if h is None:
            h = StreamHandle(
                id=sid, url=url.strip(), label=label, language=language or self.s.default_language,
                window_s=window_s or self.s.default_window_s, keep=keep, registered_at=time.time(),
                ctx=ContextBuffer(window_s or self.s.default_window_s, self.s.max_context_chars),
            )
            self.streams[sid] = h
        else:
            if label is not None:
                h.label = label
            if window_s and window_s != h.window_s:
                h.window_s = h.ctx.window_s = window_s
            if keep == "pinned":
                h.keep = "pinned"  # un pin gana a los leases
        h.desired = "running"
        self.store.upsert_stream({
            "id": h.id, "url": h.url, "url_norm": normalize_url(h.url), "label": h.label, "language": h.language,
            "window_s": h.window_s, "keep": h.keep, "desired_state": "running", "registered_at": h.registered_at,
        })
        if lease_ttl_s:
            self.lease(h.id, lease_ttl_s)
        if not (h.proc and h.proc.is_alive()):
            self._spawn(h)
        return h, created

    def delete(self, stream_id: str, purge: bool = False) -> None:
        h = self.get(stream_id)
        h.desired = "stopped"
        self.store.set_desired(h.id, "stopped")
        self._stop_worker(h)
        if purge:
            self.store.delete_stream(h.id)
            del self.streams[h.id]

    def lease(self, stream_id: str, ttl_s: float, lease_id: str | None = None) -> dict:
        h = self.get(stream_id)
        lease_id = lease_id or uuid.uuid4().hex[:12]
        h.leases[lease_id] = time.time() + ttl_s
        if h.desired != "running":
            self.create(h.url, None, None, None, h.keep, None)
        return {"lease_id": lease_id, "expires_in_s": ttl_s}

    async def _lease_reaper(self) -> None:
        while True:
            await asyncio.sleep(5)
            now = time.time()
            for h in list(self.streams.values()):
                for lid, exp in list(h.leases.items()):
                    if exp < now:
                        del h.leases[lid]
                if h.keep == "lease" and h.desired == "running" and not h.leases:
                    log.info("stream %s sin leases: se detiene", h.id)
                    self.delete(h.id)

    def inject(self, stream_id: str, events: list[dict]) -> list[dict]:
        h = self.get(stream_id)
        out = []
        for ev in events:
            text = str(ev.get("text", "")).strip()
            if not text:
                raise ListenError(400, "invalid_event", "Cada evento necesita `text`")
            wall = ev.get("ts") or ev.get("wall")
            when = parse_iso(wall) if isinstance(wall, str) else datetime.now(timezone.utc)
            data = {
                "id": ev.get("id") or f"evt_{uuid.uuid4().hex[:16]}",
                "source": str(ev.get("source") or "external")[:40],
                "author": ev.get("author"),
                "text": text[:4000],
                "wall": to_iso(when),
                "meta": ev.get("meta") or {},
            }
            msg = self.bus.publish(h.id, "event", data, h.session)
            self.store.add_event(h.id, msg.seq, data)
            h.ctx.add(ContextEntry(when, data["id"], "event", when, data["text"], data["source"], data["author"], data["meta"], seq=msg.seq))
            h.events += 1
            out.append({**data, "seq": msg.seq})
        self._snapshot(h)
        return out

    def inject_threadsafe(self, stream_id: str, payload: dict) -> None:
        events = payload if isinstance(payload, list) else payload.get("events", [payload])
        try:
            self.inject(stream_id, events)
        except ListenError as exc:
            log.warning("inject rechazado: %s", exc.message)

    def context(self, stream_id: str, seconds: float | None, sources: set[str] | None, include_entries: bool) -> dict:
        h = self.get(stream_id)
        snap = h.ctx.snapshot(seconds, sources, include_entries)
        return {"stream_id": h.id, "seq": self.bus.last_seq(h.id), **snap}

    # ------------------------------------------------------------------ workers

    def _spawn(self, h: StreamHandle) -> None:
        if self._stopping:
            return
        parent, child = MP.Pipe(duplex=True)
        cfg = {
            "stream_id": h.id, "url": h.url, "language": h.language, "registered_at": h.registered_at,
            "session": h.session, "settings": self.s.to_worker_dict(),
        }
        proc = MP.Process(target=run_worker, args=(cfg, child, self.inference.address, self.inference.authkey), daemon=True, name=f"listen-{h.id}")
        proc.start()
        child.close()
        h.proc, h.conn, h.state = proc, parent, "starting"
        threading.Thread(target=self._reader, args=(h, parent, proc), daemon=True).start()

    def _reader(self, h: StreamHandle, conn, proc: mp.Process) -> None:
        assert self.loop is not None
        try:
            while True:
                msg = conn.recv()
                self.loop.call_soon_threadsafe(self._on_msg, h, msg)
        except (EOFError, OSError):
            pass
        proc.join(5)
        self.loop.call_soon_threadsafe(self._on_exit, h, proc)

    def _stop_worker(self, h: StreamHandle) -> None:
        if h.restart_task:
            h.restart_task.cancel()
            h.restart_task = None
        if h.conn:
            try:
                h.conn.send({"op": "stop"})
            except (OSError, EOFError):
                pass

    def _on_exit(self, h: StreamHandle, proc: mp.Process) -> None:
        if h.proc is not proc:
            return
        h.proc, h.conn = None, None
        if h.desired != "running" or self._stopping:
            self._set_state(h, {"state": "stopped", "reason": None})
            return
        # Crash del worker (no una reconexión normal, que el worker maneja solo)
        h.crashes.append(time.time())
        recent = [c for c in h.crashes if c > time.time() - 300]
        if len(recent) >= 5:
            self._set_state(h, {"state": "failed", "reason": f"el worker falló {len(recent)} veces en 5 min (código {proc.exitcode})"})
            return
        delay = min(60, 2 ** (len(recent) - 1))
        self._set_state(h, {"state": "backoff", "reason": f"worker terminó (código {proc.exitcode})", "next_retry_ms": delay * 1000, "attempt": len(recent)})

        async def restart():
            await asyncio.sleep(delay)
            if h.desired == "running" and not (h.proc and h.proc.is_alive()):
                self._spawn(h)

        h.restart_task = asyncio.create_task(restart())

    def _set_state(self, h: StreamHandle, status: dict) -> None:
        prev = h.state
        h.state = status["state"]
        if h.state == "live" and status.get("previous_state") == "connecting" and h.session > 1:
            h.reconnects += 1
        data = {
            "state": h.state, "previous_state": status.get("previous_state", prev), "reason": status.get("reason"),
            "attempt": status.get("attempt", 0), "next_retry_ms": status.get("next_retry_ms"), "gap_ms": status.get("gap_ms"),
            "lag_s": status.get("lag_s", h.metrics.get("lag_s")), "resolver": status.get("resolver"), "url": h.url,
        }
        h.status = data
        self.bus.publish(h.id, "stream.status", data, h.session)

    def _on_msg(self, h: StreamHandle, msg: dict) -> None:
        t = msg.get("t")
        if "session" in msg:
            h.session = msg["session"]
        if t == "status":
            self._set_state(h, msg)
        elif t in ("partial", "final"):
            self._on_segment(h, msg)
        elif t == "metrics":
            h.metrics = {k: v for k, v in msg.items() if k != "t"}
        elif t == "gap":
            data = {**h.status, "state": h.state, "gap_ms": msg["gap_ms"], "reason": msg["reason"], "url": h.url}
            self.bus.publish(h.id, "stream.status", data, h.session)
        elif t == "log":
            log.warning("[%s] %s", h.id, msg.get("msg"))

    def _on_segment(self, h: StreamHandle, msg: dict) -> None:
        data = {
            "id": msg["id"], "text": msg["text"], "lang": msg.get("lang"),
            "audio": {"start": msg["audio"][0], "end": msg["audio"][1]},
            "wall": {"start": msg["wall"][0], "end": msg["wall"][1]},
            "confidence": msg.get("confidence"),
            "words": [{"w": w[2], "s": w[0], "e": w[1], "p": w[3]} for w in msg["words"]] if msg.get("words") else None,
            "speaker": None,
            "truncated": bool(msg.get("truncated")),
            "engine": {"name": self.inference.info.get("engine"), "model": self.inference.info.get("model")},
            "latency_ms": msg.get("latency_ms"),
        }
        if msg["t"] == "partial":
            data.pop("words")
            self.bus.publish(h.id, "transcript.partial", data, h.session)
            return
        m = self.bus.publish(h.id, "transcript.final", data, h.session)
        self.store.add_transcript(h.id, m.seq, {**data, "session": h.session})
        h.ctx.add(ContextEntry(parse_iso(data["wall"]["start"]), data["id"], "transcript", parse_iso(data["wall"]["end"]), data["text"], "stt", seq=m.seq))
        h.finals += 1
        h.last_final_at = data["wall"]["end"]
        self._snapshot(h)

    def _snapshot(self, h: StreamHandle) -> None:
        if any(s.snapshot for s in self.bus._subs) or self.bus.redis:  # noqa: SLF001
            self.bus.publish_snapshot(h.id, h.ctx.snapshot(include_entries=True), h.session)

    def health(self) -> dict:
        return {
            "ok": bool(self.inference.proc and self.inference.proc.is_alive()),
            "uptime_s": int(time.time() - self.started_at),
            "inference": {
                **{k: v for k, v in self.inference.info.items() if k != "address"},
                "alive": bool(self.inference.proc and self.inference.proc.is_alive()),
                "restarts": self.inference.restarts,
            },
            "streams": {s: sum(1 for h in self.streams.values() if h.state == s) for s in {h.state for h in self.streams.values()}},
            "subscribers": self.bus.subscriber_count(),
            "redis": bool(self.bus.redis),
        }
