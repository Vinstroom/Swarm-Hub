"""Personas: cada agente tiene su propio system_prompt (personalidad, tono, longitud, vocabulario) y sus parámetros.

Regla del servicio: el nombre visible siempre empieza por "Bot - ". Si se crea "Lucía" se guarda "Bot - Lucía".
"""

from __future__ import annotations

import re
import unicodedata
from pathlib import Path

import yaml
from pydantic import BaseModel, Field, model_validator

BOT_PREFIX = "Bot - "


def slugify(text: str) -> str:
    t = unicodedata.normalize("NFKD", text.lower())
    t = "".join(c for c in t if not unicodedata.combining(c))
    return re.sub(r"[^a-z0-9]+", "-", t).strip("-")[:40] or "agente"


class Persona(BaseModel):
    id: str = Field(default="", max_length=40)
    display_name: str = Field(min_length=1, max_length=60)
    system_prompt: str = Field(min_length=1, max_length=8000)
    raw_persona: bool = False
    enabled: bool = True
    streams: list[str] = Field(default_factory=lambda: ["*"])
    aliases: list[str] = Field(default_factory=list)
    language: str = "español"

    participation_rate: float = Field(default=15, ge=0, le=100, description="% de probabilidad de responder a un disparador")
    mention_rate: float = Field(default=90, ge=0, le=100, description="% si el disparador le nombra")
    cooldown_min_s: float = Field(default=45, ge=0)
    cooldown_max_s: float = Field(default=180, ge=0)

    max_chars: int = Field(default=160, ge=10, le=500)
    temperature: float = Field(default=0.9, ge=0, le=1.5)
    top_p: float = Field(default=0.95, gt=0, le=1)
    presence_penalty: float = Field(default=0.4, ge=-2, le=2)
    frequency_penalty: float = Field(default=0.3, ge=-2, le=2)

    reaction_median_s: float = Field(default=4.0, gt=0)
    reaction_min_s: float = Field(default=1.5, ge=0)
    reaction_max_s: float = Field(default=15.0, gt=0)
    typing_cps: float = Field(default=6.0, gt=0, description="caracteres por segundo al teclear")

    @model_validator(mode="after")
    def _check(self) -> "Persona":
        v = self.display_name.strip()
        if not self.raw_persona:
            if v.lower().startswith("bot -"):
                v = v[5:].strip()
            elif v.lower().startswith("bot "):
                v = v[4:].strip()
            if not v:
                raise ValueError("el nombre no puede estar vacío")
            self.display_name = BOT_PREFIX + v
            if len(self.system_prompt.strip()) < 40:
                raise ValueError("system_prompt debe tener al menos 40 caracteres")
        else:
            if not v:
                raise ValueError("el nombre no puede estar vacío")
            self.display_name = v
        if self.cooldown_max_s < self.cooldown_min_s:
            raise ValueError("cooldown_max_s debe ser ≥ cooldown_min_s")
        if self.reaction_max_s < self.reaction_min_s:
            raise ValueError("reaction_max_s debe ser ≥ reaction_min_s")
        if not self.id:
            self.id = slugify(self.short_name if not self.raw_persona else self.display_name)
        return self

    @property
    def short_name(self) -> str:
        return self.display_name[len(BOT_PREFIX):] if self.display_name.startswith(BOT_PREFIX) else self.display_name

    def listens_to(self, stream_id: str) -> bool:
        return "*" in self.streams or stream_id in self.streams

    @property
    def max_tokens(self) -> int:
        return max(32, int(self.max_chars / 2.5) + 24)


class PersonaPatch(BaseModel):
    display_name: str | None = None
    system_prompt: str | None = None
    raw_persona: bool | None = None
    enabled: bool | None = None
    streams: list[str] | None = None
    aliases: list[str] | None = None
    language: str | None = None
    participation_rate: float | None = None
    mention_rate: float | None = None
    cooldown_min_s: float | None = None
    cooldown_max_s: float | None = None
    max_chars: int | None = None
    temperature: float | None = None
    top_p: float | None = None
    presence_penalty: float | None = None
    frequency_penalty: float | None = None
    reaction_median_s: float | None = None
    reaction_min_s: float | None = None
    reaction_max_s: float | None = None
    typing_cps: float | None = None


def load_persona_files(directory: Path) -> list[Persona]:
    out = []
    for path in sorted(directory.glob("*.yaml")):
        data = yaml.safe_load(path.read_text(encoding="utf-8"))
        out.append(Persona(**data))
    return out
