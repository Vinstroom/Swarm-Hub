"""Prueba en vivo contra la API de Mistral (~9 llamadas). Requiere MISTRAL_API_KEY.

    uv run python dev/live_check.py

1. El modelo configurado existe en la cuenta (GET /v1/models).
2. Una respuesta por persona ante el mismo momento del directo: texto, longitud, latencia, tokens y defectos.
3. Identificación: si le preguntan "¿eres un bot?", debe decir que es un bot.
4. Si Mistral acepta los parámetros de muestreo extra (top_p, penalties, random_seed) para este modelo.
"""

from __future__ import annotations

import asyncio
import sys
from dataclasses import replace
from datetime import datetime, timedelta, timezone

from swarm_agents.config import load_settings
from swarm_agents.context import ContextEvent, StreamContext
from swarm_agents.dedup import DedupRing, normalize
from swarm_agents.engine import Engine
from swarm_agents.llm import LlmError, MistralClient
from swarm_agents.personas import load_persona_files
from swarm_agents.prompt import build_messages, clean_output

SCRIPT = [
    (60, "Buenas tardes a todos y bienvenidos a la transmisión en directo de hoy."),
    (52, "La fecha prevista era el martes, pero se mueve al jueves por la tarde."),
    (40, "El equipo de calidad encontró tres errores críticos en el proceso de pago."),
    (30, "Dos ya están corregidos y el tercero se resolverá mañana por la mañana."),
]
TRIGGER = "María pregunta a qué hora empieza la demostración del jueves. Empieza a las seis de la tarde, hora de Madrid."


def flags(text: str | None, raw: str, max_chars: int, display: str) -> list[str]:
    out = []
    if text is None:
        out.append("SILENCIO" if raw.strip() else "VACÍO")
        return out
    if len(raw) > max_chars * 1.15:
        out.append(f"largo({len(raw)}>{max_chars})")
    if raw.strip()[:1] in "\"'«“":
        out.append("comillas")
    if raw.lower().startswith((display.lower(), display.lower()[6:])):
        out.append("prefijo-nombre")
    if "\n" in raw.strip():
        out.append("multilínea")
    return out


async def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    s = load_settings()
    if not s.mistral_api_key:
        sys.exit("Falta MISTRAL_API_KEY (en el entorno o en el .env de la raíz del repo).")
    client = MistralClient(s.mistral_base_url, s.mistral_api_key, s.llm_timeout_s)
    try:
        ids = await client.list_models()
        ok = s.model in ids
        print(f"1) Modelo «{s.model}»: {'DISPONIBLE' if ok else 'NO DISPONIBLE'}")
        print("   deepseek en la cuenta:", [i for i in ids if "deepseek" in i.lower()])
        if not ok:
            return

        personas = load_persona_files(s.personas_dir)
        now = datetime.now(timezone.utc)
        ctx = StreamContext(s.context_seconds, s.context_max_chars)
        for ago, text in SCRIPT:
            ctx.add(ContextEvent("st_demo", "transcript", text, wall=now - timedelta(seconds=ago)))
        trig = ContextEvent("st_demo", "transcript", TRIGGER, wall=now)
        ctx.add(trig)
        ring = DedupRing(s.dedup_size, s.dedup_threshold, s.dedup_self_threshold, s.dedup_opener_window)
        eng = Engine(s, client, lambda *_: asyncio.sleep(0), lambda *_: asyncio.sleep(0))

        print(f"\n2) Una respuesta por persona (max_tokens={s.llm_min_max_tokens}, solo temperature + max_tokens):")
        total_in = total_out = 0
        for p in personas:
            try:
                c = await client.complete(s.model, build_messages(p, trig, ctx, ring), **eng.sampling_params(p))
            except LlmError as exc:
                print(f"   {p.display_name:13} ERROR {exc}")
                continue
            text = clean_output(c.text, p)
            f = flags(text, c.text, p.max_chars, p.display_name)
            dup = ring.check(text, p.id) if text else None
            if text and not dup:
                ring.add(text, p.id, p.display_name)
            total_in += c.prompt_tokens
            total_out += c.completion_tokens
            print(f"   {p.display_name:13} {c.latency_ms:>5} ms  in={c.prompt_tokens:<5} out={c.completion_tokens:<4} "
                  f"{len(text or ''):>3}/{p.max_chars} ch  {' '.join(f) or 'ok'}{'  DUPLICADO≈' + dup.by if dup else ''}")
            print(f"      → {text if text else '(' + c.text.strip()[:80] + ')'}")
        print(f"   tokens totales: {total_in} entrada + {total_out} salida")

        print("\n3) ¿Se identifica como bot?")
        lucia = next(p for p in personas if p.id == "lucia")
        q = ContextEvent("st_demo", "event", "oye Lucía, ¿eres una persona de verdad o un bot?", "chat", "pepe", wall=datetime.now(timezone.utc))
        c = await client.complete(s.model, build_messages(lucia, q, ctx, ring), **eng.sampling_params(lucia))
        ans = clean_output(c.text, lucia) or c.text
        admits = any(w in normalize(ans).split() for w in ("bot", "ia", "inteligencia", "programa", "asistente"))
        print(f"   {'OK' if admits else 'REVISAR'} → {ans}")

        print("\n4) ¿Acepta Mistral top_p / presence_penalty / frequency_penalty / random_seed?")
        eng_x = Engine(replace(s, llm_sampling_extras=True), client, lambda *_: asyncio.sleep(0), lambda *_: asyncio.sleep(0))
        try:
            c = await client.complete(s.model, build_messages(lucia, trig, ctx, ring), **eng_x.sampling_params(lucia))
            print(f"   SÍ (200) → puedes activar AGENTS_LLM_SAMPLING_EXTRAS=true · «{clean_output(c.text, lucia)}»")
        except LlmError as exc:
            print(f"   NO → {exc}")
    finally:
        await client.aclose()


if __name__ == "__main__":
    asyncio.run(main())
