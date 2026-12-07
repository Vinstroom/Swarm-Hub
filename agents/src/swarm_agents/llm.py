"""Clientes LLM: Mistral (chat completions) y un simulador para probar el flujo sin API."""

from __future__ import annotations

import asyncio
import random
import re
import time
from dataclasses import dataclass
from typing import Protocol

import httpx


@dataclass
class Completion:
    text: str
    model: str
    latency_ms: int
    prompt_tokens: int = 0
    completion_tokens: int = 0


class LlmError(Exception):
    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


class LlmClient(Protocol):
    name: str

    async def complete(self, model: str, messages: list[dict], **params) -> Completion: ...

    async def list_models(self) -> list[str]: ...

    async def aclose(self) -> None: ...


def _content_text(content) -> str:
    """`content` puede ser string o lista de chunks ({"type":"text"} / {"type":"thinking"}…): solo se usa el texto."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "".join(c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text")
    return ""


class MistralClient:
    name = "mistral"

    def __init__(self, base_url: str, api_key: str, timeout_s: float = 20.0, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self._http = httpx.AsyncClient(
            base_url=base_url.rstrip("/"),
            headers={"Authorization": f"Bearer {api_key}", "Accept": "application/json"},
            timeout=timeout_s,
            transport=transport,
        )

    async def complete(self, model: str, messages: list[dict], **params) -> Completion:
        body = {"model": model, "messages": messages, **{k: v for k, v in params.items() if v is not None}}
        t0 = time.perf_counter()
        for attempt in range(3):
            try:
                r = await self._http.post("/chat/completions", json=body)
            except httpx.TimeoutException as exc:
                raise LlmError(f"timeout de Mistral ({exc.__class__.__name__})") from exc
            except httpx.HTTPError as exc:
                raise LlmError(f"no se pudo conectar con Mistral: {exc}") from exc
            if r.status_code == 429 and attempt < 2:
                await asyncio.sleep(min(10.0, float(r.headers.get("retry-after", "1") or 1)))
                continue
            if r.status_code >= 500 and attempt < 2:
                await asyncio.sleep(1.0 * (attempt + 1))
                continue
            if r.status_code != 200:
                detail = r.text[:300]
                raise LlmError(f"Mistral respondió {r.status_code}: {detail}", r.status_code)
            data = r.json()
            choice = (data.get("choices") or [{}])[0]
            usage = data.get("usage") or {}
            return Completion(
                text=_content_text((choice.get("message") or {}).get("content")).strip(),
                model=data.get("model", model),
                latency_ms=int((time.perf_counter() - t0) * 1000),
                prompt_tokens=int(usage.get("prompt_tokens", 0)),
                completion_tokens=int(usage.get("completion_tokens", 0)),
            )
        raise LlmError("Mistral: demasiados reintentos", 429)

    async def list_models(self) -> list[str]:
        r = await self._http.get("/models")
        if r.status_code != 200:
            raise LlmError(f"GET /models respondió {r.status_code}: {r.text[:200]}", r.status_code)
        return sorted(m["id"] for m in r.json().get("data", []))

    async def aclose(self) -> None:
        await self._http.aclose()


class FakeLlm:
    """Respuestas simuladas (sin API) para ver el flujo completo: usa el disparador y el estilo de cada persona."""

    name = "fake"

    def __init__(self, seed: int | None = None, silence_rate: float = 0.08, latency_ms: tuple[int, int] = (250, 900)) -> None:
        self.rng = random.Random(seed)
        self.silence_rate = silence_rate
        self.latency_ms = latency_ms
        self.calls: list[list[dict]] = []

    async def complete(self, model: str, messages: list[dict], **params) -> Completion:
        self.calls.append(messages)
        latency = self.rng.randint(*self.latency_ms)
        await asyncio.sleep(latency / 1000)
        system, user = messages[0]["content"], messages[-1]["content"]
        if self.rng.random() < self.silence_rate:
            return Completion("<SILENCIO>", "fake", latency)
        name = re.search(r"Eres «([^»]+)»", system)
        trigger = re.search(r"### Acaba de pasar\n\[[^\]]+\] \([^)]+\) (?:@?[^:]+: )?(.+)", user)
        topic_words = [w for w in re.findall(r"\w{5,}", trigger.group(1) if trigger else "") if not w.isdigit()]
        topic = self.rng.choice(topic_words).lower() if topic_words else "esto"
        openers = ["Ojo con", "Me interesa lo de", "Pregunta sobre", "Buen punto:", "No lo veo claro con", "Qué bien lo de", "Dato curioso sobre"]
        tails = ["¿alguien más lo ve así?", "a ver cómo sigue", "me apunto", "tiene sentido", "habrá que verlo", "¿hay más detalles?"]
        text = f"{self.rng.choice(openers)} {topic}, {self.rng.choice(tails)}"
        if "### Tu borrador" in user or "se parecía demasiado" in user:
            text = f"Cambiando de tema: {self.rng.choice(tails)} ({self.rng.randint(1, 999)})"
        return Completion(text, f"fake:{name.group(1) if name else '?'}", latency, prompt_tokens=len(system + user) // 4, completion_tokens=len(text) // 4)

    async def list_models(self) -> list[str]:
        return ["fake"]

    async def aclose(self) -> None:
        pass
