"""Colas de salida: WebSocket (siempre), Redis Stream `agents:out` (opcional), JSONL (opcional) y SQLite."""

from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass, field
from pathlib import Path

from .store import Store

log = logging.getLogger("swarm_agents")


@dataclass(eq=False)
class WsSubscriber:
    types: set[str]
    queue: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=1000))
    dropped: bool = False


class OutputHub:
    def __init__(self, store: Store | None, redis_client=None, jsonl: Path | None = None, stream_maxlen: int = 10_000) -> None:
        self.store = store
        self.redis = redis_client
        self.jsonl = jsonl
        self.stream_maxlen = stream_maxlen
        self.subs: set[WsSubscriber] = set()
        self.outputs_emitted = 0

    def _fanout(self, type_: str, text: str) -> None:
        for sub in list(self.subs):
            if type_ not in sub.types:
                continue
            try:
                sub.queue.put_nowait(text)
            except asyncio.QueueFull:
                sub.dropped = True
                self.subs.discard(sub)

    async def output(self, payload: dict) -> None:
        self.outputs_emitted += 1
        text = json.dumps(payload, ensure_ascii=False)
        self._fanout("agent.output", text)
        if self.store:
            self.store.add_output(payload)
        if self.jsonl:
            self.jsonl.parent.mkdir(parents=True, exist_ok=True)
            with self.jsonl.open("a", encoding="utf-8") as f:
                f.write(text + "\n")
        if self.redis is not None:
            try:
                await self.redis.xadd("agents:out", {"data": text}, maxlen=self.stream_maxlen, approximate=True)
            except Exception as exc:  # noqa: BLE001
                log.warning("Redis XADD falló: %s", exc)

    async def decision(self, entry: dict) -> None:
        self._fanout("agent.decision", json.dumps(entry, ensure_ascii=False))

    def context(self, entry: dict) -> None:
        self._fanout("context.event", json.dumps(entry, ensure_ascii=False))

    def state(self, snapshot: dict) -> None:
        self._fanout("agents.state", json.dumps({"v": 1, "type": "agents.state", **snapshot}, ensure_ascii=False))
