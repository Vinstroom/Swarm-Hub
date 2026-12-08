from __future__ import annotations

import asyncio
import itertools
import json
import random

import httpx
import pytest

from swarm_agents.config import Settings
from swarm_agents.context import ContextEvent, StreamContext
from swarm_agents.dedup import DedupRing
from swarm_agents.engine import Engine
from swarm_agents.llm import Completion, LlmError, MistralClient
from swarm_agents.personas import Persona
from swarm_agents.prompt import SILENCE, ChannelInfo, build_messages, clean_output
from swarm_agents.style import add_typo, apply_style, strip_che

PROMPT = "Eres una persona de prueba con estilo directo y frases cortas. " * 2


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


class ScriptedLlm:
    """Devuelve textos únicos (o lo que diga `script`) al instante."""

    name = "scripted"

    def __init__(self, script=None, delay: float = 0.0) -> None:
        self.script = script
        self.delay = delay
        self.calls: list[list[dict]] = []
        self._n = itertools.count(1)

    async def complete(self, model, messages, **params):
        self.calls.append(messages)
        if self.delay:
            await asyncio.sleep(self.delay)
        n = next(self._n)
        if self.script is None:
            import uuid

            text = uuid.UUID(int=random.Random(n).getrandbits(128)).hex  # textos sin parecido entre sí
        elif callable(self.script):
            text = self.script(n, messages)
        else:
            text = self.script
        if isinstance(text, Exception):
            raise text
        return Completion(text=text, model="m", latency_ms=1, prompt_tokens=10, completion_tokens=5)

    async def list_models(self):
        return ["m"]

    async def aclose(self):
        pass


def persona(name="Lucía", **kw) -> Persona:
    base = dict(display_name=name, system_prompt=PROMPT, participation_rate=100, cooldown_min_s=0, cooldown_max_s=0)
    base.update(kw)
    return Persona(**base)


def make_engine(personas, llm=None, clock=None, **settings_kw):
    clock = clock or Clock()
    outputs, decisions = [], []

    async def emit_out(p):
        outputs.append((clock(), p))

    async def emit_dec(d):
        decisions.append(d)

    # Estilo desactivado por defecto: estos tests comparan textos exactos. El estilo se prueba aparte.
    s = Settings(**{
        "global_rpm": 10_000, "max_responders_per_event": 100, "pile_on_window_s": 0,
        "style_lowercase": False, "style_no_che": False, "style_typo_rate": 0.0, **settings_kw,
    })
    eng = Engine(s, llm or ScriptedLlm(), emit_out, emit_dec, clock=clock, rng=random.Random(42))
    eng.set_personas(personas, stagger=False)
    return eng, outputs, decisions, clock


def ev(text="el lanzamiento se mueve al jueves por la tarde", source="stt", kind="transcript", seq=None, author=None):
    return ContextEvent(stream_id="st_a", kind=kind, text=text, source=source, seq=seq, author=author)


seq_counter = itertools.count(1)


async def trigger(eng, clock, step_s=0.0, **kw):
    clock.t += step_s
    await eng.on_event(ev(seq=next(seq_counter), **kw))
    await eng.drain()


# ---------------------------------------------------------------------------- probabilidad y límites


def test_tasa_de_participacion_converge():
    async def go():
        eng, outputs, _, clock = make_engine([persona(participation_rate=30)])
        for _ in range(2000):
            await trigger(eng, clock, step_s=10)
        return len(outputs)

    n = asyncio.run(go())
    assert 0.26 < n / 2000 < 0.34, n


def test_cooldown_aleatorio_45_180_se_respeta():
    async def go():
        eng, outputs, _, clock = make_engine([persona(cooldown_min_s=45, cooldown_max_s=180)])
        for _ in range(360):  # 30 min, un disparador cada 5 s
            await trigger(eng, clock, step_s=5)
        return [t for t, _ in outputs]

    times = asyncio.run(go())
    gaps = [b - a for a, b in zip(times, times[1:])]
    assert len(times) >= 10
    assert min(gaps) >= 45, min(gaps)
    assert max(gaps) <= 185, max(gaps)
    assert len({round(g) for g in gaps}) > 5, "los cooldowns son aleatorios, no fijos"


def test_limite_global_por_minuto_nunca_se_supera():
    async def go():
        agents = [persona(f"A{i}") for i in range(10)]
        eng, outputs, decisions, clock = make_engine(agents, global_rpm=6)
        for _ in range(300):  # 5 min, un disparador por segundo
            await trigger(eng, clock, step_s=1)
        return [t for t, _ in outputs], decisions

    times, decisions = asyncio.run(go())
    for t in times:
        assert sum(1 for x in times if t - 60 < x <= t) <= 6
    assert len(times) >= 25, "usa el cupo"
    # cerca del tope, el headroom baja p a 0 (silent_roll con p=0); en el tope, la reserva se rechaza (global_limit)
    assert any(d["reason"] == "global_limit" or (d["reason"] == "silent_roll" and d["p"] == 0) for d in decisions)


def test_reservas_evitan_superar_el_limite_con_generaciones_en_paralelo():
    async def go():
        agents = [persona(f"A{i}") for i in range(10)]
        eng, outputs, decisions, clock = make_engine(agents, llm=ScriptedLlm(delay=0.05), global_rpm=3)
        await eng.on_event(ev(seq=1))  # 10 agentes deciden a la vez, el LLM aún no ha respondido
        await eng.drain()
        return outputs, decisions

    outputs, decisions = asyncio.run(go())
    assert 1 <= len(outputs) <= 3
    assert sum(1 for d in decisions if d["reason"] == "respond") == len(outputs)
    blocked = [d for d in decisions if d["reason"] == "global_limit" or (d["reason"] == "silent_roll" and d["p"] == 0)]
    assert len(blocked) >= 7, "con 3 reservas en vuelo nadie más entra, aunque el LLM aún no haya respondido"


def test_maximo_de_respuestas_por_evento():
    async def go():
        eng, outputs, decisions, clock = make_engine([persona(f"A{i}") for i in range(10)], max_responders_per_event=2)
        await trigger(eng, clock)
        return outputs, decisions

    outputs, decisions = asyncio.run(go())
    assert len(outputs) == 2
    assert sum(1 for d in decisions if d["reason"] == "event_full") == 8


def test_mencion_dispara_aunque_la_participacion_sea_cero():
    async def go():
        eng, outputs, _, clock = make_engine([persona("Lucía", participation_rate=0, mention_rate=100), persona("Chema", participation_rate=0)])
        await trigger(eng, clock, text="oye lucia, ¿qué opinas del cambio de fecha?")
        return outputs

    outputs = asyncio.run(go())
    assert [p["display_name"] for _, p in outputs] == ["Bot - Lucía"]
    assert outputs[0][1]["decision"]["mentioned"] is True


def test_mensajes_de_bots_no_disparan_pero_entran_al_contexto():
    async def go():
        eng, outputs, decisions, clock = make_engine([persona()])
        await trigger(eng, clock, kind="event", source="bot", author="Bot - Chema", text="mensaje de otro bot aquí")
        await trigger(eng, clock, kind="transcript", text="hola")  # < 3 palabras
        await trigger(eng, clock, kind="event", source="log", text="deploy completado sin errores")  # fuente no disparadora
        return outputs, decisions, eng.context_for("st_a").lines()

    outputs, decisions, lines = asyncio.run(go())
    assert outputs == [] and decisions == []
    assert any("Bot - Chema: mensaje de otro bot" in line for line in lines)


def test_amontonamiento_reduce_la_probabilidad():
    async def go():
        eng, _, _, clock = make_engine([persona(participation_rate=50)], pile_on_window_s=8, pile_on_factor=0.5)
        eng.last_bot_at["st_a"] = clock()
        d = eng.decide(eng.personas["lucia"], ev(), slots=2)
        return d

    d = asyncio.run(go())
    assert d.p == pytest.approx(0.25)


def test_mencion_no_se_atenua_por_amontonamiento():
    async def go():
        eng, _, _, clock = make_engine([persona(participation_rate=20, mention_rate=90)], pile_on_window_s=8, pile_on_factor=0.5)
        eng.last_bot_at["st_a"] = clock() + 5  # otro bot con mensaje pendiente de entrega
        return eng.decide(eng.personas["lucia"], ev("lucía, ¿qué opinas de la fecha?"), slots=2)

    d = asyncio.run(go())
    assert d.mentioned and d.p == pytest.approx(0.9)


def test_arranque_escalonado():
    eng, _, _, clock = make_engine([])
    eng.set_personas([persona(f"A{i}", cooldown_min_s=45, cooldown_max_s=90) for i in range(8)], stagger=True)
    remaining = [st.cooldown_until - clock() for st in eng.state.values()]
    assert all(0 <= r <= 25 for r in remaining) and len({round(r) for r in remaining}) > 3


def test_la_espera_de_arranque_no_depende_de_un_cooldown_largo():
    # Con la frecuencia «normal» (cooldown de 6 a 15 min) un agente nuevo no debe quedarse callado minutos al entrar.
    eng, _, _, clock = make_engine([])
    eng.set_personas([persona(f"B{i}", cooldown_min_s=360, cooldown_max_s=900) for i in range(20)], stagger=True)
    assert max(st.cooldown_until - clock() for st in eng.state.values()) <= 25
    # y un cooldown mínimo corto manda sobre el tope
    eng.set_personas([persona("C", cooldown_min_s=5, cooldown_max_s=9)], stagger=True)
    assert eng.state["c"].cooldown_until - clock() <= 5
    # un agente que ya estaba conserva su estado (no se reinicia su espera al reenviarse la lista)
    before = eng.state["b0"].cooldown_until
    eng.set_personas([persona(f"B{i}", cooldown_min_s=360, cooldown_max_s=900) for i in range(20)], stagger=True)
    assert eng.state["b0"].cooldown_until == before


# ---------------------------------------------------------------------------- anti-duplicación y salida


def test_duplicado_reintenta_y_luego_calla_liberando_la_reserva():
    async def go():
        llm = ScriptedLlm(script="Qué ganas de ver la demo del jueves")
        eng, outputs, decisions, clock = make_engine([persona("A"), persona("B")], llm=llm, max_responders_per_event=1)
        await trigger(eng, clock)
        await trigger(eng, clock, step_s=30)
        return outputs, decisions, eng, llm

    outputs, decisions, eng, llm = asyncio.run(go())
    assert len(outputs) == 1
    dup = [d for d in decisions if d["reason"] == "duplicate"]
    assert len(dup) == 1 and dup[0]["rule"] == "exact"
    assert dup[0]["llm"] == {"model": "m", "prompt_tokens": 20, "completion_tokens": 10}, "el gasto suma los dos intentos"
    assert "se parecía demasiado" in llm.calls[-1][-1]["content"], "el reintento explica el motivo"
    assert eng.limiter.used() == 1, "la reserva del duplicado se liberó"


def test_silencio_del_modelo_y_errores_no_emiten():
    async def go():
        script = lambda n, m: SILENCE if n == 1 else LlmError("boom", 500)  # noqa: E731
        eng, outputs, decisions, clock = make_engine([persona(cooldown_min_s=40, cooldown_max_s=40)], llm=ScriptedLlm(script=script))
        await trigger(eng, clock)
        await trigger(eng, clock, step_s=11)  # cooldown corto = 40/4 = 10 s
        return outputs, decisions, eng

    outputs, decisions, eng = asyncio.run(go())
    assert outputs == []
    assert [d["reason"] for d in decisions if d["reason"] not in ("respond",)] == ["llm_declined", "llm_error"]
    assert eng.limiter.used() == 0


def test_payload_de_salida_y_delay():
    async def go():
        eng, outputs, _, clock = make_engine([persona(reaction_median_s=3, typing_cps=6)])
        await trigger(eng, clock)
        return outputs[0][1], eng

    out, eng = asyncio.run(go())
    assert set(out) >= {"agent_id", "text", "delay_ms", "display_name", "stream_id", "created_at", "deliver_at", "trigger", "llm"}
    assert out["agent_id"] == "lucia" and out["display_name"] == "Bot - Lucía"
    assert out["llm"]["prompt_tokens"] == 10 and out["llm"]["completion_tokens"] == 5
    assert 500 <= out["delay_ms"] <= 45_000
    p = eng.personas["lucia"]
    short = [eng.delay_ms(p, "ok", 0) for _ in range(300)]
    long = [eng.delay_ms(p, "x" * 150, 0) for _ in range(300)]
    assert sum(long) / 300 > sum(short) / 300 + 20_000, "teclear 150 caracteres a 6 c/s suma ~25 s"


def test_dedup_reglas():
    ring = DedupRing(size=50, threshold=0.55, self_threshold=0.4, opener_window=8)
    ring.add("¡Qué ganas de ver la demo del jueves! 🎉", "a", "Bot - A")
    assert ring.check("que ganas de ver la demo del jueves", "b").reason == "exact"
    assert ring.check("Qué ganas de ver la demo del jueves por la tarde", "b").reason == "near"
    assert ring.check("Qué ganas de que llegue ya", "b").reason == "opener"
    assert ring.check("¿Alguien sabe si habrá grabación?", "b") is None


# ---------------------------------------------------------------------------- persona, prompt, limpieza


def test_persona_siempre_con_prefijo_bot():
    assert Persona(display_name="Lucía", system_prompt=PROMPT).display_name == "Bot - Lucía"
    assert Persona(display_name="Bot - Lucía", system_prompt=PROMPT).display_name == "Bot - Lucía"
    assert Persona(display_name="bot lucía", system_prompt=PROMPT).display_name == "Bot - lucía"
    assert Persona(display_name="Lucía", system_prompt=PROMPT).id == "lucia"
    with pytest.raises(ValueError):
        Persona(display_name="X", system_prompt=PROMPT, cooldown_min_s=100, cooldown_max_s=50)


def test_estructura_del_prompt():
    p = persona(max_chars=140)
    ctx = StreamContext(120, 3000)
    old = ev("frase anterior del directo sobre la fecha")
    trig = ev("a las seis de la tarde, hora de Madrid")
    ctx.add(old)
    ctx.add(trig)
    ring = DedupRing(50, 0.55, 0.4, 8)
    ring.add("el martes ya tenía planes", "chema", "Bot - Chema")
    ring.add("¿se grabará la demo?", "lucia", "Bot - Lucía")
    sys_msg, user = build_messages(p, trig, ctx, ring)
    assert sys_msg["role"] == "system" and sys_msg["content"].startswith(PROMPT.strip())
    assert "«Bot - Lucía»" in sys_msg["content"] and "Máximo 140 caracteres" in sys_msg["content"] and SILENCE in sys_msg["content"]
    u = user["content"]
    assert "### Contexto del directo" in u and "frase anterior" in u
    assert u.count("a las seis de la tarde") == 1, "el disparador va solo en 'Acaba de pasar'"
    assert "- Bot - Chema: el martes ya tenía planes" in u
    assert "### Tus últimos mensajes" in u and "¿se grabará la demo?" in u


def test_limpieza_de_la_salida():
    p = persona(max_chars=40)
    assert clean_output("<SILENCIO>", p) is None
    assert clean_output("[silencio]", p) is None
    assert clean_output('"Bot - Lucía: hola a todos"', p) == "hola a todos" or clean_output('Bot - Lucía: "hola a todos"', p) == "hola a todos"
    assert clean_output("Lucía: hola", p) == "hola"
    assert clean_output("primera línea\nsegunda", p) == "primera línea"
    out = clean_output("esto es un mensaje bastante largo que supera el límite de caracteres", p)
    assert len(out) <= 41 and out.endswith("…")
    assert clean_output("mira https://spam.example ya", p) == "mira  ya".replace("  ", " ") or "https" not in clean_output("mira https://spam.example ya", p)


# ---------------------------------------------------------------------------- cliente Mistral


def test_cliente_mistral_parsea_reintenta_y_falla_bien():
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.endswith("/models"):
            return httpx.Response(200, json={"data": [{"id": "deepseek-v4-1-flash-1017"}, {"id": "mistral-small-latest"}]})
        body = json.loads(request.content)
        assert request.headers["authorization"] == "Bearer k"
        assert body["model"] == "deepseek-v4-1-flash-1017" and body["messages"][0]["role"] == "system"
        assert "random_seed" in body and "presence_penalty" in body
        calls["n"] += 1
        if calls["n"] == 1:
            return httpx.Response(429, headers={"retry-after": "0"})
        if calls["n"] == 2:
            content = [{"type": "thinking", "thinking": [{"type": "text", "text": "razonando…"}]}, {"type": "text", "text": "hola chat"}]
            return httpx.Response(200, json={"model": "deepseek-v4-1-flash-1017", "choices": [{"message": {"content": content}}], "usage": {"prompt_tokens": 50, "completion_tokens": 3}})
        return httpx.Response(401, json={"message": "Unauthorized"})

    async def go():
        c = MistralClient("https://api.mistral.ai/v1", "k", transport=httpx.MockTransport(handler))
        msgs = [{"role": "system", "content": "s"}, {"role": "user", "content": "u"}]
        r = await c.complete("deepseek-v4-1-flash-1017", msgs, temperature=0.9, presence_penalty=0.4, random_seed=1)
        assert r.text == "hola chat" and r.prompt_tokens == 50
        with pytest.raises(LlmError) as e:
            await c.complete("deepseek-v4-1-flash-1017", msgs, random_seed=2, presence_penalty=0.1)
        assert e.value.status == 401
        assert "deepseek-v4-1-flash-1017" in await c.list_models()
        await c.aclose()

    asyncio.run(go())


def test_parametros_hacia_mistral_con_presupuesto_de_razonamiento():
    eng, *_ = make_engine([persona(max_chars=100, temperature=0.8)], llm_sampling_extras=False)
    params = eng.sampling_params(eng.personas["lucia"])
    assert params == {"temperature": 0.8, "max_tokens": 800}
    eng2, *_ = make_engine([persona()])  # por defecto: extras activados (verificados contra Mistral)
    assert {"top_p", "presence_penalty", "frequency_penalty", "random_seed"} <= set(eng2.sampling_params(eng2.personas["lucia"]))
    assert Settings().model == "deepseek-v4-1-flash-1017"


# ---------------------------------------------------------------------------- estilo de chat


def test_quitar_che_sin_tocar_otras_palabras():
    assert strip_che("Para mí el pibe Villa te resuelve el partido solo, che.") == "Para mí el pibe Villa te resuelve el partido solo."
    assert strip_che("Qué desastre atrás, che, boludo.") == "Qué desastre atrás, boludo."
    assert strip_che("Che, mirá esto") == "mirá esto"
    assert strip_che("pero che no sé") == "pero no sé"
    assert strip_che("a la noche hay leche en la cheeseria") == "a la noche hay leche en la cheeseria"
    assert strip_che("el Che Guevara tenía razón") == "el Che Guevara tenía razón"
    assert strip_che("che") == ""
    assert "che" not in strip_che("¡CHE! no puede ser").lower().split()


def test_estilo_minusculas_y_sin_che():
    rng = random.Random(1)
    assert apply_style("Che, ESTO es una LOCURA, Boca", rng, lowercase=True, no_che=True) == "esto es una locura, boca"
    assert apply_style("Hola Mundo", rng, lowercase=False, no_che=False) == "Hola Mundo"
    assert apply_style("che", rng) == ""


def test_errata_cambia_una_sola_cosa_y_es_reproducible():
    base = "¿Qué opinás de la última jugada? Estuvo mística de verdad"
    seen = set()
    for seed in range(60):
        out = add_typo(base, random.Random(seed))
        assert out != base, "siempre hay dónde poner una errata"
        assert abs(len(out) - len(base)) <= 1
        seen.add(out)
        assert add_typo(base, random.Random(seed)) == out
    assert len(seen) > 10, "hay variedad de erratas"
    # sin palabras largas ni tildes ni signos de apertura no hay dónde ponerla: el texto queda intacto
    assert add_typo("no ya sí", random.Random(0)) in {"no ya sí", "no ya si"}


def test_tasa_de_erratas():
    rng = random.Random(7)
    text = "me parece que esto sigue estando muy parejo todavía"
    n = sum(apply_style(text, rng, typo_rate=0.15) != text for _ in range(2000))
    assert 0.11 < n / 2000 < 0.19
    assert all(apply_style(text, rng, typo_rate=0.0) == text for _ in range(200))
    assert all(apply_style(text, rng, typo_rate=1.0) != text for _ in range(200))


def test_el_motor_aplica_el_estilo_a_la_salida():
    async def go():
        llm = ScriptedLlm(script="Che, QUÉ LOCURA lo de Boca, hermano")
        eng, outputs, decisions, clock = make_engine([persona()], llm=llm, style_lowercase=True, style_no_che=True)
        await trigger(eng, clock)
        return outputs

    outputs = asyncio.run(go())
    assert outputs[0][1]["text"] == "qué locura lo de boca, hermano"


def test_si_solo_queda_la_muletilla_se_calla():
    async def go():
        eng, outputs, decisions, clock = make_engine([persona()], llm=ScriptedLlm(script="Che."), style_no_che=True)
        await trigger(eng, clock)
        return outputs, decisions

    outputs, decisions = asyncio.run(go())
    assert outputs == [] and any(d["reason"] == "llm_declined" for d in decisions)


def test_reglas_de_estilo_en_todos_los_prompts():
    ctx = StreamContext(120, 3000)
    trig = ev("a las seis de la tarde, hora de Madrid")
    ctx.add(trig)
    ring = DedupRing(50, 0.55, 0.4, 8)
    for raw in (False, True):
        sys_msg, _ = build_messages(persona(raw_persona=raw, display_name="Tomi"), trig, ctx, ring)
        text = sys_msg["content"]
        assert "Estilo de escritura" in text and "minúsculas" in text and "«che»" in text and "errata" in text
        assert text.index("Estilo de escritura") > text.index(PROMPT.strip()), "las reglas van después de la personalidad"
    sys_msg, _ = build_messages(persona(), trig, ctx, ring, style_rules=False)
    assert "Estilo de escritura" not in sys_msg["content"]


def test_el_contexto_del_canal_va_en_el_system_prompt():
    ctx = StreamContext(120, 3000)
    trig = ev("a las seis de la tarde, hora de Madrid")
    ctx.add(trig)
    ring = DedupRing(50, 0.55, 0.4, 8)
    info = ChannelInfo.parse({"name": "Pepe", "context": "Lo lleva Pepe, un streamer de fútbol. Habla de Boca y del VAR."})
    sys_msg, user = build_messages(persona(), trig, ctx, ring, channel=info)
    content = sys_msg["content"]
    assert "## Sobre este canal" in content and "Lo lleva Pepe" in content and "no lo recites" in content
    assert "Lo lleva Pepe" not in user["content"], "es trasfondo estable: va en el system, no en cada disparador"
    assert content.index("Sobre este canal") < content.index("Reglas del servicio")
    # sin texto no hay bloque
    for empty in (None, ChannelInfo(), ChannelInfo.parse({"name": "Pepe", "context": "   "}), ChannelInfo.parse("basura")):
        assert "Sobre este canal" not in build_messages(persona(), trig, ctx, ring, channel=empty)[0]["content"]
    assert len(ChannelInfo.parse({"context": "x" * 9000}).context) == 3000


def test_el_motor_pasa_el_contexto_del_canal_al_modelo():
    async def go():
        llm = ScriptedLlm()
        eng, outputs, decisions, clock = make_engine([persona()], llm=llm)
        eng.set_channels({"st_a": {"name": "Pepe", "context": "Lo lleva Pepe."}, "st_b": {"name": "Otro", "context": ""}})
        await trigger(eng, clock)
        return llm, eng

    llm, eng = asyncio.run(go())
    assert "Lo lleva Pepe." in llm.calls[0][0]["content"]
    assert eng.snapshot()["channels"] == {"st_a": {"name": "Pepe", "context_chars": 14}, "st_b": {"name": "Otro", "context_chars": 0}}


def test_limite_global_por_defecto_es_prudente():
    assert Settings().global_rpm <= 3
