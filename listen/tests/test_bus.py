"""Bus: seq, replay, filtros, consumidores lentos, contexto y puente Redis (con fakeredis)."""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

from swarm_listen.bus import Bus, RedisBridge, Subscriber
from swarm_listen.context import ContextBuffer, ContextEntry
from swarm_listen.supervisor import normalize_url, stream_id_for


def test_seq_replay_y_filtros():
    async def go():
        bus = Bus(replay_size=5)
        finals_only = Subscriber(streams={"a"}, types={"transcript.final"})
        everything = Subscriber(streams=None, types={"transcript.final", "transcript.partial", "event"}, words=True)
        bus.subscribe(finals_only)
        bus.subscribe(everything)
        for i in range(8):
            bus.publish("a", "transcript.partial" if i % 2 else "transcript.final", {"text": str(i), "words": [1]}, 1)
        bus.publish("b", "event", {"text": "x"}, 1)
        assert bus.last_seq("a") == 8 and bus.last_seq("b") == 1
        assert finals_only.queue.qsize() == 4 and everything.queue.qsize() == 9
        first = json.loads(finals_only.queue.get_nowait())
        assert "words" not in first["data"] and first["v"] == 1 and first["seq"] == 1
        assert "words" in json.loads(everything.queue.get_nowait())["data"]
        msgs, top = bus.replay("a", 5, everything)
        assert [json.loads(m)["seq"] for m in msgs] == [6, 7, 8] and top == 8
        assert bus.oldest_seq("a") == 4  # replay_size=5

    asyncio.run(go())


def test_consumidor_lento_se_desconecta():
    async def go():
        bus = Bus(replay_size=10)
        slow = Subscriber(streams=None, types={"event"}, queue=asyncio.Queue(maxsize=3))
        bus.subscribe(slow)
        for i in range(5):
            bus.publish("a", "event", {"text": str(i)}, 1)
        assert slow.dropped and bus.subscriber_count() == 0

    asyncio.run(go())


def test_contexto_rodante_orden_y_ventana():
    now = datetime.now(timezone.utc)
    ctx = ContextBuffer(window_s=60, max_chars=10_000)
    t = lambda s: now - timedelta(seconds=s)  # noqa: E731
    ctx.add(ContextEntry(t(90), "old", "transcript", t(85), "fuera de ventana"), now)
    ctx.add(ContextEntry(t(30), "s1", "transcript", t(27), "Hola a todos."), now)
    ctx.add(ContextEntry(t(10), "s2", "transcript", t(7), "Empezamos."), now)
    ctx.add(ContextEntry(t(20), "e1", "event", t(20), "¿se oye?", "chat", "ana"), now)  # llega tarde, va en su sitio
    ctx.add(ContextEntry(t(10), "s2", "transcript", t(7), "Empezamos."), now)  # duplicado: ignorado
    snap = ctx.snapshot()
    assert [e["id"] for e in snap["entries"]] == ["s1", "e1", "s2"]
    lines = snap["text"].splitlines()
    assert lines[1].endswith("(chat) @ana: ¿se oye?") and "(voz) Hola a todos." in lines[0]
    assert [e.id for e in ctx.entries(seconds=15, now=now)] == ["s2"]
    small = ContextBuffer(window_s=600, max_chars=20)
    for i in range(5):
        small.add(ContextEntry(t(50 - i), f"x{i}", "transcript", t(49 - i), "0123456789"), now)
    assert len(small) == 2


def test_idempotencia_por_url_normalizada():
    a = stream_id_for("https://www.Twitch.tv/Canal/?utm_source=x")
    assert a == stream_id_for("https://www.twitch.tv/Canal")
    assert a != stream_id_for("https://www.twitch.tv/otro")
    assert normalize_url("HTTPS://Host/x/#frag") == "https://host/x"


def test_puente_redis_publica_y_recibe_inyecciones():
    import fakeredis

    async def go():
        client = fakeredis.FakeAsyncRedis(decode_responses=True)
        injected = []
        bridge = RedisBridge("redis://fake", lambda sid, payload: injected.append((sid, payload)), client=client)
        await bridge.start()
        bus = Bus(replay_size=10)
        bus.redis = bridge

        listener = client.pubsub()
        await listener.subscribe("listen:st_a")
        await asyncio.sleep(0.05)
        bus.publish("st_a", "transcript.final", {"text": "hola", "words": [[0, 1, "hola", 0.9]]}, 1)
        await asyncio.sleep(0.1)
        got = None
        for _ in range(20):
            m = await listener.get_message(ignore_subscribe_messages=True, timeout=0.1)
            if m:
                got = json.loads(m["data"])
                break
        assert got and got["data"]["text"] == "hola" and "words" not in got["data"]
        entries = await client.xrange("listen:stream:st_a")
        assert len(entries) == 1 and "words" in json.loads(entries[0][1]["data"])["data"]

        await client.publish("listen:st_a:inject", json.dumps({"source": "chat", "text": "¿hola?"}))
        for _ in range(20):
            if injected:
                break
            await asyncio.sleep(0.05)
        assert injected == [("st_a", {"source": "chat", "text": "¿hola?"})]
        await bridge.close()

    asyncio.run(go())
