"""Estilo de escritura de chat aplicado a la salida del modelo.

Pedirle al modelo «escribe en minúsculas» o «no digas che» funciona a medias: las negaciones se cuelan y los
errores de ortografía "naturales" casi nunca salen. Por eso, además de las reglas del prompt, la salida pasa
por este filtro determinista: minúsculas, sin la muletilla «che» y, de vez en cuando, una errata de tecleo.
"""

from __future__ import annotations

import random
import re

_ACCENTED = "áéíóúü"
_PLAIN = {"á": "a", "é": "e", "í": "i", "ó": "o", "ú": "u", "ü": "u"}
_LETTERS = "a-záéíóúüñ"

# «che» suelto, con las comas que lo rodean. No toca «leche», «noche» ni «el Che» (Guevara).
_CHE = re.compile(r"(,\s*)?\bche\b(\s*,)?", re.IGNORECASE)
_ARTICLE_BEFORE = re.compile(r"\b(el|al|del)\s*$", re.IGNORECASE)
_HAS_CONTENT = re.compile(r"[^\W_]|[\U0001F000-\U0001FAFF☀-➿]")  # letra, cifra o emoji


def strip_che(text: str) -> str:
    """Quita la muletilla «che» ("..., che." / "che, mirá" / "y che, no sé")."""

    def repl(m: re.Match[str]) -> str:
        if _ARTICLE_BEFORE.search(m.string[: m.start()]):
            return m.group(0)  # «el che»: es el apodo, no la muletilla
        return "," if m.group(1) and m.group(2) else ""

    out = _CHE.sub(repl, text)
    out = re.sub(r"\s+([,.!?;:…])", r"\1", out)
    out = re.sub(r",(\s*,)+", ",", out)
    out = re.sub(r"^[\s,;:]+", "", out)
    out = re.sub(r"\s{2,}", " ", out).strip()
    if out != text.strip() and not _HAS_CONTENT.search(out):
        return ""  # solo quedaba la muletilla ("Che.", "¡che!"): no hay mensaje
    return out


def _words(text: str) -> list[re.Match[str]]:
    return list(re.finditer(rf"[{_LETTERS}]{{4,}}", text, re.IGNORECASE))


def _drop_accent(text: str, rng: random.Random) -> str | None:
    cands = [m for m in _words(text) if any(c in _ACCENTED for c in m.group(0).lower())]
    if not cands:
        return None
    m = rng.choice(cands)
    word = m.group(0)
    idx = [i for i, c in enumerate(word.lower()) if c in _ACCENTED]
    i = rng.choice(idx)
    return text[: m.start()] + word[:i] + _PLAIN[word[i].lower()] + word[i + 1 :] + text[m.end() :]


def _drop_opening_mark(text: str, rng: random.Random) -> str | None:
    marks = [i for i, c in enumerate(text) if c in "¿¡"]
    if not marks:
        return None
    i = rng.choice(marks)
    return text[:i] + text[i + 1 :]


def _swap_letters(text: str, rng: random.Random) -> str | None:
    cands = [m for m in _words(text) if len(m.group(0)) >= 5]
    rng.shuffle(cands)
    for m in cands:
        w = m.group(0)
        spots = [i for i in range(1, len(w) - 2) if w[i].lower() != w[i + 1].lower()]
        if spots:
            i = rng.choice(spots)
            return text[: m.start()] + w[:i] + w[i + 1] + w[i] + w[i + 2 :] + text[m.end() :]
    return None


def _drop_letter(text: str, rng: random.Random) -> str | None:
    cands = [m for m in _words(text) if len(m.group(0)) >= 5]
    if not cands:
        return None
    m = rng.choice(cands)
    w = m.group(0)
    i = rng.randrange(1, len(w) - 1)
    return text[: m.start()] + w[:i] + w[i + 1 :] + text[m.end() :]


def _double_letter(text: str, rng: random.Random) -> str | None:
    cands = [m for m in _words(text) if len(m.group(0)) >= 4]
    if not cands:
        return None
    m = rng.choice(cands)
    w = m.group(0)
    spots = [i for i in range(1, len(w)) if w[i].lower() != w[i - 1].lower()]
    if not spots:
        return None
    i = rng.choice(spots)
    return text[: m.start()] + w[:i] + w[i] + w[i:] + text[m.end() :]


# Más peso a lo más típico al teclear en el móvil: tildes que faltan y signos de apertura omitidos.
_TYPOS = (
    (_drop_accent, 4),
    (_drop_opening_mark, 2),
    (_swap_letters, 2),
    (_drop_letter, 2),
    (_double_letter, 1),
)


def add_typo(text: str, rng: random.Random) -> str:
    """Una errata de tecleo (o el texto intacto si no hay dónde ponerla)."""
    bag = [fn for fn, weight in _TYPOS for _ in range(weight)]
    rng.shuffle(bag)
    for fn in dict.fromkeys(bag):  # cada tipo una vez, en orden aleatorio ponderado
        out = fn(text, rng)
        if out is not None and out != text:
            return out
    return text


def apply_style(
    text: str,
    rng: random.Random,
    *,
    lowercase: bool = True,
    no_che: bool = True,
    typo_rate: float = 0.0,
) -> str:
    """Devuelve el mensaje con el estilo de chat. Cadena vacía = no queda nada que decir."""
    if no_che:
        text = strip_che(text)
    if lowercase:
        text = text.lower()
    if text and typo_rate > 0 and rng.random() < typo_rate:
        text = add_typo(text, rng)
    return text.strip()
