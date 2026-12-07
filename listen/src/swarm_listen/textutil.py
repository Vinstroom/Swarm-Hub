"""Normalización de texto, comparación de palabras y WER."""

from __future__ import annotations

import re
import unicodedata

_PUNCT = re.compile(r"[^\w\s]", re.UNICODE)


def norm_word(w: str) -> str:
    """minúsculas, sin acentos ni puntuación: para comparar hipótesis y deduplicar."""
    w = unicodedata.normalize("NFKD", w.lower())
    w = "".join(c for c in w if not unicodedata.combining(c))
    return _PUNCT.sub("", w).strip()


def norm_words(text: str) -> list[str]:
    return [n for n in (norm_word(w) for w in text.split()) if n]


def wer(reference: str, hypothesis: str) -> float:
    r, h = norm_words(reference), norm_words(hypothesis)
    if not r:
        return 0.0 if not h else 1.0
    prev = list(range(len(h) + 1))
    for i, rw in enumerate(r, 1):
        cur = [i] + [0] * len(h)
        for j, hw in enumerate(h, 1):
            cur[j] = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (rw != hw))
        prev = cur
    return prev[-1] / len(r)


def overlap_len(tail: list[str], head: list[str], min_words: int = 3) -> int:
    """Longitud del mayor sufijo de `tail` que coincide con un prefijo de `head` (palabras normalizadas)."""
    best = 0
    for k in range(min(len(tail), len(head)), min_words - 1, -1):
        if tail[-k:] == head[:k]:
            best = k
            break
    return best
