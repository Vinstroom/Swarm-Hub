"""Integración: Swarm Agents real + Listen simulado (WS/REST) + LLM simulado."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx
import pytest
import uvicorn
import yaml
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect

from swarm_agents.api import create_app
from swarm_agents.config import Settings
from swarm_agents.llm import FakeLlm


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


class FakeListen:
    """Lo mínimo de Swarm Listen: /ws con seq, contexto, streams y POST de eventos (que reenvía por WS)."""

    def __init__(self) -> None:
        self.app = FastAPI()
        self.ws_queries: list[dict] = []
        self.posted: list[dict] = []
        self.clients: list[tuple[WebSocket, asyncio.AbstractEventLoop]] = []
        self.seq = 5
        self.loop: asyncio.AbstractEventLoop | None = None

        @self.app.get("/api/v1/streams")
        async def streams():
            return [{"stream_id": "st_x"}]

        @self.app.get("/api/v1/streams/st_x/context")
        async def context(minutes: float = 3):
            return {"seq": 5, "entries": [{"kind": "transcript", "source": "stt", "seq": 5, "wall": now_iso(), "text": "contexto previo: hoy hablamos del lanzamiento"}]}

        @self.app.post("/api/v1/streams/{sid}/events", status_code=201)
        async def events(sid: str, body: dict):
            self.posted.append(body)
            await self.broadcast("event", {"id": body.get("id"), "source": body["source"], "author": body.get("author"), "text": body["text"], "wall": now_iso()})
            return {"events": [body]}

        @self.app.websocket("/ws")
        async def ws(websocket: WebSocket):
            self.ws_queries.append(dict(websocket.query_params))
            await websocket.accept()
            self.loop = asyncio.get_running_loop()
            self.clients.append((websocket, self.loop))
            try:
                while True:
                    await websocket.receive_text()
            except WebSocketDisconnect:
                pass

    async def broadcast(self, type_: str, data: dict) -> None:
        self.seq += 1
        msg = json.dumps({"v": 1, "type": type_, "stream_id": "st_x", "seq": self.seq, "session": 1, "data": data})
        for ws, _ in list(self.clients):
            try:
                await ws.send_text(msg)
            except Exception:  # noqa: BLE001
                self.clients.remove((ws, _))

    def say(self, text: str) -> None:
        assert self.loop
        fut = asyncio.run_coroutine_threadsafe(self.broadcast("transcript.final", {"id": f"seg_{self.seq}", "text": text, "wall": {"start": now_iso(), "end": now_iso()}}), self.loop)
        fut.result(5)

    def drop_clients(self) -> None:
        assert self.loop

        async def close_all():
            for ws, _ in list(self.clients):
                await ws.close()
            self.clients.clear()

        asyncio.run_coroutine_threadsafe(close_all(), self.loop).result(5)


class Server:
    def __init__(self, app, port: int) -> None:
        self.server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
        self.thread = threading.Thread(target=self.server.run, daemon=True)

    def start(self) -> "Server":
        self.thread.start()
        deadline = time.time() + 15
        while not self.server.started and time.time() < deadline:
            time.sleep(0.05)
        return self

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(10)


def wait_until(fn, timeout=10.0, what=""):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(0.05)
    raise AssertionError(f"timeout: {what}")


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    tmp = tmp_path_factory.mktemp("agents")
    pdir = tmp / "personas"
    pdir.mkdir()
    for name, extra in (("Lucía", {}), ("Chema", {}), ("Bot - Marta", {"participation_rate": 0, "mention_rate": 100})):
        data = {
            "display_name": name,
            "system_prompt": f"Eres {name}, persona de prueba con un estilo propio, frases cortas y tono cordial.",
            "participation_rate": 100, "cooldown_min_s": 1, "cooldown_max_s": 2,
            "reaction_median_s": 0.3, "reaction_min_s": 0.1, "reaction_max_s": 0.5, "typing_cps": 200, **extra,
        }
        (pdir / f"{name[-5:].lower()}.yaml").write_text(yaml.safe_dump(data, allow_unicode=True), encoding="utf-8")

    listen = FakeListen()
    lport, aport = free_port(), free_port()
    ls = Server(listen.app, lport).start()
    settings = Settings(
        port=aport, data_dir=tmp / "data", personas_dir=pdir, llm="fake",
        listen_url=f"http://127.0.0.1:{lport}", global_rpm=100, max_responders_per_event=2, pile_on_window_s=0,
        output_jsonl=tmp / "data" / "out.jsonl", style_lowercase=False, style_no_che=False, style_typo_rate=0.0,
    )
    llm = FakeLlm(seed=1, silence_rate=0.0, latency_ms=(20, 60))
    agents = Server(create_app(settings, llm=llm), aport).start()
    api = httpx.Client(base_url=f"http://127.0.0.1:{aport}", timeout=10)
    wait_until(lambda: api.get("/api/v1/health").json()["listen_connected"], 15, "agents conectado a Listen")
    yield {"api": api, "listen": listen, "aport": aport, "tmp": tmp, "llm": llm}
    agents.stop()
    ls.stop()


class WsCollector:
    def __init__(self, url: str) -> None:
        self.ws = connect(url, max_size=None, legacy=True)
        self.messages: list[dict] = []
        self._stop = False
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self):
        while not self._stop:
            try:
                self.messages.append(json.loads(self.ws.recv(timeout=0.3)))
            except TimeoutError:
                continue
            except Exception:  # noqa: BLE001
                return

    def of(self, t):
        return [m for m in self.messages if m.get("type") == t]

    def close(self):
        self._stop = True
        self.ws.close()


def test_agentes_cargados_siempre_como_bots(env):
    agents = env["api"].get("/api/v1/agents").json()
    assert [a["display_name"] for a in agents] == ["Bot - Chema", "Bot - Lucía", "Bot - Marta"]
    assert all(len(a["system_prompt"]) > 40 for a in agents)
    assert len({a["system_prompt"] for a in agents}) == 3, "cada uno con su propio system_prompt"


def test_contexto_precargado_y_salidas_por_ws(env):
    api, listen = env["api"], env["listen"]
    for a in ("lucia", "chema", "marta"):
        api.post(f"/api/v1/agents/{a}/reset-cooldown")
    ws = WsCollector(f"ws://127.0.0.1:{env['aport']}/ws?types=agent.output,agent.decision")
    time.sleep(0.3)
    listen.say("el lanzamiento se mueve al jueves por la tarde")
    outs = wait_until(lambda: ws.of("agent.output") if len(ws.of("agent.output")) >= 2 else None, 10, "2 salidas")
    ws.close()

    assert len(outs) == 2, "máx 2 por evento; Marta (participación 0) no habla si no la nombran"
    o = outs[0]
    assert {"agent_id", "text", "delay_ms"} <= set(o) and o["display_name"].startswith("Bot - ")
    assert o["trigger"]["seq"] == listen.seq or o["trigger"]["text"].startswith("el lanzamiento")
    # el prompt incluía el contexto precargado de Listen
    user_prompt = env["llm"].calls[-1][-1]["content"]
    assert "contexto previo: hoy hablamos del lanzamiento" in user_prompt
    # la cola JSONL también recibe la salida
    lines = (env["tmp"] / "data" / "out.jsonl").read_text(encoding="utf-8").strip().splitlines()
    assert len(lines) >= 2 and json.loads(lines[-1])["type"] == "agent.output"


def test_retroalimentacion_a_listen_sin_bucles(env):
    api, listen = env["api"], env["listen"]
    posted = wait_until(lambda: listen.posted if len(listen.posted) >= 2 else None, 10, "eventos de bot en Listen")
    assert all(p["source"] == "bot" and p["author"].startswith("Bot - ") for p in posted)
    time.sleep(0.5)
    decisions = api.get("/api/v1/decisions", params={"limit": 1000}).json()
    bot_texts = {p["text"] for p in posted}
    assert not any(d["trigger"] in bot_texts for d in decisions), "un mensaje de bot nunca dispara decisiones"


def test_mencion_llama_al_agente(env):
    api, listen = env["api"], env["listen"]
    api.post("/api/v1/agents/marta/reset-cooldown")
    n = len(api.get("/api/v1/outputs", params={"agent_id": "marta"}).json())
    listen.say("Marta, ¿tú qué opinas de la fecha nueva?")
    wait_until(lambda: len(api.get("/api/v1/outputs", params={"agent_id": "marta"}).json()) > n, 10, "Marta responde")


def test_reconexion_con_since(env):
    listen = env["listen"]
    before = len(listen.ws_queries)
    listen.drop_clients()
    wait_until(lambda: len(listen.ws_queries) > before, 15, "reconexión")
    q = listen.ws_queries[-1]
    assert q["types"] == "transcript.final,event"
    assert q.get("since", "").startswith("st_x:") and int(q["since"].split(":")[1]) >= 6


def test_crud_de_agentes_impone_prefijo(env):
    api = env["api"]
    r = api.post("/api/v1/agents", json={"display_name": "Pepe", "system_prompt": "Eres Pepe, un bot de prueba muy aficionado a los datos y a las preguntas."})
    assert r.status_code == 201 and r.json()["display_name"] == "Bot - Pepe" and r.json()["id"] == "pepe"
    assert api.post("/api/v1/agents", json={"display_name": "Bot - Pepe", "system_prompt": "x" * 50}).status_code == 409
    r = api.patch("/api/v1/agents/pepe", json={"participation_rate": 33, "display_name": "José"})
    assert r.json()["participation_rate"] == 33 and r.json()["display_name"] == "Bot - José"
    assert api.patch("/api/v1/agents/pepe", json={"cooldown_min_s": 500, "cooldown_max_s": 10}).status_code == 422
    assert api.delete("/api/v1/agents/pepe").status_code == 204
    assert api.get("/api/v1/agents/pepe").status_code == 404


def test_evento_manual_y_estado(env):
    api = env["api"]
    for a in ("lucia", "chema"):
        api.post(f"/api/v1/agents/{a}/reset-cooldown")
    r = api.post("/api/v1/events", json={"text": "¿alguien sabe si habrá grabación del directo?"}).json()
    assert r["triggered"] and any(d["reason"] == "respond" for d in r["decisions"])
    s = api.get("/api/v1/state").json()
    assert s["llm"]["provider"] == "fake" and s["listen"]["connected"] in (True, False)
    assert {a["agent_id"] for a in s["agents"]} >= {"lucia", "chema", "marta"}
    assert api.get("/").status_code == 200 and "Swarm Agents" in api.get("/").text


def test_seguridad_local(env):
    api = env["api"]
    assert api.get("/api/v1/agents", headers={"origin": "https://evil.example"}).status_code == 403
    with pytest.raises(InvalidStatus):
        connect(f"ws://127.0.0.1:{env['aport']}/ws", additional_headers={"Origin": "https://evil.example"})


def test_visor_recibe_el_contexto_que_ven_los_agentes(env):
    api, listen = env["api"], env["listen"]
    ws = WsCollector(f"ws://127.0.0.1:{env['aport']}/ws?types=context.event")
    time.sleep(0.3)
    listen.say("frase nueva del directo para el visor")
    ctx = wait_until(lambda: ws.of("context.event"), 10, "evento de contexto en el WS")
    ws.close()
    assert ctx[0]["kind"] == "transcript" and ctx[0]["text"] == "frase nueva del directo para el visor"
    lines = api.get("/api/v1/context", params={"stream_id": "st_x"}).json()["st_x"]
    assert any("frase nueva del directo para el visor" in line for line in lines)


def test_sync_raw_persona_sin_prefijo_forzado(env):
    api = env["api"]
    r = api.put(
        "/api/v1/agents/sync",
        json={
            "replace": True,
            "personas": [
                {
                    "id": "oyente-rock",
                    "display_name": "Oyente Rock",
                    "system_prompt": "Eres fan del rock nacional.",
                    "raw_persona": True,
                    "streams": ["st_radio"],
                }
            ],
        },
    )
    assert r.status_code == 200
    items = r.json()
    assert len(items) == 1
    assert items[0]["display_name"] == "Oyente Rock"
    assert items[0]["raw_persona"] is True
    listed = api.get("/api/v1/agents").json()
    assert [a["id"] for a in listed] == ["oyente-rock"]


def test_sync_guarda_el_contexto_de_los_canales(env):
    api = env["api"]
    persona = {"id": "p1", "display_name": "Tomi", "system_prompt": "Sos Tomi, un pibe de Buenos Aires que mira streams de fútbol.", "raw_persona": True}
    r = api.put("/api/v1/agents/sync", json={"personas": [persona], "channels": {"st_x": {"name": "Pepe", "context": "Lo lleva Pepe."}}})
    assert r.status_code == 200
    assert api.get("/api/v1/state").json()["channels"] == {"st_x": {"name": "Pepe", "context_chars": 14}}
    # sin la clave "channels" no se toca; con un objeto vacío se limpia
    api.put("/api/v1/agents/sync", json={"personas": [persona]})
    assert "st_x" in api.get("/api/v1/state").json()["channels"]
    api.put("/api/v1/agents/sync", json={"personas": [persona], "channels": {}})
    assert api.get("/api/v1/state").json()["channels"] == {}
