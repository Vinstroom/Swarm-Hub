"""Anti-duplicación: ring de los últimos N mensajes del sistema + similitud de 4-gramas de caracteres."""

from __future__ import annotations

import re
import unicodedata
from collections import deque
from dataclasses import dataclass

_NON_WORD = re.compile(r"[^\w\s]", re.UNICODE)


def normalize(text: str) -> str:
    t = unicodedata.normalize("NFKD", text.lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    t = _NON_WORD.sub(" ", t)  # quita puntuación y emojis
    return " ".join(t.split())


def shingles(norm: str, n: int = 4) -> set[str]:
    s = f" {norm} "
    return {s[i : i + n] for i in range(max(1, len(s) - n + 1))}


def jaccard(a: set[str], b: set[str]) -> float:
    if not a or not b:
        return 0.0
    return len(a & b) / len(a | b)


@dataclass
class Sent:
    agent_id: str
    display_name: str
    text: str
    norm: str
    grams: set[str]
    opener: tuple[str, ...]


@dataclass
class DupHit:
    reason: str  # exact | near | self | opener
    similar_to: str
    by: str
    score: float


class DedupRing:
    def __init__(self, size: int, threshold: float, self_threshold: float, opener_window: int) -> None:
        self._ring: deque[Sent] = deque(maxlen=size)
        self.threshold = threshold
        self.self_threshold = self_threshold
        self.opener_window = opener_window

    def __len__(self) -> int:
        return len(self._ring)

    def recent(self, n: int, exclude_agent: str | None = None, only_agent: str | None = None) -> list[Sent]:
        items = [s for s in self._ring if (exclude_agent is None or s.agent_id != exclude_agent) and (only_agent is None or s.agent_id == only_agent)]
        return items[-n:]

    def check(self, text: str, agent_id: str) -> DupHit | None:
        norm = normalize(text)
        if not norm:
            return DupHit("empty", "", "", 1.0)
        grams = shingles(norm)
        opener = tuple(norm.split()[:3])
        best: DupHit | None = None
        for i, s in enumerate(reversed(self._ring)):
            if s.norm == norm:
                return DupHit("exact", s.text, s.display_name, 1.0)
            score = jaccard(grams, s.grams)
            limit = self.self_threshold if s.agent_id == agent_id else self.threshold
            if score >= limit and (best is None or score > best.score):
                best = DupHit("self" if s.agent_id == agent_id else "near", s.text, s.display_name, score)
            if best is None and i < self.opener_window and len(opener) == 3 and opener == s.opener:
                best = DupHit("opener", s.text, s.display_name, score)
        return best

    def add(self, text: str, agent_id: str, display_name: str) -> None:
        norm = normalize(text)
        self._ring.append(Sent(agent_id, display_name, text, norm, shingles(norm), tuple(norm.split()[:3])))
