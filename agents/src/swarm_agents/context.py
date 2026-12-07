"""Contexto reciente por stream (desde Swarm Listen o eventos manuales)."""

from __future__ import annotations

import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timezone


@dataclass
class ContextEvent:
    stream_id: str
    kind: str  # transcript | event
    text: str
    source: str = "stt"  # stt | chat | external | log | bot | …
    author: str | None = None
    seq: int | None = None
    wall: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    received_at: float = field(default_factory=time.monotonic)
    meta: dict = field(default_factory=dict)

    @property
    def is_bot(self) -> bool:
        return self.source == "bot"

    def render(self) -> str:
        hhmmss = self.wall.astimezone().strftime("%H:%M:%S")
        label = "voz" if self.kind == "transcript" else self.source
        who = f"@{self.author}: " if self.author and not self.is_bot else (f"{self.author}: " if self.author else "")
        return f"[{hhmmss}] ({label}) {who}{self.text}"


class StreamContext:
    def __init__(self, seconds: float, max_chars: int) -> None:
        self.seconds = seconds
        self.max_chars = max_chars
        self._events: deque[ContextEvent] = deque(maxlen=500)
        self._seen: set[str] = set()

    def add(self, ev: ContextEvent) -> bool:
        key = f"{ev.seq}" if ev.seq is not None else f"{ev.kind}:{ev.author}:{ev.text}:{ev.wall.timestamp():.1f}"
        if key in self._seen:
            return False
        self._seen.add(key)
        if len(self._seen) > 5000:
            self._seen = {f"{e.seq}" for e in self._events if e.seq is not None}
        self._events.append(ev)
        return True

    def lines(self, before: ContextEvent | None = None, now: datetime | None = None) -> list[str]:
        """Líneas recientes (sin incluir `before`), recortando por antigüedad y luego por presupuesto de caracteres."""
        now = now or datetime.now(timezone.utc)
        recent = [e for e in self._events if (now - e.wall).total_seconds() <= self.seconds and e is not before]
        out: list[str] = []
        total = 0
        for e in reversed(recent):
            line = e.render()
            if total + len(line) + 1 > self.max_chars:
                break
            out.append(line)
            total += len(line) + 1
        return list(reversed(out))
