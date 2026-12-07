"""Entrada desde Swarm Listen: WebSocket con reconexión y `since`, precarga de contexto y retroalimentación."""

from __future__ import annotations

import asyncio
import json
import logging
import random
from datetime import datetime, timezone
from typing import Awaitable, Callable

import httpx
import websockets

from .context import ContextEvent

log = logging.getLogger("swarm_agents")


def parse_iso(s: str | None) -> datetime:
    if not s:
        return datetime.now(timezone.utc)
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def event_from_listen(msg: dict) -> ContextEvent | None:
    t, d = msg.get("type"), msg.get("data") or {}
    if t == "transcript.final":
        return ContextEvent(msg["stream_id"], "transcript", d["text"], "stt", None, msg.get("seq"), parse_iso((d.get("wall") or {}).get("end")))
    if t == "event":
        return ContextEvent(msg["stream_id"], "event", d["text"], d.get("source") or "external", d.get("author"), msg.get("seq"), parse_iso(d.get("wall")), meta=d.get("meta") or {})
    return None


class ListenConsumer:
    def __init__(
        self,
        base_url: str,
        streams: str,
        on_event: Callable[[ContextEvent], Awaitable[None]],
        on_warm: Callable[[ContextEvent], None] | None = None,
        token: str | None = None,
    ) -> None:
        self.base = base_url.rstrip("/")
        self.streams = streams
        self.on_event = on_event
        self.on_warm = on_warm
        self.token = token
        self.since: dict[str, int] = {}
        self.connected = False
        self.last_error: str | None = None
        self._http = httpx.AsyncClient(base_url=self.base, timeout=10, headers={"authorization": f"Bearer {token}"} if token else {})

    def _ws_url(self) -> str:
        url = self.base.replace("http", "ws", 1) + f"/ws?streams={self.streams}&types=transcript.final,event"
        if self.since:
            url += "&since=" + ",".join(f"{k}:{v}" for k, v in self.since.items())
        if self.token:
            url += f"&token={self.token}"
        return url

    async def warm_context(self) -> None:
        """Precarga lo dicho en los últimos minutos para que los agentes no empiecen "a ciegas"."""
        try:
            streams = (await self._http.get("/api/v1/streams")).json()
            for s in streams:
                if self.streams != "*" and s["stream_id"] not in self.streams.split(","):
                    continue
                ctx = (await self._http.get(f"/api/v1/streams/{s['stream_id']}/context", params={"minutes": 3})).json()
                for e in ctx.get("entries", []):
                    kind = e["kind"]
                    ev = ContextEvent(s["stream_id"], kind, e["text"], e.get("source", "stt"), e.get("author"), e.get("seq"), parse_iso(e.get("wall")), received_at=0.0)
                    assert self.on_warm is not None
                    self.on_warm(ev)
                self.since.setdefault(s["stream_id"], ctx.get("seq", 0))
        except Exception as exc:  # noqa: BLE001
            log.warning("no se pudo precargar el contexto de Listen: %s", exc)

    async def run(self) -> None:
        backoff = 1.0
        warmed = False
        while True:
            try:
                if not warmed and self.on_warm:
                    await self.warm_context()
                    warmed = True
                async with websockets.connect(self._ws_url(), max_size=None, open_timeout=10) as ws:
                    self.connected, self.last_error, backoff = True, None, 1.0
                    log.info("conectado a Listen %s", self.base)
                    async for raw in ws:
                        msg = json.loads(raw)
                        if "seq" in msg and msg.get("stream_id"):
                            self.since[msg["stream_id"]] = max(self.since.get(msg["stream_id"], 0), msg["seq"])
                        ev = event_from_listen(msg)
                        if ev is not None:
                            await self.on_event(ev)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                self.last_error = f"{type(exc).__name__}: {exc}"[:200]
            self.connected = False
            await asyncio.sleep(backoff * random.uniform(0.8, 1.2))
            backoff = min(backoff * 2, 30.0)

    async def feedback(self, payload: dict) -> None:
        """El mensaje del bot "aparece" en el chat: los demás agentes lo verán en el contexto (source=bot)."""
        await self._http.post(
            f"/api/v1/streams/{payload['stream_id']}/events",
            json={"source": "bot", "author": payload["display_name"], "text": payload["text"], "id": f"evt_{payload['id']}", "meta": {"agent_id": payload["agent_id"], "output_id": payload["id"]}},
        )

    async def aclose(self) -> None:
        await self._http.aclose()
