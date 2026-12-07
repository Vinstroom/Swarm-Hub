"""Proceso worker: uno por stream. Ingesta + VAD + política de streaming + máquina de estados de reconexión.

Mensajes al supervisor (dicts por `Connection`):
    {"t": "status", "state", "previous_state", "reason", "attempt", "next_retry_ms", "gap_ms", "lag_s", "session", "resolver"}
    {"t": "partial" | "final", "id", "text", "lang", "audio": [s, e], "wall": [s, e], "words", "confidence",
     "truncated", "latency_ms": {"pipeline", "inference"}, "session"}
    {"t": "metrics", ...}
Del supervisor: {"op": "stop"}. Si el supervisor muere (EOF), el worker se detiene: no quedan huérfanos.
"""

from __future__ import annotations

import asyncio
import random
import sys
import threading
import time
import traceback
from collections import deque
from datetime import datetime, timezone
from multiprocessing.connection import Connection

import numpy as np

from .config import settings_from_dict
from .engine import Hypothesis, Word
from .inference import InferenceClient
from .ingest import IngestPipeline, PipelineExit, is_direct
from .policy import SR, Segment, StreamingTranscriber
from .vad import StreamingVad


def iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def run_worker(cfg: dict, sup_conn: Connection, inference_address, authkey: bytes) -> None:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        asyncio.run(StreamWorker(cfg, sup_conn, inference_address, authkey).run())
    except Exception:  # noqa: BLE001
        traceback.print_exc()
        raise


class StreamWorker:
    def __init__(self, cfg: dict, sup_conn: Connection, inference_address, authkey: bytes) -> None:
        self.cfg = cfg
        self.s = settings_from_dict(cfg["settings"])
        self.stream_id: str = cfg["stream_id"]
        self.url: str = cfg["url"]
        self.registered_at: float = cfg["registered_at"]
        self.conn = sup_conn
        self.client = InferenceClient(inference_address, authkey)
        self._send_lock = threading.Lock()

        self.state = "starting"
        self.session = cfg.get("session", 0)
        self.stopping = False
        self._stop_event: asyncio.Event
        self._pcm: deque[bytes] = deque()
        self._odd = b""
        self._pipeline: IngestPipeline | None = None
        self._live_since: float | None = None
        self._last_live_end: float | None = None
        self._infer_errors = 0
        self._arrivals: deque[tuple[float, float]] = deque(maxlen=4000)  # (reloj de stream, hora real de llegada)

        prefix = f"seg_{int(time.time()) % 10**8:x}"
        self.tr = StreamingTranscriber(self.s, self._infer, StreamingVad(), cfg.get("language"), id_prefix=prefix)

    # ------------------------------------------------------------------ comunicación

    def send(self, msg: dict) -> None:
        with self._send_lock:
            try:
                self.conn.send(msg)
            except (OSError, EOFError, BrokenPipeError):
                self.stopping = True

    def _command_reader(self) -> None:
        try:
            while True:
                msg = self.conn.recv()
                if msg.get("op") == "stop":
                    break
        except (EOFError, OSError):
            pass
        self.loop.call_soon_threadsafe(self._request_stop)

    def _request_stop(self) -> None:
        self.stopping = True
        self._stop_event.set()
        if self._pipeline:
            threading.Thread(target=self._pipeline.stop, daemon=True).start()

    def set_state(self, state: str, **extra) -> None:
        prev, self.state = self.state, state
        self.send({
            "t": "status", "state": state, "previous_state": prev, "session": self.session,
            "lag_s": round(self.tr.lag_s(), 2), "attempt": extra.pop("attempt", 0),
            "reason": extra.pop("reason", None), "next_retry_ms": extra.pop("next_retry_ms", None),
            "gap_ms": extra.pop("gap_ms", None), "resolver": extra.pop("resolver", None), **extra,
        })

    # ------------------------------------------------------------------ audio → texto

    def _on_pcm(self, data: bytes) -> None:  # hilo lector: solo encola
        self._pcm.append(data)

    async def _infer(self, audio: np.ndarray, language: str | None, prompt: str | None) -> Hypothesis:
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype(np.int16).tobytes()
        resp = await asyncio.to_thread(
            self.client.request,
            {"stream_id": self.stream_id, "audio": pcm, "language": language, "prompt": prompt},
        )
        return Hypothesis(
            words=[Word.from_list(w) for w in resp["words"]],
            language=resp.get("language"),
            inference_ms=resp.get("inference_ms", 0.0),
            dropped_segments=resp.get("dropped_segments", 0),
        )

    def _drain_pcm(self) -> None:
        if not self._pcm:
            return
        chunks = [self._odd]
        while self._pcm:
            chunks.append(self._pcm.popleft())
        raw = b"".join(chunks)
        usable = len(raw) - (len(raw) % 2)
        self._odd = raw[usable:]
        if usable:
            self.tr.feed(np.frombuffer(raw[:usable], dtype=np.int16).astype(np.float32) / 32768.0)
            self._arrivals.append((self.tr.now, time.time()))

    def wall_for(self, t: float) -> float:
        """Hora real a la que llegó el audio del instante `t` (reloj de stream). Si ffmpeg recibe varios
        segmentos HLS de golpe, el reloj de audio se adelanta al real: la hora de llegada es la verdad."""
        for t_end, arrived in self._arrivals:
            if t_end >= t:
                return arrived
        return time.time()

    async def _processor(self) -> None:
        """Bucle de transcripción: alimenta el VAD, controla el retraso y publica segmentos."""
        last_metrics = 0.0
        while not self.stopping:
            self._drain_pcm()
            lag = self.tr.lag_s()
            if lag > self.s.lag_drop_s:
                dropped = self.tr.drop_backlog(keep_s=5.0)
                self.send({"t": "gap", "reason": "overload", "gap_ms": int(dropped * 1000), "session": self.session})
            self.tr.step_s = self.s.step_s * (2 if lag > self.s.lag_slow_s else 1)
            try:
                for seg in await self.tr.step():
                    self._publish(seg)
                self._infer_errors = 0
            except Exception as exc:  # noqa: BLE001 (inferencia caída: se reintenta)
                self._infer_errors += 1
                if self._infer_errors in (1, 10) or self._infer_errors % 60 == 0:
                    self.send({"t": "log", "level": "warn", "msg": f"inferencia: {exc}"})
                await asyncio.sleep(1.0)
            now = time.monotonic()
            if now - last_metrics > 5:
                last_metrics = now
                self.send({
                    "t": "metrics", "lag_s": round(lag, 2), "step_s": self.tr.step_s,
                    "infer_ms": round(self.tr.last_infer_ms, 1), "language": self.tr.language,
                    "bytes": self._pipeline.bytes_read if self._pipeline else 0,
                    "dropped_hallucinations": self.tr.dropped_hallucinations,
                })
            await asyncio.sleep(0.1)

    def _publish(self, seg: Segment) -> None:
        wall_s, wall_e = self.wall_for(seg.start), self.wall_for(seg.end)
        self.send({
            "t": seg.kind, "id": seg.id, "text": seg.text, "lang": seg.language,
            "audio": [round(seg.start, 3), round(seg.end, 3)], "wall": [iso(wall_s), iso(wall_e)],
            "words": [w.to_list() for w in seg.words] if seg.kind == "final" else None,
            "confidence": round(seg.confidence, 3), "truncated": seg.truncated, "session": self.session,
            "latency_ms": {"pipeline": int((time.time() - wall_e) * 1000), "inference": int(seg.inference_ms)},
        })

    async def _flush(self) -> None:
        """Cierre de sesión: confirma lo pendiente como `truncated` (el audio ya recibido no se pierde)."""
        self._drain_pcm()
        self.tr.close_utterance(truncated=True)
        for _ in range(3):
            try:
                for seg in await self.tr.step(force=True):
                    self._publish(seg)
                return
            except Exception:  # noqa: BLE001
                await asyncio.sleep(1.0)

    # ------------------------------------------------------------------ ingesta + reconexión

    async def run(self) -> None:
        self.loop = asyncio.get_running_loop()
        self._stop_event = asyncio.Event()
        threading.Thread(target=self._command_reader, daemon=True).start()
        processor = asyncio.create_task(self._processor())

        attempt = 0
        resolvers = ["direct"] if is_direct(self.url) else ["streamlink", "yt-dlp", "direct"]
        resolver_idx = 0
        while not self.stopping:
            resolver = resolvers[resolver_idx % len(resolvers)]
            self.set_state("connecting", attempt=attempt, resolver=resolver)
            outcome, info, live_for = await self._run_session(resolver)
            await self._flush()
            if self.stopping:
                break

            if live_for >= self.s.healthy_reset_s:
                attempt = 0
            if info and info.offline:
                self.set_state("offline", reason=info.reason, next_retry_ms=int(self.s.offline_poll_s * 1000), resolver=resolver)
                await self._sleep(self.s.offline_poll_s)
                continue
            if outcome == "exit" and info and info.code == 0 and live_for > 0:
                self.set_state("ended", reason="el stream terminó", next_retry_ms=int(self.s.offline_poll_s * 1000))
                await self._sleep(self.s.offline_poll_s)
                continue
            if info and resolver == "streamlink" and "no plugin can handle" in info.reason.lower():
                resolver_idx += 1  # streamlink no soporta el sitio → yt-dlp
            elif live_for == 0 and len(resolvers) > 1 and attempt % 2 == 1:
                resolver_idx += 1  # alterna resolvers si nunca llegamos a recibir audio

            delay = min(self.s.backoff_max_s, 2.0**attempt) * random.uniform(0.8, 1.2)
            attempt += 1
            reason = info.reason if info else outcome
            self.set_state("backoff", reason=reason, attempt=attempt, next_retry_ms=int(delay * 1000), resolver=resolver)
            await self._sleep(delay)

        self.stopping = True
        processor.cancel()
        self.set_state("stopped")
        self.client.close()

    async def _sleep(self, seconds: float) -> None:
        try:
            await asyncio.wait_for(self._stop_event.wait(), timeout=seconds)
        except asyncio.TimeoutError:
            pass

    async def _run_session(self, resolver: str) -> tuple[str, PipelineExit | None, float]:
        """Devuelve (outcome, info, segundos en vivo). outcome: exit | stalled | connect_timeout | stopped."""
        pipe = IngestPipeline(self.url, resolver, self._on_pcm)
        self._pipeline = pipe
        try:
            await asyncio.to_thread(pipe.start)
        except FileNotFoundError as exc:
            return "exit", PipelineExit(None, f"no se encontró el ejecutable: {exc}", False), 0.0

        started = time.monotonic()
        live = False
        stalled = False
        live_at = 0.0
        while True:
            if self.stopping:
                await asyncio.to_thread(pipe.stop)
                return "stopped", None, (time.monotonic() - live_at) if live else 0.0
            info = pipe.poll()
            if info is not None:
                if not live and pipe.bytes_read > 0:
                    live, live_at = True, time.monotonic()  # se cerró justo tras recibir algo
                return "exit", info, (time.monotonic() - live_at) if live else 0.0

            now = time.monotonic()
            if not live:
                if pipe.bytes_read > 0:
                    live, live_at = True, now
                    self.session += 1
                    self.tr.set_clock(time.time() - self.registered_at)
                    gap_ms = int((time.time() - self._last_live_end) * 1000) if self._last_live_end else None
                    self.set_state("live", resolver=resolver, gap_ms=gap_ms)
                elif now - started > self.s.connect_timeout_s:
                    await asyncio.to_thread(pipe.stop)
                    return "connect_timeout", PipelineExit(None, f"sin audio tras {self.s.connect_timeout_s:.0f} s", False), 0.0
            else:
                self._last_live_end = time.time()
                silent = now - pipe.last_data_at
                if silent > self.s.stall_kill_s:
                    await asyncio.to_thread(pipe.stop)
                    return "stalled", PipelineExit(None, f"sin datos durante {silent:.0f} s", False), now - live_at
                if silent > self.s.stall_warn_s and not stalled:
                    stalled = True
                    self.set_state("stalled", reason=f"sin datos durante {silent:.0f} s")
                elif stalled and silent < 1.0:
                    stalled = False
                    self.set_state("live", resolver=resolver)
            await asyncio.sleep(0.25)
