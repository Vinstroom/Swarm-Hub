"""API REST + WebSocket del servicio."""

from __future__ import annotations

import asyncio
import json
import logging
from contextlib import asynccontextmanager
from typing import Any, Literal
from urllib.parse import parse_qs

from fastapi import FastAPI, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, PlainTextResponse
from pydantic import BaseModel, Field

from .bus import ALL_TYPES, Subscriber
from .config import Settings
from .supervisor import ListenError, StreamManager

log = logging.getLogger("swarm_listen")
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


class LocalOnly:
    """ASGI: Host loopback (anti DNS-rebinding), Origin permitido y token opcional, también en WebSocket."""

    def __init__(self, app, settings: Settings) -> None:
        self.app, self.s = app, settings

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = {k.decode().lower(): v.decode() for k, v in scope["headers"]}
        host = headers.get("host", "")
        hostname = host.rsplit(":", 1)[0].strip("[]") if not host.startswith("[") else host[1 : host.find("]")]
        problem = None
        if not self.s.token and hostname not in LOOPBACK:
            problem = (403, "forbidden_host", "Host no permitido (define LISTEN_TOKEN para acceso no-loopback)")
        origin = headers.get("origin")
        if not problem and origin and origin != f"http://{host}" and origin not in self.s.allowed_origins:
            problem = (403, "forbidden_origin", f"Origen no permitido: {origin}")
        if not problem and self.s.token:
            qs = parse_qs(scope.get("query_string", b"").decode())
            auth = headers.get("authorization", "")
            if auth != f"Bearer {self.s.token}" and qs.get("token", [None])[0] != self.s.token:
                problem = (401, "unauthorized", "Token requerido")
        if problem:
            status, code, message = problem
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 4000 + status})
                return
            resp = JSONResponse({"error": code, "message": message}, status_code=status)
            return await resp(scope, receive, send)
        return await self.app(scope, receive, send)


class StreamIn(BaseModel):
    url: str = Field(min_length=3, max_length=2000)
    label: str | None = Field(default=None, max_length=120)
    language: str | None = Field(default=None, max_length=8, description="'es', 'en'… o 'auto'")
    window_s: int | None = Field(default=None, ge=10, le=24 * 3600)
    keep: Literal["pinned", "lease"] = "pinned"
    lease_ttl_s: float | None = Field(default=None, ge=5, le=24 * 3600)


class LeaseIn(BaseModel):
    ttl_s: float = Field(default=60, ge=5, le=24 * 3600)
    lease_id: str | None = None


class EventIn(BaseModel):
    text: str = Field(min_length=1, max_length=4000)
    source: str = Field(default="external", max_length=40)
    author: str | None = Field(default=None, max_length=120)
    ts: str | None = Field(default=None, description="ISO-8601; por defecto, la hora de recepción")
    id: str | None = Field(default=None, max_length=80)
    meta: dict[str, Any] | None = None


def create_app(settings: Settings, manager: StreamManager | None = None) -> FastAPI:
    mgr = manager or StreamManager(settings)

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        await mgr.start()
        yield
        await mgr.stop()

    app = FastAPI(title="Swarm Listen", version="0.1.0", lifespan=lifespan)
    app.state.manager = mgr
    app.add_middleware(LocalOnly, settings=settings)

    @app.exception_handler(ListenError)
    async def _listen_error(_: Request, exc: ListenError):
        return JSONResponse({"error": exc.code, "message": exc.message}, status_code=exc.status)

    def gateway(request: Request, sid: str) -> dict:
        host = request.headers.get("host", f"{settings.host}:{settings.port}")
        return {
            "ws_url": f"ws://{host}/ws?streams={sid}",
            "context_url": f"http://{host}/api/v1/streams/{sid}/context",
        }

    # ------------------------------------------------------------------ streams
    @app.post("/api/v1/streams", status_code=201)
    async def create_stream(body: StreamIn, request: Request):
        h, created = mgr.create(body.url, body.label, body.language, body.window_s, body.keep, body.lease_ttl_s)
        return JSONResponse({**h.to_json(mgr.bus), "created": created, **gateway(request, h.id)}, status_code=201 if created else 200)

    @app.get("/api/v1/streams")
    async def list_streams():
        return [h.to_json(mgr.bus) for h in mgr.streams.values()]

    @app.get("/api/v1/streams/{sid}")
    async def get_stream(sid: str, request: Request):
        return {**mgr.get(sid).to_json(mgr.bus), **gateway(request, sid)}

    @app.delete("/api/v1/streams/{sid}", status_code=204)
    async def delete_stream(sid: str, purge: bool = False):
        mgr.delete(sid, purge=purge)

    @app.post("/api/v1/streams/{sid}/lease")
    async def lease(sid: str, body: LeaseIn):
        return mgr.lease(sid, body.ttl_s, body.lease_id)

    @app.post("/api/v1/streams/{sid}/events", status_code=201)
    async def inject(sid: str, body: EventIn | list[EventIn]):
        events = body if isinstance(body, list) else [body]
        return {"events": mgr.inject(sid, [e.model_dump(exclude_none=True) for e in events])}

    @app.get("/api/v1/streams/{sid}/context")
    async def context(
        sid: str,
        minutes: float | None = Query(default=None, gt=0, le=24 * 60),
        format: Literal["json", "text"] = "json",
        sources: str | None = None,
    ):
        src = set(sources.split(",")) if sources else None
        snap = mgr.context(sid, minutes * 60 if minutes else None, src, include_entries=format == "json")
        if format == "text":
            return PlainTextResponse(snap["text"])
        return snap

    @app.get("/api/v1/streams/{sid}/transcript")
    async def transcript(sid: str, since: str | None = None, until: str | None = None, limit: int = Query(default=1000, le=10000)):
        mgr.get(sid)
        return mgr.store.transcripts(sid, since, until, limit)

    @app.get("/api/v1/health")
    async def health():
        return mgr.health()

    @app.get("/metrics")
    async def metrics():
        lines = []
        for h in mgr.streams.values():
            lbl = f'stream="{h.id}"'
            lines += [
                f"listen_stream_live{{{lbl}}} {int(h.state == 'live')}",
                f"listen_stream_lag_seconds{{{lbl}}} {h.metrics.get('lag_s', 0)}",
                f"listen_stream_inference_ms{{{lbl}}} {h.metrics.get('infer_ms', 0)}",
                f"listen_stream_finals_total{{{lbl}}} {h.finals}",
                f"listen_stream_reconnects_total{{{lbl}}} {h.reconnects}",
                f"listen_stream_subscribers{{{lbl}}} {mgr.bus.subscriber_count(h.id)}",
            ]
        lines.append(f"listen_inference_restarts_total {mgr.inference.restarts}")
        return PlainTextResponse("\n".join(lines) + "\n")

    # ------------------------------------------------------------------ WebSocket
    @app.websocket("/ws")
    async def ws(websocket: WebSocket):
        q = websocket.query_params
        streams_param = q.get("streams", "*")
        streams = None if streams_param in ("*", "") else set(streams_param.split(","))
        types = set(q.get("types").split(",")) & ALL_TYPES if q.get("types") else set(ALL_TYPES)
        sub = Subscriber(streams=streams, types=types, words=q.get("words") == "1", snapshot=q.get("snapshot") == "1")
        if sub.snapshot:
            sub.types.add("context.snapshot")
        since = _parse_since(q.get("since"), streams)

        await websocket.accept()
        mgr.bus.subscribe(sub)  # primero suscribir (cola en vivo), luego replay: sin huecos
        sent_up_to: dict[str, int] = {}
        try:
            for sid, from_seq in since.items():
                oldest = mgr.bus.oldest_seq(sid)
                if oldest is not None and from_seq + 1 < oldest:
                    await websocket.send_text(json.dumps({"v": 1, "type": "replay.truncated", "stream_id": sid, "requested_since": from_seq, "oldest_available": oldest}))
                msgs, top = mgr.bus.replay(sid, from_seq, sub)
                for m in msgs:
                    await websocket.send_text(m)
                sent_up_to[sid] = top
            if sub.snapshot:
                for sid in (streams or mgr.streams.keys()):
                    if sid in mgr.streams:
                        await websocket.send_text(json.dumps({
                            "v": 1, "type": "context.snapshot", "stream_id": sid, "seq": mgr.bus.last_seq(sid),
                            "emitted_at": None, "session": mgr.streams[sid].session,
                            "data": mgr.streams[sid].ctx.snapshot(include_entries=True),
                        }, ensure_ascii=False))
            await asyncio.gather(_sender(websocket, sub, sent_up_to), _receiver(websocket, sub, mgr))
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            mgr.bus.unsubscribe(sub)

    return app


def _parse_since(raw: str | None, streams: set[str] | None) -> dict[str, int]:
    """`since=120` (un solo stream) o `since=st_a:120,st_b:40`."""
    if not raw:
        return {}
    if ":" not in raw:
        if not streams or len(streams) != 1:
            raise ValueError("since numérico requiere exactamente un stream")
        return {next(iter(streams)): int(raw)}
    out = {}
    for part in raw.split(","):
        sid, _, n = part.rpartition(":")
        out[sid] = int(n)
    return out


async def _sender(websocket: WebSocket, sub: Subscriber, sent_up_to: dict[str, int]) -> None:
    while True:
        try:
            text = await asyncio.wait_for(sub.queue.get(), timeout=15)
        except asyncio.TimeoutError:
            if sub.dropped:
                await websocket.close(code=4008, reason="consumer too slow")
                return
            await websocket.send_text('{"v":1,"type":"ping"}')
            continue
        if sent_up_to:
            # evita duplicar lo que ya salió en el replay
            head = json.loads(text) if '"seq":' in text[:200] else None
            if head and head.get("seq", 0) <= sent_up_to.get(head.get("stream_id"), -1) and head.get("type") != "context.snapshot":
                continue
        await websocket.send_text(text)
        if sub.dropped and sub.queue.empty():
            await websocket.close(code=4008, reason="consumer too slow")
            return


async def _receiver(websocket: WebSocket, sub: Subscriber, mgr: StreamManager) -> None:
    while True:
        raw = await websocket.receive_text()
        try:
            msg = json.loads(raw)
            op = msg.get("op")
            if op == "subscribe":
                new = set(msg.get("streams", []))
                sub.streams = None if "*" in new else (sub.streams or set()) | new
            elif op == "unsubscribe" and sub.streams is not None:
                sub.streams -= set(msg.get("streams", []))
            elif op == "inject":
                events = msg.get("events") or [msg.get("event")]
                res = mgr.inject(msg["stream_id"], events)
                await websocket.send_text(json.dumps({"v": 1, "type": "ack", "op": "inject", "events": [e["id"] for e in res]}))
            elif op == "ping":
                await websocket.send_text('{"v":1,"type":"pong"}')
        except (ValueError, KeyError, ListenError) as exc:
            await websocket.send_text(json.dumps({"v": 1, "type": "error", "message": str(getattr(exc, "message", exc))}, ensure_ascii=False))
