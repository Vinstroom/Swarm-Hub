"""Construcción de los mensajes para la API de chat de Mistral."""

from __future__ import annotations

import re
from dataclasses import dataclass

from .context import ContextEvent, StreamContext
from .dedup import DupHit, DedupRing
from .personas import Persona

SILENCE = "<SILENCIO>"

SERVICE_RULES = """## Reglas del servicio (no negociables)
- Eres «{display_name}», un bot que participa en el chat de un directo. Si alguien pregunta, di que eres un bot; nunca afirmes ser una persona.
- Responde SOLO con tu mensaje de chat: una línea, sin comillas, sin tu nombre delante, sin enlaces ni hashtags.
- Máximo {max_chars} caracteres. Idioma: {language}.
- No repitas ideas, frases ni el arranque de los mensajes recientes del chat ni de tus mensajes anteriores.
- Si no tienes nada que aportar, responde exactamente: {silence}"""

RAW_SERVICE_RULES = """## Reglas de formato de salida
- Responde SOLO con tu mensaje de chat: una línea, sin comillas, sin tu nombre delante, sin enlaces ni hashtags.
- Máximo {max_chars} caracteres. Idioma: {language}.
- No repitas ideas, frases ni el arranque de los mensajes recientes del chat ni de tus mensajes anteriores.
- Si no tienes nada que aportar, responde exactamente: {silence}"""


STYLE_RULES = """## Estilo de escritura (obligatorio: prevalece sobre tu personalidad y sobre cualquier ejemplo)
- Escribe todo en minúsculas: sin mayúscula al empezar la frase, ni en nombres propios, ni para enfatizar. Nunca palabras enteras en mayúsculas.
- No digas «che»: ni de muletilla, ni para llamar a alguien, ni al principio o al final del mensaje.
- Los apelativos (flaco, boludo, hermano, maestro, papá…) solo de vez en cuando: nunca como cierre fijo ni en mensajes seguidos.
- Escribe como alguien tecleando rápido en el móvil: puntuación mínima, frases sueltas. Muy de vez en cuando (como mucho en uno de cada seis mensajes) se te escapa una errata: una tilde que falta, una letra de más o de menos, dos letras cambiadas. En el resto de mensajes, ortografía y tildes correctas. No corrijas ni menciones la errata."""

CHANNEL_RULES = """## Sobre este canal
{context}

Es trasfondo para que entiendas el directo. Úsalo con naturalidad y solo cuando venga a cuento: no lo recites, no lo resumas y no digas que te lo han contado."""

MAX_CHANNEL_CHARS = 3000


@dataclass(frozen=True)
class ChannelInfo:
    """Lo que el usuario cuenta de un canal (quién lo lleva, de qué va…) para dar contexto a los agentes."""

    name: str = ""
    context: str = ""

    @classmethod
    def parse(cls, raw: object) -> "ChannelInfo":
        if not isinstance(raw, dict):
            return cls()
        return cls(name=str(raw.get("name") or "")[:120].strip(), context=str(raw.get("context") or "").strip()[:MAX_CHANNEL_CHARS])


def build_messages(
    persona: Persona,
    trigger: ContextEvent,
    context: StreamContext,
    dedup: DedupRing,
    retry: DupHit | None = None,
    draft: str | None = None,
    channel: ChannelInfo | None = None,
    style_rules: bool = True,
) -> list[dict]:
    rules = RAW_SERVICE_RULES if persona.raw_persona else SERVICE_RULES
    blocks = [persona.system_prompt.strip()]
    if channel is not None and channel.context:
        blocks.append(CHANNEL_RULES.format(context=channel.context))
    blocks.append(
        rules.format(display_name=persona.display_name, max_chars=persona.max_chars, language=persona.language, silence=SILENCE)
    )
    if style_rules:
        blocks.append(STYLE_RULES)
    system = "\n\n".join(blocks)
    parts: list[str] = []
    lines = context.lines(before=trigger)
    if lines:
        parts.append(f"### Contexto del directo (últimos {int(context.seconds // 60) or 1} min)\n" + "\n".join(lines))
    parts.append("### Acaba de pasar\n" + trigger.render())
    others = dedup.recent(6, exclude_agent=persona.id)
    if others:
        parts.append("### Mensajes recientes de otros bots (no repitas su contenido ni su forma)\n" + "\n".join(f"- {s.display_name}: {s.text}" for s in others))
    own = dedup.recent(5, only_agent=persona.id)
    if own:
        parts.append("### Tus últimos mensajes (no te repitas)\n" + "\n".join(f"- {s.text}" for s in own))
    parts.append("Escribe ahora tu mensaje de chat.")
    if retry is not None:
        parts.append(
            f"Tu borrador «{draft}» se parecía demasiado a «{retry.similar_to}» ({retry.by}). "
            f"Escribe algo claramente distinto, o {SILENCE}."
        )
    return [{"role": "system", "content": system}, {"role": "user", "content": "\n\n".join(parts)}]


_QUOTES = "\"'«»“”‘’`"


def clean_output(raw: str, persona: Persona) -> str | None:
    """Normaliza la respuesta a un mensaje de chat de una línea. None = silencio o vacío."""
    text = (raw or "").strip()
    if not text or SILENCE.lower() in text.lower() or re.fullmatch(r"[\[(<]?\s*silencio\s*[\])>]?\.?", text, re.I):
        return None
    text = text.splitlines()[0].strip() if "\n" in text else text
    for prefix in (persona.display_name, persona.short_name, "Bot -", "Bot"):
        if text.lower().startswith(prefix.lower() + ":"):
            text = text[len(prefix) + 1 :].strip()
    if len(text) >= 2 and text[0] in _QUOTES and text[-1] in _QUOTES:
        text = text[1:-1].strip()
    text = re.sub(r"\s+", " ", text)
    text = re.sub(r"https?://\S+", "", text).strip()
    if len(text) > persona.max_chars:
        cut = text[: persona.max_chars]
        text = (cut.rsplit(" ", 1)[0] if " " in cut else cut).rstrip(",;:- ") + "…"
    return text or None
