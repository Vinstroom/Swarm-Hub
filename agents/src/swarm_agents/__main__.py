"""uv run swarm-agents            → servicio en http://127.0.0.1:8792 (visor en /)
uv run swarm-agents models     → lista los modelos de la cuenta de Mistral (para fijar AGENTS_MODEL)"""

from __future__ import annotations

import asyncio
import logging
import sys


def main() -> None:
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8")
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)

    from .config import load_settings

    settings = load_settings()

    if len(sys.argv) > 1 and sys.argv[1] == "models":
        from .api import build_llm

        async def show():
            llm = build_llm(settings)
            ids = await llm.list_models()
            await llm.aclose()
            flt = sys.argv[2].lower() if len(sys.argv) > 2 else ""
            for i in ids:
                if flt in i.lower():
                    print(("* " if i == settings.model else "  ") + i)

        asyncio.run(show())
        return

    if settings.host not in ("127.0.0.1", "localhost", "::1") and not settings.token:
        sys.exit(f"AGENTS_HOST={settings.host} expone el servicio fuera de esta máquina: define AGENTS_TOKEN.")

    import uvicorn

    from .api import create_app

    print(f"Swarm Agents en http://{settings.host}:{settings.port}  ·  LLM {settings.llm} ({settings.model})", flush=True)
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="warning")


if __name__ == "__main__":
    main()
