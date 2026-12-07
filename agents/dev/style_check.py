"""Comprobación manual del estilo con el modelo real (Mistral): personalidades del Hub + frases reales de un directo.

Uso (desde agents/):  uv run python dev/style_check.py [--context "texto del canal"] [--n 3]
No toca ningún servicio ni base de datos: lee los perfiles del Hub (GET) y las frases de Listen (GET), y hace unas pocas
llamadas a Mistral con el prompt exacto que usaría el motor, más el filtro de estilo.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import re
import sys
import urllib.request

from swarm_agents.config import load_settings
from swarm_agents.context import ContextEvent, StreamContext
from swarm_agents.dedup import DedupRing
from swarm_agents.llm import MistralClient
from swarm_agents.personas import Persona
from swarm_agents.prompt import ChannelInfo, build_messages, clean_output
from swarm_agents.style import apply_style

HUB = "http://127.0.0.1:8790/api/v1"
LISTEN = "http://127.0.0.1:8791/api/v1"


def get(url: str):
    with urllib.request.urlopen(url, timeout=10) as r:
        return json.loads(r.read())


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--context", default="", help="texto de 'Sobre este canal' a probar")
    ap.add_argument("--n", type=int, default=3, help="disparadores por perfil")
    ap.add_argument("--raw", action="store_true", help="sin filtro de estilo (solo lo que dice el modelo)")
    args = ap.parse_args()

    s = load_settings()
    if not s.mistral_api_key:
        sys.exit("Falta MISTRAL_API_KEY en .env")
    sys.stdout.reconfigure(encoding="utf-8")

    profiles = [p for p in get(f"{HUB}/profiles?limit=500")["items"] if p["persona_config"].strip()]
    streams = [st for st in get(f"{LISTEN}/streams") if st.get("finals", 0) > 20]
    if not streams:
        sys.exit("No hay ningún stream de Listen con transcripción para usar de disparador")
    st = streams[0]
    lines = [t["text"] for t in get(f"{LISTEN}/streams/{st['stream_id']}/transcript?limit=400") if len(t["text"].split()) >= 4]
    rnd = random.Random(11)
    print(f"stream: {st['url']} · {len(lines)} frases reales · modelo {s.model}\n")

    client = MistralClient(s.mistral_base_url, s.mistral_api_key, s.llm_timeout_s)
    info = ChannelInfo.parse({"name": "canal", "context": args.context}) if args.context else None
    style_rng = random.Random(5)
    total = che = caps = typos = silent = 0
    try:
        for p in profiles:
            persona = Persona(id=p["id"], display_name=p["name"], system_prompt=p["persona_config"], raw_persona=True)
            print(f"--- {p['name']}")
            for _ in range(args.n):
                i = rnd.randrange(8, len(lines))
                ctx = StreamContext(120, 3000)
                for j in range(i - 6, i):
                    ctx.add(ContextEvent(st["stream_id"], "transcript", lines[j], "stt", seq=j))
                trig = ContextEvent(st["stream_id"], "transcript", lines[i], "stt", seq=i)
                msgs = build_messages(persona, trig, ctx, DedupRing(50, 0.55, 0.4, 8), channel=info, style_rules=s.style_rules)
                c = await client.complete(s.model, msgs, temperature=persona.temperature, max_tokens=800, top_p=persona.top_p,
                                          presence_penalty=persona.presence_penalty, frequency_penalty=persona.frequency_penalty)
                text = clean_output(c.text, persona)
                total += 1
                if text is None:
                    silent += 1
                    print(f"  escucha: «{lines[i][:90]}»\n  → (silencio)")
                    continue
                raw = text
                if not args.raw:
                    text = apply_style(text, style_rng, lowercase=s.style_lowercase, no_che=s.style_no_che, typo_rate=s.style_typo_rate)
                che += bool(re.search(r"\bche\b", text, re.I))
                caps += text != text.lower()
                typos += raw != text and raw.lower() != text.lower()
                print(f"  escucha: «{lines[i][:90]}»\n  → {text}" + (f"      [modelo: {raw}]" if raw != text and args.raw is False and raw.lower() != text.lower() else ""))
    finally:
        await client.aclose()
    print(f"\nresumen: {total} respuestas · {silent} en silencio · con «che»: {che} · con mayúsculas: {caps} · con errata/cambio: {typos}")


asyncio.run(main())
