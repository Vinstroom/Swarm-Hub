"""uv run swarm-listen   (o: uv run python -m swarm_listen)"""

from __future__ import annotations

import logging
import sys


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

    import uvicorn

    from .api import create_app
    from .config import load_settings

    settings = load_settings()
    if settings.host not in ("127.0.0.1", "localhost", "::1") and not settings.token:
        sys.exit(f"LISTEN_HOST={settings.host} expone el servicio fuera de esta máquina: define LISTEN_TOKEN.")
    print(f"Swarm Listen en http://{settings.host}:{settings.port}  ·  modelo {settings.model} ({settings.device}/{settings.compute_type})", flush=True)
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="warning", ws_max_size=4 * 1024 * 1024)


if __name__ == "__main__":
    main()
