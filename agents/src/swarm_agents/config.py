from __future__ import annotations

import os
from dataclasses import dataclass, fields, replace
from pathlib import Path

from dotenv import load_dotenv

AGENTS_DIR = Path(__file__).resolve().parents[2]
REPO_DIR = AGENTS_DIR.parent


@dataclass(frozen=True)
class Settings:
    host: str = "127.0.0.1"
    port: int = 8792
    token: str | None = None
    data_dir: Path = AGENTS_DIR / "data"
    personas_dir: Path = AGENTS_DIR / "personas"
    allowed_origins: tuple[str, ...] = ("http://127.0.0.1:8790", "http://localhost:8790", "http://127.0.0.1:5173", "http://localhost:5173")

    # LLM
    llm: str = "mistral"  # mistral | fake
    model: str = "deepseek-v4-1-flash-1017"  # id real de DeepSeek V4.1 Flash en Mistral (el que usa islandsc)
    mistral_api_key: str | None = None
    mistral_base_url: str = "https://api.mistral.ai/v1"
    llm_timeout_s: float = 45.0
    # Es un modelo de razonamiento: max_tokens incluye los tokens de "thinking". Con un presupuesto ajustado a la
    # longitud del mensaje, el modelo puede agotarlo pensando y devolver texto vacío. La longitud real la controlan
    # el prompt (max_chars) y clean_output.
    llm_min_max_tokens: int = 800
    # top_p / presence_penalty / frequency_penalty / random_seed: verificados con Mistral para este modelo (200 OK).
    llm_sampling_extras: bool = True
    max_concurrent_llm: int = 4
    validate_model: bool = True

    # Control de flujo
    # Tope global entre todos los bots: con 6/min cualquier directo se llena de mensajes de bots. El ritmo real de cada
    # perfil lo marcan sus propios cooldowns (el Hub los fija por canal); esto es solo la red de seguridad.
    global_rpm: int = 3
    max_responders_per_event: int = 2
    # Espera tras entrar un agente antes de poder responder, al azar entre 0 y este valor (y nunca más que su cooldown
    # mínimo). Escalona la entrada de varios agentes a la vez sin dejar a ninguno callado minutos: el ritmo entre mensajes
    # lo marca el cooldown, no esta espera.
    start_delay_max_s: float = 25.0
    pile_on_window_s: float = 8.0
    pile_on_factor: float = 0.5
    min_trigger_words: int = 3
    trigger_sources: tuple[str, ...] = ("chat", "external")
    bots_trigger_bots: bool = False

    # Estilo de chat: se pide en el prompt y además se aplica a la salida (el modelo cumple las negaciones a medias)
    style_rules: bool = True  # añade las reglas de estilo al prompt de todos los agentes
    style_lowercase: bool = True  # todo en minúsculas, sin mayúsculas de énfasis
    style_no_che: bool = True  # quita la muletilla «che»
    style_typo_rate: float = 0.10  # fracción de mensajes con una errata de tecleo añadida a la salida

    # Anti-duplicación
    dedup_size: int = 50
    dedup_threshold: float = 0.55
    dedup_self_threshold: float = 0.40
    dedup_opener_window: int = 8

    # Contexto
    context_seconds: float = 120.0
    context_max_chars: int = 3000

    # Entrada (Listen) y salida
    listen_url: str | None = "http://127.0.0.1:8791"
    listen_streams: str = "*"
    feedback_to_listen: bool = True
    redis_url: str | None = None
    output_jsonl: Path | None = None
    output_stream_maxlen: int = 10_000

    @property
    def db_path(self) -> Path:
        return self.data_dir / "agents.db"


def load_settings(**overrides) -> Settings:
    """AGENTS_<CAMPO> para cualquier campo (p. ej. AGENTS_GLOBAL_RPM=10). MISTRAL_API_KEY también sin prefijo."""
    load_dotenv(REPO_DIR / ".env", override=False)
    load_dotenv(AGENTS_DIR / ".env", override=False)
    values: dict = {}
    for f in fields(Settings):
        raw = os.environ.get(f"AGENTS_{f.name.upper()}")
        if f.name == "mistral_api_key":
            raw = raw or os.environ.get("MISTRAL_API_KEY")
        if raw is None or raw == "":
            continue
        t = f.type
        if t in ("Path", "Path | None"):
            values[f.name] = Path(raw).resolve()
        elif t == "tuple[str, ...]":
            values[f.name] = tuple(x.strip() for x in raw.split(",") if x.strip())
        elif t == "bool":
            values[f.name] = raw.lower() in ("1", "true", "yes", "si", "sí")
        elif t == "int":
            values[f.name] = int(raw)
        elif t == "float":
            values[f.name] = float(raw)
        else:
            values[f.name] = raw
    return replace(Settings(**values), **overrides)
