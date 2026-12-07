"""Cliente de consola: registra un stream (opcional) y muestra parciales, finales, eventos y estado en vivo.

    uv run python dev/listen_client.py --url https://www.twitch.tv/<canal>
    uv run python dev/listen_client.py --stream st_xxxx --snapshot
"""

from __future__ import annotations

import argparse
import asyncio
import json
import sys
import urllib.request

import websockets


def post(base: str, path: str, body: dict) -> dict:
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers={"content-type": "application/json"}, method="POST")
    with urllib.request.urlopen(req) as r:
        return json.loads(r.read())


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8791")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--url", help="URL del stream a registrar")
    g.add_argument("--stream", help="stream_id existente")
    ap.add_argument("--language", default=None)
    ap.add_argument("--snapshot", action="store_true", help="mostrar el contexto completo tras cada final")
    args = ap.parse_args()

    sid = args.stream
    if args.url:
        s = post(args.base, "/api/v1/streams", {"url": args.url, "language": args.language})
        sid = s["stream_id"]
        print(f"stream {sid} ({'nuevo' if s['created'] else 'ya existía'}) · estado {s['state']}")

    ws_url = args.base.replace("http", "ws", 1) + f"/ws?streams={sid}" + ("&snapshot=1" if args.snapshot else "")
    async with websockets.connect(ws_url, max_size=None) as ws:
        partial_shown = False
        async for raw in ws:
            m = json.loads(raw)
            t, d = m["type"], m.get("data", {})
            if t == "transcript.partial":
                sys.stdout.write("\r\033[2K\033[90m… " + d["text"][-110:] + "\033[0m")
                sys.stdout.flush()
                partial_shown = True
                continue
            if partial_shown:
                sys.stdout.write("\r\033[2K")
                partial_shown = False
            if t == "transcript.final":
                lat = d.get("latency_ms") or {}
                print(f"\033[1m{d['wall']['start'][11:19]}\033[0m {d['text']}  \033[90m(#{m['seq']} · {lat.get('pipeline')} ms)\033[0m")
            elif t == "event":
                print(f"\033[36m{d['wall'][11:19]} ({d['source']}) {d.get('author') or ''}: {d['text']}\033[0m")
            elif t == "stream.status":
                extra = f" — {d['reason']}" if d.get("reason") else ""
                print(f"\033[33m[{d['state']}]{extra}\033[0m")
            elif t == "context.snapshot":
                print(f"\033[90m--- contexto ({d['entries_count']} entradas, {d['chars']} chars) ---\n{d['text']}\n---\033[0m")


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
