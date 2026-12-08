"""Motor de decisión: disparadores → probabilidad, cooldowns y límites → generación → anti-duplicación → salida."""

from __future__ import annotations

import asyncio
import math
import random
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Awaitable, Callable

from .config import Settings
from .context import ContextEvent, StreamContext
from .dedup import DedupRing
from .llm import LlmClient, LlmError
from .personas import Persona
from .prompt import ChannelInfo, build_messages, clean_output
from .ratelimit import GlobalLimiter
from .style import apply_style

EmitFn = Callable[[dict], Awaitable[None]]


def iso(d: datetime) -> str:
    return d.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


@dataclass
class AgentState:
    cooldown_until: float = 0.0
    busy: bool = False
    emitted: int = 0
    silent_rolls: int = 0
    prompt_tokens: int = 0
    completion_tokens: int = 0
    last_output_at: str | None = None
    last_reason: str | None = None


@dataclass
class Decision:
    respond: bool
    reason: str
    p: float | None = None
    roll: float | None = None
    mentioned: bool = False
    reservation: int | None = None
    extra: dict = field(default_factory=dict)


class Engine:
    def __init__(
        self,
        settings: Settings,
        llm: LlmClient,
        emit_output: EmitFn,
        emit_decision: EmitFn,
        *,
        clock: Callable[[], float] = time.monotonic,
        wall: Callable[[], datetime] = lambda: datetime.now(timezone.utc),
        rng: random.Random | None = None,
        feedback: Callable[[dict], Awaitable[None]] | None = None,
        emit_context: Callable[[dict], None] | None = None,
    ) -> None:
        self.s = settings
        self.llm = llm
        self._emit_output = emit_output
        self._emit_decision = emit_decision
        self._feedback = feedback
        self._emit_context = emit_context
        self.clock = clock
        self.wall = wall
        self.rng = rng or random.Random()
        self.personas: dict[str, Persona] = {}
        self.state: dict[str, AgentState] = {}
        self.contexts: dict[str, StreamContext] = {}
        self.channels: dict[str, ChannelInfo] = {}  # stream_id → lo que el usuario cuenta del canal
        self._style_rng = random.Random()  # aparte de self.rng para no alterar la secuencia de decisiones
        self.dedup = DedupRing(settings.dedup_size, settings.dedup_threshold, settings.dedup_self_threshold, settings.dedup_opener_window)
        self.limiter = GlobalLimiter(settings.global_rpm, clock)
        self.decisions: deque[dict] = deque(maxlen=1000)
        self.last_bot_at: dict[str, float] = {}
        self._sem = asyncio.Semaphore(settings.max_concurrent_llm)
        self._tasks: set[asyncio.Task] = set()
        self.events_seen = 0
        self.triggers_seen = 0

    # ------------------------------------------------------------------ personas

    def _start_delay(self, p: Persona) -> float:
        return min(p.cooldown_min_s, self.s.start_delay_max_s)

    def set_personas(self, personas: list[Persona], stagger: bool = True) -> None:
        self.personas = {p.id: p for p in personas}
        for p in personas:
            if p.id not in self.state:
                # Arranque escalonado: nadie habla nada más conectar
                start = self.rng.uniform(0, self._start_delay(p)) if stagger else 0.0
                self.state[p.id] = AgentState(cooldown_until=self.clock() + start)

    def upsert_persona(self, p: Persona) -> None:
        self.personas[p.id] = p
        self.state.setdefault(p.id, AgentState(cooldown_until=self.clock() + self.rng.uniform(0, self._start_delay(p))))

    def remove_persona(self, agent_id: str) -> None:
        self.personas.pop(agent_id, None)

    def reset_cooldown(self, agent_id: str) -> None:
        if agent_id in self.state:
            self.state[agent_id].cooldown_until = 0.0

    def set_channels(self, channels: dict) -> None:
        """Sustituye la información de canales (la fuente de verdad es el Hub, que la reenvía al reconectar)."""
        self.channels = {sid: ChannelInfo.parse(raw) for sid, raw in channels.items()}

    def context_for(self, stream_id: str) -> StreamContext:
        ctx = self.contexts.get(stream_id)
        if ctx is None:
            ctx = self.contexts[stream_id] = StreamContext(self.s.context_seconds, self.s.context_max_chars)
        return ctx

    # ------------------------------------------------------------------ disparadores

    def add_context(self, ev: ContextEvent) -> None:
        """Solo contexto (precarga al conectar): no dispara decisiones."""
        self.context_for(ev.stream_id).add(ev)

    def is_trigger(self, ev: ContextEvent) -> bool:
        if ev.is_bot and not self.s.bots_trigger_bots:
            return False
        if ev.kind == "transcript":
            return len(ev.text.split()) >= self.s.min_trigger_words
        return ev.source in self.s.trigger_sources

    def mentions(self, ev: ContextEvent, p: Persona) -> bool:
        from .dedup import normalize

        text = f" {normalize(ev.text)} "
        names = [p.short_name, *p.aliases]
        return any(f" {normalize(n)} " in text for n in names if normalize(n))

    async def on_event(self, ev: ContextEvent) -> list[Decision]:
        self.events_seen += 1
        if not self.context_for(ev.stream_id).add(ev):
            return []  # repetido (p. ej. tras reconectar con since)
        if self._emit_context:
            self._emit_context({
                "v": 1, "type": "context.event", "stream_id": ev.stream_id, "seq": ev.seq, "kind": ev.kind,
                "source": ev.source, "author": ev.author, "text": ev.text, "wall": iso(ev.wall),
            })
        if not self.is_trigger(ev):
            return []
        self.triggers_seen += 1
        agents = [p for p in self.personas.values() if p.enabled and p.listens_to(ev.stream_id)]
        self.rng.shuffle(agents)
        slots = self.s.max_responders_per_event
        out: list[Decision] = []
        for p in agents:
            d = self.decide(p, ev, slots)
            out.append(d)
            await self._log(p, ev, d)
            if d.respond:
                slots -= 1
                t = asyncio.create_task(self._respond(p, ev, d))
                self._tasks.add(t)
                t.add_done_callback(self._tasks.discard)
        return out

    # ------------------------------------------------------------------ decisión

    def decide(self, p: Persona, ev: ContextEvent, slots: int) -> Decision:
        st = self.state.setdefault(p.id, AgentState())
        now = self.clock()
        if st.busy:
            return Decision(False, "busy")
        if now < st.cooldown_until:
            return Decision(False, "cooldown", extra={"remaining_s": round(st.cooldown_until - now, 1)})
        if slots <= 0:
            return Decision(False, "event_full")

        mentioned = self.mentions(ev, p)
        prob = p.participation_rate / 100
        if mentioned:
            prob = max(prob, p.mention_rate / 100)
        prob *= self.limiter.headroom_factor()
        # Otro bot habló hace poco o tiene un mensaje pendiente de entrega (last_bot_at puede estar en el futuro).
        # Una mención directa no se atenúa: si te nombran, contestar no es amontonarse.
        if not mentioned and self.s.pile_on_window_s > 0 and now - self.last_bot_at.get(ev.stream_id, -1e9) < self.s.pile_on_window_s:
            prob *= self.s.pile_on_factor
        roll = self.rng.random()
        if roll >= prob:
            st.silent_rolls += 1
            return Decision(False, "silent_roll", p=prob, roll=roll, mentioned=mentioned)

        rid = self.limiter.try_reserve()
        if rid is None:
            return Decision(False, "global_limit", p=prob, roll=roll, mentioned=mentioned, extra={"next_free_s": round(self.limiter.next_free_in(), 1)})
        st.busy = True
        return Decision(True, "respond", p=prob, roll=roll, mentioned=mentioned, reservation=rid)

    def sampling_params(self, p: Persona) -> dict:
        params = {"temperature": p.temperature, "max_tokens": max(p.max_tokens, self.s.llm_min_max_tokens)}
        if self.s.llm_sampling_extras:
            params.update(
                top_p=p.top_p, presence_penalty=p.presence_penalty, frequency_penalty=p.frequency_penalty,
                random_seed=self.rng.randint(0, 2**31 - 1),
            )
        return params

    def delay_ms(self, p: Persona, text: str, elapsed_s: float) -> int:
        reaction = self.rng.lognormvariate(math.log(p.reaction_median_s), 0.45)
        reaction = min(max(reaction, p.reaction_min_s), p.reaction_max_s)
        typing = len(text) / p.typing_cps
        return int(min(max((reaction + typing - elapsed_s) * 1000, 500), 45_000))

    # ------------------------------------------------------------------ generación

    async def _respond(self, p: Persona, ev: ContextEvent, d: Decision) -> None:
        st = self.state[p.id]
        assert d.reservation is not None
        try:
            ctx = self.context_for(ev.stream_id)
            retry_hit, draft, completion, text = None, None, None, None
            attempts = 0
            spent = {"prompt_tokens": 0, "completion_tokens": 0}
            for attempts in (1, 2):
                messages = build_messages(
                    p, ev, ctx, self.dedup, retry=retry_hit, draft=draft,
                    channel=self.channels.get(ev.stream_id), style_rules=self.s.style_rules,
                )
                async with self._sem:
                    completion = await self.llm.complete(self.s.model, messages, **self.sampling_params(p))
                st.prompt_tokens += completion.prompt_tokens
                st.completion_tokens += completion.completion_tokens
                spent["prompt_tokens"] += completion.prompt_tokens
                spent["completion_tokens"] += completion.completion_tokens
                text = clean_output(completion.text, p)
                if text is not None:
                    text = apply_style(
                        text, self._style_rng, lowercase=self.s.style_lowercase, no_che=self.s.style_no_che,
                        typo_rate=self.s.style_typo_rate,
                    ) or None
                if text is None:
                    return await self._finish(p, ev, d, "llm_declined")
                hit = self.dedup.check(text, p.id)
                if hit is None:
                    break
                if attempts == 2:
                    return await self._finish(p, ev, d, "duplicate", {"text": text, "similar_to": hit.similar_to, "by": hit.by, "rule": hit.reason, "score": round(hit.score, 2), "llm": {"model": completion.model, **spent}})
                retry_hit, draft = hit, text

            assert text is not None and completion is not None
            now = self.clock()
            delay = self.delay_ms(p, text, now - ev.received_at)
            created = self.wall()
            payload = {
                "v": 1,
                "type": "agent.output",
                "id": f"out_{uuid.uuid4().hex[:16]}",
                "agent_id": p.id,
                "display_name": p.display_name,
                "stream_id": ev.stream_id,
                "text": text,
                "delay_ms": delay,
                "created_at": iso(created),
                "deliver_at": iso(created + timedelta(milliseconds=delay)),
                "trigger": {"seq": ev.seq, "kind": ev.kind, "source": ev.source, "text": ev.text[:300]},
                "decision": {"p": round(d.p or 0, 3), "roll": round(d.roll or 0, 3), "mentioned": d.mentioned, "attempts": attempts},
                "llm": {"model": completion.model, "latency_ms": completion.latency_ms, **spent},
            }
            self.limiter.commit(d.reservation)
            self.dedup.add(text, p.id, p.display_name)
            st.cooldown_until = now + self.rng.uniform(p.cooldown_min_s, p.cooldown_max_s)
            st.emitted += 1
            st.last_output_at = payload["created_at"]
            st.last_reason = "emitted"
            self.last_bot_at[ev.stream_id] = now + delay / 1000
            await self._emit_output(payload)
            await self._log(p, ev, Decision(True, "emitted", d.p, d.roll, d.mentioned), {"text": text, "delay_ms": delay, "attempts": attempts})
            if self._feedback:
                t = asyncio.create_task(self._deliver_feedback(payload))
                self._tasks.add(t)
                t.add_done_callback(self._tasks.discard)
        except LlmError as exc:
            await self._finish(p, ev, d, "llm_error", {"error": str(exc)[:300]})
        except Exception as exc:  # noqa: BLE001
            await self._finish(p, ev, d, "error", {"error": f"{type(exc).__name__}: {exc}"[:300]})
        finally:
            st.busy = False

    async def _finish(self, p: Persona, ev: ContextEvent, d: Decision, reason: str, extra: dict | None = None) -> None:
        if d.reservation is not None:
            self.limiter.release(d.reservation)
        st = self.state[p.id]
        st.cooldown_until = self.clock() + self.rng.uniform(p.cooldown_min_s, p.cooldown_max_s) / 4
        st.last_reason = reason
        await self._log(p, ev, Decision(False, reason, d.p, d.roll, d.mentioned), extra)

    async def _deliver_feedback(self, payload: dict) -> None:
        await asyncio.sleep(payload["delay_ms"] / 1000)
        try:
            assert self._feedback is not None
            await self._feedback(payload)
        except Exception:  # noqa: BLE001 (Listen caído: el mensaje ya está en la cola de salida)
            pass

    async def _log(self, p: Persona, ev: ContextEvent, d: Decision, extra: dict | None = None) -> None:
        if d.reason == "respond":
            self.state[p.id].last_reason = "generating"
        elif d.reason not in ("emitted",):
            self.state[p.id].last_reason = d.reason
        entry = {
            "v": 1,
            "type": "agent.decision",
            "at": iso(self.wall()),
            "agent_id": p.id,
            "display_name": p.display_name,
            "stream_id": ev.stream_id,
            "trigger_seq": ev.seq,
            "trigger": ev.text[:120],
            "reason": d.reason,
            "p": None if d.p is None else round(d.p, 3),
            "roll": None if d.roll is None else round(d.roll, 3),
            "mentioned": d.mentioned,
            **d.extra,
            **(extra or {}),
        }
        self.decisions.append(entry)
        await self._emit_decision(entry)

    # ------------------------------------------------------------------ estado

    def snapshot(self) -> dict:
        now = self.clock()
        return {
            "global": {
                "rpm_limit": self.limiter.per_minute,
                "used_last_minute": self.limiter.used(),
                "headroom": round(self.limiter.headroom_factor(), 2),
                "events_seen": self.events_seen,
                "triggers_seen": self.triggers_seen,
                "dedup_size": len(self.dedup),
            },
            "channels": {sid: {"name": c.name, "context_chars": len(c.context)} for sid, c in self.channels.items()},
            "agents": [
                {
                    "agent_id": p.id,
                    "display_name": p.display_name,
                    "enabled": p.enabled,
                    "participation_rate": p.participation_rate,
                    "cooldown_remaining_s": round(max(0.0, self.state[p.id].cooldown_until - now), 1) if p.id in self.state else 0,
                    "busy": self.state[p.id].busy if p.id in self.state else False,
                    "emitted": self.state[p.id].emitted if p.id in self.state else 0,
                    "tokens": (self.state[p.id].prompt_tokens + self.state[p.id].completion_tokens) if p.id in self.state else 0,
                    "last_reason": self.state[p.id].last_reason if p.id in self.state else None,
                    "last_output_at": self.state[p.id].last_output_at if p.id in self.state else None,
                }
                for p in sorted(self.personas.values(), key=lambda x: x.display_name)
            ],
        }

    async def drain(self) -> None:
        """Espera a que terminen las generaciones en curso (tests y apagado)."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)
