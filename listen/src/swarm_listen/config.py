from __future__ import annotations

import os
from dataclasses import asdict, dataclass, field
from pathlib import Path

from dotenv import load_dotenv

LISTEN_DIR = Path(__file__).resolve().parents[2]
REPO_DIR = LISTEN_DIR.parent

# Frases que Whisper "inventa" con silencio o música (comparación sobre texto normalizado).
DEFAULT_BLACKLIST = [
    "subtitulos realizados por la comunidad de amaraorg",
    "subtitulos por la comunidad de amaraorg",
    "gracias por ver el video",
    "gracias por ver",
    "suscribete al canal",
    "no olvides suscribirte",
    "thanks for watching",
    "thank you for watching",
]


@dataclass(frozen=True)
class Settings:
    host: str = "127.0.0.1"
    port: int = 8791
    token: str | None = None
    data_dir: Path = LISTEN_DIR / "data"
    allowed_origins: tuple[str, ...] = (
        "http://127.0.0.1:8790",
        "http://localhost:8790",
        "http://127.0.0.1:5173",
        "http://localhost:5173",
    )

    # STT
    engine: str = "faster-whisper"
    model: str = "large-v3-turbo"
    device: str = "cuda"
    compute_type: str = "float16"
    beam_size: int = 1
    default_language: str = "es"

    # Política de streaming
    step_s: float = 1.0
    min_chunk_s: float = 1.0
    max_buffer_s: float = 15.0
    min_silence_ms: int = 500
    preroll_ms: int = 300
    vad_threshold: float = 0.5
    max_words_without_punct: int = 30
    lag_slow_s: float = 5.0
    lag_drop_s: float = 15.0

    # Ingesta / reconexión
    stall_warn_s: float = 10.0
    stall_kill_s: float = 20.0
    connect_timeout_s: float = 30.0
    backoff_max_s: float = 60.0
    offline_poll_s: float = 45.0
    healthy_reset_s: float = 60.0

    # Contexto y bus
    default_window_s: int = 300
    max_context_chars: int = 20_000
    replay_size: int = 2000
    redis_url: str | None = None

    hallucination_blacklist: tuple[str, ...] = field(default_factory=lambda: tuple(DEFAULT_BLACKLIST))

    @property
    def db_path(self) -> Path:
        return self.data_dir / "listen.db"

    def to_worker_dict(self) -> dict:
        d = asdict(self)
        d["data_dir"] = str(self.data_dir)
        return d


def load_settings(**overrides) -> Settings:
    """Cualquier campo escalar se puede fijar con LISTEN_<CAMPO> (p. ej. LISTEN_STEP_S=0.8, LISTEN_MODEL=large-v3).
    Los ajustes también se leen de `.env` en la raíz del repo y en `listen/`."""
    from dataclasses import fields, replace

    load_dotenv(REPO_DIR / ".env", override=False)
    load_dotenv(LISTEN_DIR / ".env", override=False)
    values: dict = {}
    for f in fields(Settings):
        raw = os.environ.get(f"LISTEN_{f.name.upper()}")
        if raw is None or raw == "":
            continue
        if f.name == "data_dir":
            values[f.name] = Path(raw).resolve()
        elif f.name == "allowed_origins":
            values[f.name] = tuple(o.strip() for o in raw.split(",") if o.strip())
        elif f.type in ("int", int):
            values[f.name] = int(raw)
        elif f.type in ("float", float):
            values[f.name] = float(raw)
        elif f.type in ("str", "str | None", str):
            values[f.name] = raw
    return replace(Settings(**values), **overrides)


def settings_from_dict(d: dict) -> Settings:
    d = dict(d)
    d["data_dir"] = Path(d["data_dir"])
    d["allowed_origins"] = tuple(d["allowed_origins"])
    d["hallucination_blacklist"] = tuple(d["hallucination_blacklist"])
    return Settings(**d)
