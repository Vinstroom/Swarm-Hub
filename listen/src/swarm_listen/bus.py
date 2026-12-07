"""Bus de eventos: sobre JSON v1 con `seq` por stream, replay en memoria, suscriptores WebSocket y Redis opcional.

- `seq` es monótono por stream. Un hueco en `seq` = mensajes perdidos → `since=` o pedir snapshot.
- `context.snapshot` NO consume `seq`: lleva el `seq` del último mensaje incluido (es "el contexto hasta N").
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections import defaultdict, deque
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Callable

log = logging.getLogger("swarm_listen.bus")

ALL_TYPES = {"transcript.partial", "transcript.final", "event", "context.snapshot", "stream.status"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def dumps(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


@dataclass
class Message:
    stream_id: str
    seq: int
    type: str
    full: str  # JSON con todo
    lean: str  # JSON sin `words` (la mayoría de consumidores no lo quiere)


@dataclass(eq=False)
class Subscriber:
    streams: set[str] | None  # None = todos
    types: set[str]
    words: bool = False
    snapshot: bool = False
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=2000))
    dropped: bool = False

    def wants(self, stream_id: str, type_: str) -> bool:
        return (self.streams is None or stream_id in self.streams) and type_ in self.types


class Bus:
    def __init__(self, replay_size: int, on_seq: Callable[[str, int], None] | None = None) -> None:
        self.replay_size = replay_size
        self._seq: dict[str, int] = defaultdict(int)
        self._replay: dict[str, deque[Message]] = defaultdict(lambda: deque(maxlen=self.replay_size))
        self._subs: set[Subscriber] = set()
        self._on_seq = on_seq
        self.redis = None  # RedisBridge opcional

    def init_seq(self, stream_id: str, last_seq: int) -> None:
        # Margen tras reinicio: los parciales no se persisten, así que saltamos para no reutilizar números.
        self._seq[stream_id] = max(self._seq[stream_id], last_seq + 100 if last_seq else 0)

    def last_seq(self, stream_id: str) -> int:
        return self._seq[stream_id]

    def subscriber_count(self, stream_id: str | None = None) -> int:
        return sum(1 for s in self._subs if stream_id is None or s.streams is None or stream_id in s.streams)

    def publish(self, stream_id: str, type_: str, data: dict, session: int) -> Message:
        self._seq[stream_id] += 1
        seq = self._seq[stream_id]
        env = {"v": 1, "type": type_, "stream_id": stream_id, "seq": seq, "emitted_at": now_iso(), "session": session, "data": data}
        full = dumps(env)
        if isinstance(data, dict) and data.get("words") is not None:
            lean = dumps({**env, "data": {k: v for k, v in data.items() if k != "words"}})
        else:
            lean = full
        msg = Message(stream_id, seq, type_, full, lean)
        self._replay[stream_id].append(msg)
        self._fanout(msg)
        if self._on_seq and type_ != "transcript.partial":
            self._on_seq(stream_id, seq)
        if self.redis:
            self.redis.publish(msg)
        return msg

    def publish_snapshot(self, stream_id: str, snapshot: dict, session: int) -> None:
        env = {
            "v": 1, "type": "context.snapshot", "stream_id": stream_id, "seq": self._seq[stream_id],
            "emitted_at": now_iso(), "session": session, "data": snapshot,
        }
        text = dumps(env)
        for sub in list(self._subs):
            if sub.snapshot and sub.wants(stream_id, "context.snapshot"):
                self._offer(sub, text)
        if self.redis:
            self.redis.publish_snapshot(stream_id, text)

    def _fanout(self, msg: Message) -> None:
        for sub in list(self._subs):
            if sub.wants(msg.stream_id, msg.type):
                self._offer(sub, msg.full if sub.words else msg.lean)

    def _offer(self, sub: Subscriber, text: str) -> None:
        try:
            sub.queue.put_nowait(text)
        except asyncio.QueueFull:
            # Consumidor demasiado lento: se le desconecta (podrá reanudar con `since`).
            sub.dropped = True  # el emisor del WebSocket lo ve y cierra con 4008
            self._subs.discard(sub)
            log.warning("suscriptor desconectado por lento")

    def subscribe(self, sub: Subscriber) -> None:
        self._subs.add(sub)

    def unsubscribe(self, sub: Subscriber) -> None:
        self._subs.discard(sub)

    def replay(self, stream_id: str, since: int, sub: Subscriber) -> tuple[list[str], int]:
        """Mensajes con seq > since todavía en memoria. Devuelve (mensajes, seq más alto enviado)."""
        msgs = [m for m in self._replay.get(stream_id, ()) if m.seq > since and sub.wants(stream_id, m.type)]
        return [m.full if sub.words else m.lean for m in msgs], (msgs[-1].seq if msgs else since)

    def oldest_seq(self, stream_id: str) -> int | None:
        r = self._replay.get(stream_id)
        return r[0].seq if r else None


class RedisBridge:
    """Espeja el bus en Redis: Pub/Sub `listen:{id}` + Streams `listen:stream:{id}`; escucha `listen:*:inject`."""

    def __init__(self, url: str, on_inject: Callable[[str, dict], None], client=None) -> None:
        if client is None:
            import redis.asyncio as redis

            client = redis.from_url(url, decode_responses=True)
        self._r = client
        self._on_inject = on_inject
        self._tasks: set[asyncio.Task] = set()
        self._listener: asyncio.Task | None = None

    async def start(self) -> None:
        await self._r.ping()
        self._listener = asyncio.create_task(self._listen())

    async def _listen(self) -> None:
        pubsub = self._r.pubsub()
        await pubsub.psubscribe("listen:*:inject")
        async for m in pubsub.listen():
            if m.get("type") != "pmessage":
                continue
            stream_id = m["channel"].split(":")[1]
            try:
                self._on_inject(stream_id, json.loads(m["data"]))
            except Exception as exc:  # noqa: BLE001
                log.warning("inject inválido por Redis: %s", exc)

    def _spawn(self, coro) -> None:
        t = asyncio.create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)

    def publish(self, msg: Message) -> None:
        async def go():
            try:
                pipe = self._r.pipeline()
                pipe.publish(f"listen:{msg.stream_id}", msg.lean)
                pipe.xadd(f"listen:stream:{msg.stream_id}", {"data": msg.full}, maxlen=10000, approximate=True)
                await pipe.execute()
            except Exception as exc:  # noqa: BLE001
                log.warning("Redis publish falló: %s", exc)

        self._spawn(go())

    def publish_snapshot(self, stream_id: str, text: str) -> None:
        async def go():
            try:
                await self._r.publish(f"listen:{stream_id}:context", text)
            except Exception as exc:  # noqa: BLE001
                log.warning("Redis publish falló: %s", exc)

        self._spawn(go())

    async def close(self) -> None:
        if self._listener:
            self._listener.cancel()
        await self._r.aclose()
