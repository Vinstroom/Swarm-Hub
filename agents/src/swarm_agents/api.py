"""API REST + WebSocket + visor web."""

from __future__ import annotations

import asyncio
import logging
from contextlib import asynccontextmanager
from dataclasses import replace
from pathlib import Path
from typing import Literal
from urllib.parse import parse_qs

from fastapi import FastAPI, HTTPException, Query, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel, Field, ValidationError

from .config import Settings
from .context import ContextEvent
from .engine import Engine
from .listen_client import ListenConsumer
from .llm import FakeLlm, LlmClient, MistralClient
from .personas import Persona, PersonaPatch, load_persona_files
from .sinks import OutputHub, WsSubscriber
from .store import Store

log = logging.getLogger("swarm_agents")
STATIC = Path(__file__).parent / "static"
LOOPBACK = {"127.0.0.1", "localhost", "::1"}
WS_TYPES = {"agent.output", "agent.decision", "agents.state", "context.event"}


class LocalOnly:
    """Host loopback (anti DNS-rebinding), Origin permitido y token opcional, también en WebSocket."""

    def __init__(self, app, settings: Settings) -> None:
        self.app, self.s = app, settings

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = {k.decode().lower(): v.decode() for k, v in scope["headers"]}
        host = headers.get("host", "")
        hostname = host[1 : host.find("]")] if host.startswith("[") else host.rsplit(":", 1)[0]
        problem = None
        if not self.s.token and hostname not in LOOPBACK:
            problem = (403, "forbidden_host")
        origin = headers.get("origin")
        if not problem and origin and origin != f"http://{host}" and origin not in self.s.allowed_origins:
            problem = (403, "forbidden_origin")
        if not problem and self.s.token:
            qs = parse_qs(scope.get("query_string", b"").decode())
            if headers.get("authorization") != f"Bearer {self.s.token}" and qs.get("token", [None])[0] != self.s.token:
                problem = (401, "unauthorized")
        if problem:
            if scope["type"] == "websocket":
                return await send({"type": "websocket.close", "code": 4000 + problem[0]})
            return await JSONResponse({"error": problem[1]}, status_code=problem[0])(scope, receive, send)
        return await self.app(scope, receive, send)


class ManualEvent(BaseModel):
    text: str = Field(min_length=1, max_length=2000)
    stream_id: str = Field(default="manual", max_length=80)
    kind: Literal["event", "transcript"] = "event"
    source: str = Field(default="chat", max_length=40)
    author: str | None = Field(default="tú", max_length=80)


class SettingsPatch(BaseModel):
    global_rpm: int | None = Field(default=None, ge=0, le=600)
    max_responders_per_event: int | None = Field(default=None, ge=0, le=50)
    pile_on_window_s: float | None = Field(default=None, ge=0, le=120)


def build_llm(settings: Settings) -> LlmClient:
    if settings.llm == "fake":
        return FakeLlm()
    if settings.llm == "mistral":
        if not settings.mistral_api_key:
            raise RuntimeError("Falta MISTRAL_API_KEY (o usa AGENTS_LLM=fake para probar el flujo sin API).")
        return MistralClient(settings.mistral_base_url, settings.mistral_api_key, settings.llm_timeout_s)
    raise RuntimeError(f"AGENTS_LLM desconocido: {settings.llm}")


async def validate_model(llm: LlmClient, model: str) -> None:
    ids = await llm.list_models()
    if model not in ids:
        similar = [i for i in ids if "deepseek" in i.lower()] or ids[:15]
        raise RuntimeError(f"El modelo «{model}» no está disponible en esta cuenta de Mistral. Candidatos: {similar}. Ajusta AGENTS_MODEL.")


def create_app(settings: Settings, llm: LlmClient | None = None) -> FastAPI:
    state: dict = {}

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store = Store(settings.db_path)
        if not store.personas():
            for p in load_persona_files(settings.personas_dir):
                store.save_persona(p)
        client = llm or build_llm(settings)
        if settings.llm == "mistral" and settings.validate_model and llm is None:
            await validate_model(client, settings.model)

        redis_client = None
        if settings.redis_url:
            import redis.asyncio as redis

            redis_client = redis.from_url(settings.redis_url, decode_responses=True)
            await redis_client.ping()
        hub = OutputHub(store, redis_client, settings.output_jsonl, settings.output_stream_maxlen)

        consumer: ListenConsumer | None = None
        engine_ref: dict = {}

        async def on_event(ev: ContextEvent) -> None:
            await engine_ref["e"].on_event(ev)

        if settings.listen_url:
            consumer = ListenConsumer(settings.listen_url, settings.listen_streams, on_event, on_warm=lambda ev: engine_ref["e"].add_context(ev))
        engine = Engine(
            settings, client, hub.output, hub.decision,
            feedback=consumer.feedback if (consumer and settings.feedback_to_listen) else None,
            emit_context=hub.context,
        )
        engine_ref["e"] = engine
        engine.set_personas(store.personas())

        tasks = []
        if consumer:
            tasks.append(asyncio.create_task(consumer.run()))

        async def broadcast_state():
            while True:
                hub.state(snapshot())
                await asyncio.sleep(1.0)

        tasks.append(asyncio.create_task(broadcast_state()))
        state.update(store=store, llm=client, hub=hub, engine=engine, consumer=consumer, redis=redis_client)
        log.info("Swarm Agents listo: %d personas, LLM %s (%s)", len(engine.personas), client.name, settings.model)
        try:
            yield
        finally:
            for t in tasks:
                t.cancel()
            await engine.drain()
            if consumer:
                await consumer.aclose()
            await client.aclose()
            if redis_client is not None:
                await redis_client.aclose()
            store.close()

    app = FastAPI(title="Swarm Agents", version="0.1.0", lifespan=lifespan)
    app.add_middleware(LocalOnly, settings=settings)

    def eng() -> Engine:
        return state["engine"]

    def snapshot() -> dict:
        e, c = state["engine"], state.get("consumer")
        return {
            **e.snapshot(),
            "llm": {"provider": state["llm"].name, "model": e.s.model},
            "listen": {"url": e.s.listen_url, "connected": bool(c and c.connected), "last_error": c.last_error if c else None},
            "settings": {"global_rpm": e.s.global_rpm, "max_responders_per_event": e.s.max_responders_per_event, "pile_on_window_s": e.s.pile_on_window_s},
        }

    @app.get("/", include_in_schema=False)
    async def index():
        return FileResponse(STATIC / "index.html")

    @app.get("/api/v1/health")
    async def health():
        c = state.get("consumer")
        return {"ok": True, "personas": len(eng().personas), "llm": state["llm"].name, "listen_connected": bool(c and c.connected)}

    @app.get("/api/v1/state")
    async def get_state():
        return snapshot()

    @app.patch("/api/v1/settings")
    async def patch_settings(body: SettingsPatch):
        changes = body.model_dump(exclude_none=True)
        e = eng()
        e.s = replace(e.s, **changes)
        if "global_rpm" in changes:
            e.limiter.per_minute = changes["global_rpm"]
        return snapshot()["settings"]

    # ---- agentes
    @app.get("/api/v1/agents")
    async def list_agents():
        return [p.model_dump() for p in sorted(eng().personas.values(), key=lambda x: x.display_name)]

    @app.get("/api/v1/agents/{agent_id}")
    async def get_agent(agent_id: str):
        p = eng().personas.get(agent_id)
        if not p:
            raise HTTPException(404, "agente no encontrado")
        return p.model_dump()

    @app.put("/api/v1/agents/sync")
    async def sync_agents(body: dict):
        items = body.get("personas")
        if not isinstance(items, list):
            raise HTTPException(422, "se esperaba una lista en personas")
        try:
            personas = [Persona(**item) for item in items]
        except ValidationError as exc:
            raise HTTPException(422, exc.errors(include_url=False, include_context=False)) from exc
        if body.get("replace", True):
            state["store"].replace_personas(personas)
            eng().set_personas(personas)
        else:
            for p in personas:
                state["store"].save_persona(p)
                eng().upsert_persona(p)
        # Información de los canales ({stream_id: {name, context}}): solo se toca si el Hub la envía.
        channels = body.get("channels")
        if isinstance(channels, dict):
            eng().set_channels(channels)
        return [p.model_dump() for p in personas]

    @app.post("/api/v1/agents", status_code=201)
    async def create_agent(body: dict):
        try:
            p = Persona(**body)
        except ValidationError as exc:
            raise HTTPException(422, exc.errors(include_url=False, include_context=False)) from exc
        if p.id in eng().personas:
            raise HTTPException(409, f"ya existe un agente con id «{p.id}»")
        state["store"].save_persona(p)
        eng().upsert_persona(p)
        return p.model_dump()

    @app.patch("/api/v1/agents/{agent_id}")
    async def patch_agent(agent_id: str, body: PersonaPatch):
        cur = eng().personas.get(agent_id)
        if not cur:
            raise HTTPException(404, "agente no encontrado")
        try:
            p = Persona(**{**cur.model_dump(), **body.model_dump(exclude_none=True), "id": agent_id})
        except ValidationError as exc:
            raise HTTPException(422, exc.errors(include_url=False, include_context=False)) from exc
        state["store"].save_persona(p)
        eng().upsert_persona(p)
        return p.model_dump()

    @app.delete("/api/v1/agents/{agent_id}", status_code=204)
    async def delete_agent(agent_id: str):
        if not state["store"].delete_persona(agent_id):
            raise HTTPException(404, "agente no encontrado")
        eng().remove_persona(agent_id)

    @app.post("/api/v1/agents/{agent_id}/reset-cooldown")
    async def reset_cooldown(agent_id: str):
        eng().reset_cooldown(agent_id)
        return {"ok": True}

    # ---- eventos, salidas, decisiones
    @app.post("/api/v1/events")
    async def manual_event(body: ManualEvent):
        ev = ContextEvent(body.stream_id, body.kind, body.text, "stt" if body.kind == "transcript" else body.source, body.author if body.kind == "event" else None)
        decisions = await eng().on_event(ev)
        return {"triggered": eng().is_trigger(ev), "decisions": [{"reason": d.reason, "p": d.p, "roll": d.roll} for d in decisions]}

    @app.get("/api/v1/context")
    async def context(stream_id: str | None = None):
        """Líneas recientes de contexto por stream (lo que ven los agentes en el prompt)."""
        ctxs = eng().contexts
        return {sid: c.lines() for sid, c in ctxs.items() if not stream_id or sid == stream_id}

    @app.get("/api/v1/outputs")
    async def outputs(limit: int = Query(default=100, le=1000), agent_id: str | None = None):
        return state["store"].outputs(limit, agent_id)

    @app.get("/api/v1/decisions")
    async def decisions(limit: int = Query(default=200, le=1000), agent_id: str | None = None, reason: str | None = None):
        items = [d for d in reversed(eng().decisions) if (not agent_id or d["agent_id"] == agent_id) and (not reason or d["reason"] == reason)]
        return items[:limit]

    @app.websocket("/ws")
    async def ws(websocket: WebSocket):
        types = set((websocket.query_params.get("types") or ",".join(WS_TYPES)).split(",")) & WS_TYPES
        sub = WsSubscriber(types=types)
        await websocket.accept()
        hub: OutputHub = state["hub"]
        hub.subs.add(sub)
        try:
            while True:
                try:
                    text = await asyncio.wait_for(sub.queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    if sub.dropped:
                        await websocket.close(code=4008)
                        return
                    await websocket.send_text('{"v":1,"type":"ping"}')
                    continue
                await websocket.send_text(text)
        except (WebSocketDisconnect, RuntimeError):
            pass
        finally:
            hub.subs.discard(sub)

    return app
