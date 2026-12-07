"""Motores STT. El resto del servicio solo ve `SttEngine.transcribe` → `Hypothesis`."""

from __future__ import annotations

import time
from dataclasses import dataclass, field
from typing import Protocol

import numpy as np


@dataclass
class Word:
    start: float  # segundos (relativos al audio recibido por el motor, o absolutos tras ajustar)
    end: float
    text: str  # con puntuación, sin espacios alrededor
    prob: float = 1.0

    def shifted(self, offset: float) -> "Word":
        return Word(self.start + offset, self.end + offset, self.text, self.prob)

    def to_list(self) -> list:
        return [round(self.start, 3), round(self.end, 3), self.text, round(self.prob, 3)]

    @staticmethod
    def from_list(v: list) -> "Word":
        return Word(float(v[0]), float(v[1]), str(v[2]), float(v[3]))


@dataclass
class Hypothesis:
    words: list[Word]
    language: str | None
    inference_ms: float = 0.0
    dropped_segments: int = 0
    meta: dict = field(default_factory=dict)


class SttEngine(Protocol):
    name: str
    model: str

    def transcribe(self, audio: np.ndarray, language: str | None, prompt: str | None) -> Hypothesis: ...


class FasterWhisperEngine:
    """faster-whisper (CTranslate2). Filtra segmentos con señales típicas de alucinación."""

    name = "faster-whisper"

    def __init__(self, model: str, device: str, compute_type: str, beam_size: int = 1) -> None:
        from .cuda_dlls import register_cuda_dlls

        register_cuda_dlls()
        from faster_whisper import WhisperModel

        self.model = model
        self.beam_size = beam_size
        self._m = WhisperModel(model, device=device, compute_type=compute_type)
        # calentamiento: compila kernels CUDA antes de la primera petición real
        self.transcribe(np.zeros(16000, dtype=np.float32), "es", None)

    def transcribe(self, audio: np.ndarray, language: str | None, prompt: str | None) -> Hypothesis:
        t0 = time.perf_counter()
        segments, info = self._m.transcribe(
            audio,
            language=language,
            beam_size=self.beam_size,
            word_timestamps=True,
            condition_on_previous_text=False,
            initial_prompt=prompt or None,
            vad_filter=False,  # el VAD lo hace el worker
            temperature=0.0,
        )
        words: list[Word] = []
        dropped = 0
        for seg in segments:
            hallucination = (seg.no_speech_prob > 0.6 and seg.avg_logprob < -1.0) or seg.compression_ratio > 2.4
            if hallucination:
                dropped += 1
                continue
            for w in seg.words or []:
                text = w.word.strip()
                if text:
                    words.append(Word(float(w.start), float(w.end), text, float(w.probability)))
        return Hypothesis(
            words=words,
            language=info.language,
            inference_ms=(time.perf_counter() - t0) * 1000,
            dropped_segments=dropped,
        )


def create_engine(settings) -> SttEngine:
    if settings.engine == "faster-whisper":
        return FasterWhisperEngine(settings.model, settings.device, settings.compute_type, settings.beam_size)
    raise ValueError(f"Motor STT desconocido: {settings.engine}")
