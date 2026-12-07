"""E2E con GPU: servicio real (subproceso) + HLS en vivo falso con voz en español.

    uv run pytest tests/test_e2e.py -v          (~3 min; requiere CUDA y ffmpeg)
"""

from __future__ import annotations

import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from websockets.exceptions import InvalidStatus
from websockets.sync.client import connect

ROOT = Path(__file__).resolve().parents[1]
AUDIO = ROOT / "data" / "test-audio" / "es_script.wav"
REFERENCE = ROOT / "data" / "test-audio" / "es_script.txt"
sys.path.insert(0, str(ROOT / "dev"))

from fake_hls import FakeHls  # noqa: E402

from swarm_listen.textutil import norm_words, wer  # noqa: E402


def _cuda() -> bool:
    try:
        from swarm_listen.cuda_dlls import register_cuda_dlls

        register_cuda_dlls()
        import ctranslate2

        return ctranslate2.get_cuda_device_count() > 0
    except Exception:  # noqa: BLE001
        return False


pytestmark = pytest.mark.skipif(not _cuda(), reason="requiere GPU CUDA")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Api:
    def __init__(self, base: str) -> None:
        self.base = base

    def __call__(self, method: str, path: str, body=None, headers: dict | None = None):
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"content-type": "application/json", **(headers or {})},
            method=method,
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                raw = r.read()
                return r.status, (json.loads(raw) if raw else None)
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"null")


class Collector:
    """Suscriptor WebSocket en un hilo; guarda todos los mensajes."""

    def __init__(self, url: str) -> None:
        self.messages: list[dict] = []
        self._ws = connect(url, max_size=None, legacy=True)
        self._stop = False
        self._t = threading.Thread(target=self._run, daemon=True)
        self._t.start()

    def _run(self) -> None:
        try:
            while not self._stop:
                try:
                    self.messages.append(json.loads(self._ws.recv(timeout=0.5)))
                except TimeoutError:
                    continue
        except Exception:  # noqa: BLE001 (cierre)
            pass

    def send(self, obj: dict) -> None:
        self._ws.send(json.dumps(obj))

    def of(self, type_: str) -> list[dict]:
        return [m for m in self.messages if m.get("type") == type_]

    def close(self) -> None:
        self._stop = True
        self._ws.close()


def wait_until(fn, timeout: float, what: str):
    deadline = time.time() + timeout
    while time.time() < deadline:
        v = fn()
        if v:
            return v
        time.sleep(0.25)
    raise AssertionError(f"timeout esperando: {what}")


@pytest.fixture(scope="module")
def env(tmp_path_factory):
    if not AUDIO.exists():
        subprocess.run([sys.executable, str(ROOT / "dev" / "make_audio.py")], check=True)
    hls = FakeHls(AUDIO).start()
    port = free_port()
    data = tmp_path_factory.mktemp("listen")
    proc_env = {
        **os.environ,
        "PYTHONUTF8": "1",
        "HF_HUB_DISABLE_SYMLINKS_WARNING": "1",
        "LISTEN_PORT": str(port),
        "LISTEN_DATA_DIR": str(data),
        "LISTEN_STALL_WARN_S": "3",
        "LISTEN_STALL_KILL_S": "6",
        "LISTEN_CONNECT_TIMEOUT_S": "10",
        "LISTEN_BACKOFF_MAX_S": "3",
    }
    proc = subprocess.Popen(
        [sys.executable, "-m", "swarm_listen"], env=proc_env, cwd=ROOT,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    api = Api(f"http://127.0.0.1:{port}")

    def healthy():
        try:
            return api("GET", "/api/v1/health")[1].get("ok")
        except Exception:  # noqa: BLE001
            return False

    try:
        wait_until(healthy, 120, "servicio listo")
        yield {"api": api, "hls": hls, "port": port, "proc": proc}
    finally:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True)
        else:
            proc.send_signal(signal.SIGTERM)
        proc.wait(15)
        hls.stop()


@pytest.fixture(scope="module")
def stream(env):
    api = env["api"]
    a = Collector(f"ws://127.0.0.1:{env['port']}/ws?streams=*&words=1")
    b = Collector(f"ws://127.0.0.1:{env['port']}/ws?streams=*&snapshot=1")
    status, s = api("POST", "/api/v1/streams", {"url": env["hls"].url, "label": "e2e", "language": "es"})
    assert status == 201, s
    yield {"id": s["stream_id"], "a": a, "b": b}
    a.close()
    b.close()


def finals_of(c: Collector, sid: str) -> list[dict]:
    return [m for m in c.of("transcript.final") if m.get("stream_id") == sid]


def test_transcripcion_en_vivo_calidad_y_fanout(env, stream):
    sid, a, b = stream["id"], stream["a"], stream["b"]
    wait_until(lambda: len(finals_of(a, sid)) >= 5, 60, "5 finales")

    # Calidad: cada final contra el tramo más parecido de la referencia (al unirse al directo, la primera
    # frase puede empezar a medias; el audio va en bucle)
    ref = norm_words(REFERENCE.read_text(encoding="utf-8")) * 2
    finals = finals_of(a, sid)

    def best_wer(text: str) -> float:
        h = norm_words(text)
        return min(wer(" ".join(ref[i : i + len(h)]), " ".join(h)) for i in range(len(ref) - len(h) + 1))

    scores = [best_wer(f["data"]["text"]) for f in finals]
    assert sum(scores) / len(scores) < 0.10, list(zip(scores, [f["data"]["text"] for f in finals]))

    # Formato del payload
    f = finals[-1]
    assert f["v"] == 1 and f["type"] == "transcript.final" and f["session"] >= 1
    d = f["data"]
    assert d["lang"] == "es" and d["words"] and {"w", "s", "e", "p"} <= set(d["words"][0])
    assert d["audio"]["end"] > d["audio"]["start"] and d["wall"]["end"] >= d["wall"]["start"]
    assert 0 <= d["latency_ms"]["pipeline"] < 5000

    # Fan-out: B recibe lo mismo (sin `words`) y además snapshots de contexto
    seq_a = [m["seq"] for m in a.messages if m.get("stream_id") == sid and m["type"] != "context.snapshot"]
    seq_b = [m["seq"] for m in b.messages if m.get("stream_id") == sid and m["type"] != "context.snapshot"]
    common = min(len(seq_a), len(seq_b)) - 2
    assert seq_a[:common] == seq_b[:common]
    assert seq_a == sorted(seq_a) and len(set(seq_a)) == len(seq_a)
    assert all("words" not in m["data"] for m in b.of("transcript.final"))
    assert b.of("context.snapshot"), "B pidió snapshot=1"

    # Parciales comparten id con su final
    final_ids = {m["data"]["id"] for m in finals}
    partial_ids = {m["data"]["id"] for m in a.of("transcript.partial") if m.get("stream_id") == sid}
    assert partial_ids and len(partial_ids & final_ids) >= len(final_ids) - 1


def test_inyeccion_de_eventos_y_contexto(env, stream):
    api, sid, a = env["api"], stream["id"], stream["a"]
    status, r = api("POST", f"/api/v1/streams/{sid}/events", [
        {"source": "chat", "author": "maria_qa", "text": "¿a qué hora el jueves?"},
        {"source": "log", "text": "deploy v2.3 completado", "meta": {"level": "info"}},
    ])
    assert status == 201 and len(r["events"]) == 2
    a.send({"op": "inject", "stream_id": sid, "event": {"source": "chat", "author": "javi", "text": "¿habrá descuentos?"}})
    wait_until(lambda: len([m for m in a.of("event") if m.get("stream_id") == sid]) >= 3, 10, "3 eventos por WS")

    status, ctx = api("GET", f"/api/v1/streams/{sid}/context?minutes=5")
    assert status == 200
    assert "(chat) @maria_qa: ¿a qué hora el jueves?" in ctx["text"]
    assert "(log) deploy v2.3 completado" in ctx["text"]
    assert "(chat) @javi: ¿habrá descuentos?" in ctx["text"]
    assert "(voz)" in ctx["text"]
    walls = [e["wall"] for e in ctx["entries"]]
    assert walls == sorted(walls), "contexto ordenado por hora"

    status, only_chat = api("GET", f"/api/v1/streams/{sid}/context?sources=chat")
    assert {e["source"] for e in only_chat["entries"]} == {"chat"}


def test_reanudacion_con_since(env, stream):
    sid, a = stream["id"], stream["a"]
    mine = [m for m in a.messages if m.get("stream_id") == sid and m["type"] != "context.snapshot"]
    since = mine[len(mine) // 2]["seq"]
    c = Collector(f"ws://127.0.0.1:{env['port']}/ws?streams={sid}&since={since}")
    time.sleep(2)
    c.close()
    got = [m["seq"] for m in c.messages if m.get("stream_id") == sid and m["type"] != "context.snapshot"]
    assert got[0] == since + 1
    assert got == list(range(since + 1, since + 1 + len(got))), "replay + vivo sin huecos ni duplicados"


def test_caida_del_cdn_reconecta_sin_duplicar(env, stream):
    api, sid, a = env["api"], stream["id"], stream["a"]
    before = finals_of(a, sid)
    session_before = before[-1]["session"]
    t_cut = time.time()
    env["hls"].pause(9)  # 9 s sin HTTP; stall_kill = 6 s → el worker reinicia el pipeline

    states = lambda: [m["data"]["state"] for m in a.of("stream.status") if m.get("stream_id") == sid]  # noqa: E731
    wait_until(lambda: "stalled" in states() or "backoff" in states(), 20, "detectar la caída")
    wait_until(lambda: [m for m in a.of("stream.status") if m.get("stream_id") == sid and m["data"]["state"] == "live" and m["session"] > session_before], 40, "volver a live")
    wait_until(lambda: len([f for f in finals_of(a, sid) if f["session"] > session_before]) >= 2, 40, "finales tras reconectar")

    live_again = [m for m in a.of("stream.status") if m.get("stream_id") == sid and m["data"]["state"] == "live" and m["session"] > session_before][0]
    assert live_again["data"]["gap_ms"] and live_again["data"]["gap_ms"] >= 3000
    after = [f for f in finals_of(a, sid) if f["session"] > session_before]
    last_before = norm_words(before[-1]["data"]["text"])
    assert norm_words(after[0]["data"]["text"]) != last_before, "no repite la última frase"
    assert time.time() - t_cut < 80
    s = api("GET", f"/api/v1/streams/{sid}")[1]
    assert s["reconnects"] >= 1 and s["state"] == "live"


def test_crash_del_worker_se_recupera(env, stream):
    api, sid, a = env["api"], stream["id"], stream["a"]
    s = api("GET", f"/api/v1/streams/{sid}")[1]
    pid, n_before = s["worker_pid"], len(finals_of(a, sid))
    assert pid
    subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"] if sys.platform == "win32" else ["kill", "-9", str(pid)], capture_output=True)
    wait_until(lambda: (api("GET", f"/api/v1/streams/{sid}")[1]["worker_pid"] or pid) != pid, 30, "nuevo worker")
    wait_until(lambda: len(finals_of(a, sid)) >= n_before + 2, 60, "finales tras el crash")
    reasons = [m["data"].get("reason") or "" for m in a.of("stream.status") if m.get("stream_id") == sid]
    assert any("worker terminó" in r for r in reasons)


def test_seguridad_local(env):
    api = env["api"]
    status, body = api("GET", "/api/v1/streams", headers={"origin": "https://evil.example"})
    assert status == 403 and body["error"] == "forbidden_origin"
    with pytest.raises(InvalidStatus):
        connect(f"ws://127.0.0.1:{env['port']}/ws", additional_headers={"Origin": "https://evil.example"})


def test_idempotencia_y_borrado(env, stream):
    api, sid = env["api"], stream["id"]
    status, again = api("POST", "/api/v1/streams", {"url": env["hls"].url + "?utm_source=x"})
    assert status == 200 and again["stream_id"] == sid and again["created"] is False
    status, _ = api("DELETE", f"/api/v1/streams/{sid}")
    assert status == 204
    wait_until(lambda: api("GET", f"/api/v1/streams/{sid}")[1]["state"] == "stopped", 20, "worker detenido")
    assert api("GET", f"/api/v1/streams/{sid}")[1]["worker_pid"] is None
    # El histórico sigue disponible
    status, hist = api("GET", f"/api/v1/streams/{sid}/transcript")
    assert status == 200 and len(hist) >= 5
