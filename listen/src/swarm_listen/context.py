"""Context Buffer: ventana rodante (últimos X segundos) de transcripción final + eventos externos, por stream."""

from __future__ import annotations

import bisect
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

SOURCE_LABEL = {"stt": "voz"}


def parse_iso(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def to_iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass(order=True)
class ContextEntry:
    wall_start: datetime
    id: str = field(compare=False)
    kind: str = field(compare=False)  # transcript | event
    wall_end: datetime = field(compare=False)
    text: str = field(compare=False)
    source: str = field(compare=False, default="stt")
    author: str | None = field(compare=False, default=None)
    meta: dict = field(compare=False, default_factory=dict)
    seq: int = field(compare=False, default=0)

    def to_json(self) -> dict:
        d = {
            "id": self.id, "kind": self.kind, "source": self.source, "seq": self.seq,
            "wall": to_iso(self.wall_start), "text": self.text,
        }
        if self.kind == "transcript":
            d["wall_end"] = to_iso(self.wall_end)
        if self.author:
            d["author"] = self.author
        if self.meta:
            d["meta"] = self.meta
        return d

    def render(self) -> str:
        hhmmss = self.wall_start.astimezone().strftime("%H:%M:%S")
        who = f"@{self.author}: " if self.author else ""
        return f"[{hhmmss}] ({SOURCE_LABEL.get(self.source, self.source)}) {who}{self.text}"


class ContextBuffer:
    def __init__(self, window_s: int, max_chars: int) -> None:
        self.window_s = window_s
        self.max_chars = max_chars
        self._entries: list[ContextEntry] = []
        self._ids: set[str] = set()
        self._chars = 0

    def __len__(self) -> int:
        return len(self._entries)

    def add(self, e: ContextEntry, now: datetime | None = None) -> None:
        if e.id in self._ids:
            return
        bisect.insort(self._entries, e)  # ordenado por wall_start (los eventos pueden llegar con ts anterior)
        self._ids.add(e.id)
        self._chars += len(e.text)
        self.prune(now)

    def prune(self, now: datetime | None = None) -> None:
        now = now or datetime.now(timezone.utc)
        cutoff = now - timedelta(seconds=self.window_s)
        while self._entries and (
            (self._entries[0].kind == "transcript" and self._entries[0].wall_end < cutoff)
            or (self._entries[0].kind == "event" and self._entries[0].wall_start < cutoff)
            or self._chars > self.max_chars
        ):
            old = self._entries.pop(0)
            self._ids.discard(old.id)
            self._chars -= len(old.text)

    def entries(self, seconds: float | None = None, sources: set[str] | None = None, now: datetime | None = None) -> list[ContextEntry]:
        self.prune(now)
        out = self._entries
        if seconds is not None:
            cutoff = (now or datetime.now(timezone.utc)) - timedelta(seconds=seconds)
            out = [e for e in out if e.wall_start >= cutoff or e.wall_end >= cutoff]
        if sources:
            out = [e for e in out if e.source in sources]
        return list(out)

    def snapshot(self, seconds: float | None = None, sources: set[str] | None = None, include_entries: bool = True) -> dict:
        now = datetime.now(timezone.utc)
        entries = self.entries(seconds, sources, now)
        window = seconds if seconds is not None else self.window_s
        text = "\n".join(e.render() for e in entries)
        snap = {
            "window_s": window,
            "from": to_iso(now - timedelta(seconds=window)),
            "to": to_iso(now),
            "entries_count": len(entries),
            "chars": len(text),
            "last_entry_id": entries[-1].id if entries else None,
            "text": text,
        }
        if include_entries:
            snap["entries"] = [e.to_json() for e in entries]
        return snap
