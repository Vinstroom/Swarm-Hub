"""Transcripción continua sobre audio en vivo: VAD → utterances → LocalAgreement-2 → parciales y finales.

Tiempo: todo en segundos de *reloj de stream* (monótono entre reconexiones). La conversión a hora wall la
hace el worker.

- Mientras alguien habla, cada `step_s` se re-transcribe la utterance en curso (≤ `max_buffer_s`).
- Las palabras en las que coinciden las dos últimas hipótesis se **confirman** (LocalAgreement-2).
- Lo confirmado se emite como `final` por frases (al encontrar . ? ! …), y lo demás como `partial`.
- Al detectar `min_silence_ms` de silencio, la utterance se cierra: se transcribe una última vez y se confirma todo.
"""

from __future__ import annotations

import re
import time
from difflib import SequenceMatcher
from collections import deque
from dataclasses import dataclass, field
from typing import Awaitable, Callable

import numpy as np

from .engine import Hypothesis, Word
from .textutil import norm_word, norm_words, overlap_len
from .vad import FRAME

SR = 16000
STYLE_SEED = {
    "es": "Hola, buenas tardes. ¿Qué tal estáis? Bien, gracias.",
    "en": "Hello, good afternoon. How are you? Fine, thanks.",
}
SENTENCE_END = re.compile(r"[.?!…]+[\"')\]]*$")

InferFn = Callable[[np.ndarray, str | None, str | None], Awaitable[Hypothesis]]


@dataclass
class Segment:
    """Lo que se publica: `partial` (puede cambiar) o `final` (estable). Comparten `id`."""

    kind: str  # 'partial' | 'final'
    id: str
    text: str
    start: float
    end: float
    words: list[Word]
    language: str | None
    confidence: float
    truncated: bool = False
    inference_ms: float = 0.0


@dataclass
class Utterance:
    t0: float
    chunks: list[np.ndarray] = field(default_factory=list)
    samples: int = 0
    closed: bool = False
    prev_hyp: list[Word] = field(default_factory=list)  # hipótesis sin confirmar (tiempos absolutos)
    committed_end: float = 0.0  # fin (absoluto) de la última palabra confirmada
    audio_at_last_infer: int = 0
    speech_samples: int = 0
    committed_norm: list[str] = field(default_factory=list)  # palabras confirmadas de esta utterance
    joined_mid: bool = False  # ya había voz en la primera trama de la sesión (fragmento cortado)

    def append(self, frame: np.ndarray) -> None:
        self.chunks.append(frame)
        self.samples += len(frame)

    @property
    def end(self) -> float:
        return self.t0 + self.samples / SR

    def audio(self) -> np.ndarray:
        if len(self.chunks) > 1:
            self.chunks = [np.concatenate(self.chunks)]
        return self.chunks[0] if self.chunks else np.zeros(0, dtype=np.float32)

    def trim_to(self, t: float) -> None:
        """Descarta el audio anterior a `t` (absoluto)."""
        cut = int(round((t - self.t0) * SR))
        if cut <= 0:
            return
        a = self.audio()[cut:]
        self.chunks = [a]
        self.samples = len(a)
        self.t0 = t
        self.audio_at_last_infer = max(0, self.audio_at_last_infer - cut)


class StreamingTranscriber:
    def __init__(self, settings, infer: InferFn, vad, language: str | None, id_prefix: str = "seg") -> None:
        self.s = settings
        self.infer = infer
        self.vad = vad
        self.language = None if language in (None, "", "auto") else language
        self.step_s = settings.step_s  # el worker lo sube si la GPU va retrasada
        self.id_prefix = id_prefix

        self._carry = np.zeros(0, dtype=np.float32)
        self._t = 0.0  # reloj de stream del siguiente sample a recibir
        self._preroll: deque[np.ndarray] = deque(maxlen=max(1, int(settings.preroll_ms / 32)))
        self._silence_ms = 0.0
        self._current: Utterance | None = None
        self._closed: deque[Utterance] = deque()

        self._pending: list[Word] = []  # confirmadas, aún no emitidas como final
        self._seg_counter = 0
        self._seg_id: str | None = None
        self._last_partial: str | None = None
        self._final_tail: list[str] = []  # últimas palabras finales normalizadas (prompt + dedupe)
        self._final_text_tail = ""
        self._recent_words: deque[Word] = deque(maxlen=80)  # finales recientes con tiempos (para el prompt)
        self._dedupe_tail: list[str] | None = None
        self._truncate_next = False
        self._blacklist = set(settings.hallucination_blacklist)

        self.last_infer_ms = 0.0
        self.processed_until = 0.0  # reloj de stream hasta donde se ha transcrito
        self.dropped_hallucinations = 0
        self.dropped_fragments = 0
        self._session_start: float | None = None

    # ------------------------------------------------------------------ entrada de audio

    @property
    def now(self) -> float:
        return self._t

    def set_clock(self, t: float) -> None:
        """Nueva sesión (tras reconexión): salta el reloj y prepara la deduplicación."""
        self._t = max(self._t, t)
        self._session_start = self._t
        self._carry = np.zeros(0, dtype=np.float32)
        self._preroll.clear()
        self._silence_ms = 0.0
        self.vad.reset()
        self._dedupe_tail = list(self._final_tail[-12:]) or None
        self.processed_until = max(self.processed_until, self._t)

    def feed(self, samples: np.ndarray) -> None:
        x = np.concatenate([self._carry, samples]) if len(self._carry) else samples
        n = len(x) // FRAME
        for i in range(n):
            self._frame(x[i * FRAME : (i + 1) * FRAME])
        self._carry = x[n * FRAME :].copy()

    def _frame(self, frame: np.ndarray) -> None:
        t_frame = self._t
        self._t += FRAME / SR
        speech = self.vad(frame) >= self.s.vad_threshold
        cur = self._current
        if speech:
            self._silence_ms = 0.0
            if cur is None:
                pre = list(self._preroll)
                cur = Utterance(t0=t_frame - len(pre) * FRAME / SR)
                for p in pre:
                    cur.append(p)
                cur.committed_end = cur.t0
                cur.joined_mid = self._session_start is not None and t_frame - self._session_start < 0.1
                self._preroll.clear()
                self._current = cur
            cur.append(frame)
            cur.speech_samples += len(frame)
        elif cur is not None:
            cur.append(frame)
            self._silence_ms += FRAME / SR * 1000
            if self._silence_ms >= self.s.min_silence_ms:
                self.close_utterance()
        else:
            self._preroll.append(frame)
            if not self._closed:
                self.processed_until = self._t

    def close_utterance(self, truncated: bool = False) -> None:
        if self._current is not None:
            self._current.closed = True
            self._closed.append(self._current)
            self._current = None
            self._silence_ms = 0.0
        if truncated:
            self._truncate_next = True

    # ------------------------------------------------------------------ procesamiento

    def lag_s(self) -> float:
        return max(0.0, self._t - self.processed_until)

    def drop_backlog(self, keep_s: float) -> float:
        """Sobrecarga: descarta utterances antiguas y recorta la actual. Devuelve los segundos descartados."""
        dropped = 0.0
        while len(self._closed) > 1:
            u = self._closed.popleft()
            dropped += u.samples / SR
        cur = self._current
        if cur is not None and cur.samples / SR > keep_s:
            cut_to = cur.end - keep_s
            dropped += cut_to - cur.t0
            cur.prev_hyp = []
            cur.committed_end = cut_to
            cur.trim_to(cut_to)
        self.processed_until = max(self.processed_until, self._t - keep_s)
        return dropped

    async def step(self, force: bool = False) -> list[Segment]:
        """Procesa utterances cerradas y, si toca, la utterance en curso. Devuelve segmentos a publicar."""
        out: list[Segment] = []
        while self._closed:
            u = self._closed.popleft()
            try:
                await self._finalize(u, out)
            except Exception:
                self._closed.appendleft(u)  # se reintenta en el siguiente step
                raise
        cur = self._current
        if cur is not None and cur.samples / SR >= self.s.min_chunk_s:
            new_audio = (cur.samples - cur.audio_at_last_infer) / SR
            if force or new_audio >= self.step_s * 0.99:
                await self._update(cur, out)
        partial = self._partial()
        if partial:
            out.append(partial)
        return out

    async def _run(self, u: Utterance) -> list[Word]:
        audio = u.audio()
        u.audio_at_last_infer = u.samples
        self.infer_t0 = u.t0  # diagnóstico (y usado por los tests para simular el motor)
        hyp = await self.infer(audio, self.language, self._prompt(before=u.t0))
        self.last_infer_ms = hyp.inference_ms
        if self.language is None and hyp.language:
            self.language = hyp.language  # se fija tras la primera detección
        words = [w.shifted(u.t0) for w in hyp.words]
        self._refresh_pending(words)
        return self._new_words(u, words)

    def _refresh_pending(self, words: list[Word]) -> None:
        """Whisper solo pone el punto (y la mayúscula siguiente) cuando ya ve la pausa. Las palabras confirmadas
        pero aún no emitidas adoptan la forma de la hipótesis más reciente si es la misma palabra en el mismo sitio."""
        if not self._pending or not words:
            return
        j = 0
        for i, p in enumerate(self._pending):
            key = norm_word(p.text)
            while j < len(words) and words[j].end < p.start - 0.3:
                j += 1
            if j < len(words) and norm_word(words[j].text) == key and abs(words[j].start - p.start) < 0.4:
                self._pending[i] = Word(p.start, p.end, words[j].text, max(p.prob, words[j].prob))
                j += 1

    def _new_words(self, u: Utterance, words: list[Word]) -> list[Word]:
        """Palabras de la hipótesis posteriores a lo ya confirmado en esta utterance.

        Se alinea por TEXTO: Whisper desplaza las marcas de tiempo hasta ~1 s entre pasadas (sobre todo cuando cambia
        la decodificación del principio), así que un corte por tiempo pierde o duplica palabras. El tiempo solo se usa
        si no hay ningún ancla textual.
        """
        committed = u.committed_norm[-8:]
        if not committed:
            return [w for w in words if w.end > u.committed_end + 0.05]
        hyp = [norm_word(w.text) for w in words]
        horizon = sum(1 for w in words if w.start < u.committed_end + 1.5)  # el ancla no puede estar muy por delante
        blocks = [b for b in SequenceMatcher(None, committed, hyp[:horizon], autojunk=False).get_matching_blocks() if b.size]
        if blocks and blocks[-1].a + blocks[-1].size >= len(committed) - 1:
            cut = blocks[-1].b + blocks[-1].size
            # Palabra confirmada sin pareja tras el ancla: es una variante ("seis" ↔ "6"), no algo nuevo
            unmatched = len(committed) - (blocks[-1].a + blocks[-1].size)
            if unmatched and cut < len(words) and words[cut].start < u.committed_end + 0.3:
                cut += unmatched
            return words[cut:]
        # Sin ancla (la hipótesis reescribió lo confirmado, o el buffer ya se recortó): tiempo con margen amplio
        fresh = [w for w in words if w.end > u.committed_end - 0.8 and w.start > u.committed_end - 1.2]
        if fresh:
            k = overlap_len(committed[-5:], [norm_word(w.text) for w in fresh[:5]], min_words=1)
            fresh = fresh[k:]
        return fresh

    async def _update(self, u: Utterance, out: list[Segment]) -> None:
        hyp = await self._run(u)
        agree = 0
        for a, b in zip(u.prev_hyp, hyp):
            if norm_word(a.text) != norm_word(b.text):
                break
            agree += 1
        if agree:
            self._commit(u, hyp[:agree])
        u.prev_hyp = hyp[agree:]
        self.processed_until = max(self.processed_until, u.end)

        # Buffer demasiado largo sin pausa: forzamos y recortamos
        if u.samples / SR > self.s.max_buffer_s:
            if u.committed_end <= u.t0 + 0.5 and u.prev_hyp:
                self._commit(u, u.prev_hyp)
                u.prev_hyp = []
            u.trim_to(min(u.committed_end, u.end - 1.0))
            u.committed_norm = u.committed_norm[-8:]
        self._emit_sentences(out, flush=False)

    async def _finalize(self, u: Utterance, out: list[Segment]) -> None:
        if u.joined_mid and u.speech_samples / SR < 0.6 and not self._pending:
            # Fragmento del final de una palabra que sonaba al conectar: Whisper lo "completaría" inventando.
            self.dropped_fragments += 1
            self.processed_until = max(self.processed_until, u.end)
            return
        if u.samples / SR >= 0.25:
            hyp = await self._run(u)
            self._commit(u, hyp)
        u.prev_hyp = []
        self.processed_until = max(self.processed_until, u.end)
        self._emit_sentences(out, flush=True)

    def _commit(self, u: Utterance, words: list[Word]) -> None:
        if not words:
            return
        self._pending.extend(words)
        u.committed_norm.extend(norm_word(w.text) for w in words)
        u.committed_end = max(u.committed_end, words[-1].end)

    # ------------------------------------------------------------------ salida

    def _ensure_seg_id(self) -> str:
        if self._seg_id is None:
            self._seg_counter += 1
            self._seg_id = f"{self.id_prefix}_{self._seg_counter:06d}"
        return self._seg_id

    def _emit_sentences(self, out: list[Segment], flush: bool) -> None:
        while self._pending:
            cut = None
            for i, w in enumerate(self._pending):
                if SENTENCE_END.search(w.text):
                    cut = i + 1
                    break
            if cut is None:
                if flush or len(self._pending) >= self.s.max_words_without_punct:
                    cut = len(self._pending)
                else:
                    break
            words, self._pending = self._pending[:cut], self._pending[cut:]
            seg = self._final(words)
            if seg:
                out.append(seg)

    def _final(self, words: list[Word]) -> Segment | None:
        seg_id = self._ensure_seg_id()
        self._seg_id = None
        self._last_partial = None

        # Deduplicación tras reconexión: el borde vivo de HLS puede repetir unos segundos
        if self._dedupe_tail:
            k = overlap_len(self._dedupe_tail, [norm_word(w.text) for w in words], min_words=2)
            self._dedupe_tail = None
            words = words[k:]
            if not words:
                return None

        text = " ".join(w.text for w in words).strip()
        normalized = " ".join(norm_words(text))
        if not normalized or normalized in self._blacklist or "amaraorg" in normalized.replace(" ", ""):
            self.dropped_hallucinations += 1
            return None

        self._final_tail = (self._final_tail + norm_words(text))[-50:]
        self._final_text_tail = (self._final_text_tail + " " + text)[-400:]
        self._recent_words.extend(words)
        truncated = self._truncate_next and not self._pending
        if truncated:
            self._truncate_next = False
        return Segment(
            kind="final",
            id=seg_id,
            text=text,
            start=words[0].start,
            end=words[-1].end,
            words=words,
            language=self.language,
            confidence=float(np.mean([w.prob for w in words])),
            truncated=truncated,
            inference_ms=self.last_infer_ms,
        )

    def _partial(self) -> Segment | None:
        unstable = self._current.prev_hyp if self._current else []
        words = self._pending + unstable
        if not words:
            return None
        text = " ".join(w.text for w in words).strip()
        if text == self._last_partial:
            return None
        self._last_partial = text
        return Segment(
            kind="partial",
            id=self._ensure_seg_id(),
            text=text,
            start=words[0].start,
            end=words[-1].end,
            words=words,
            language=self.language,
            confidence=float(np.mean([w.prob for w in words])),
            inference_ms=self.last_infer_ms,
        )

    def _prompt(self, before: float) -> str | None:
        """Semilla bien puntuada + lo dicho ANTES del audio que se va a transcribir.

        - Whisper imita el estilo del prompt: sin semilla, un historial sin puntuación hace que deje de puntuar.
        - Nunca se incluye texto cuyo audio está dentro del buffer: Whisper lo daría por ya transcrito, se saltaría
          ese tramo y comprimiría el resto al principio (palabras perdidas y timestamps rotos).
        """
        words = [w for w in (*self._recent_words, *self._pending) if w.end <= before + 0.05]
        history = " ".join(w.text for w in words)[-180:]
        seed = STYLE_SEED.get(self.language or "", "")
        return (seed + " " + history).strip() or None


def wall_clock() -> float:
    return time.time()
