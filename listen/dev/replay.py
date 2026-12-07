"""Reproduce un WAV a través de la política de streaming con el modelo real (sin servicio) y mide el WER.

    uv run python dev/replay.py [--wav data/test-audio/es_script.wav] [--trace "resolverá"]

Sirve para ajustar parámetros (step, max_buffer, silencio) y depurar pérdidas de palabras.
"""

from __future__ import annotations

import argparse
import asyncio
import sys
import wave
from pathlib import Path

import numpy as np

from swarm_listen.config import load_settings
from swarm_listen.engine import create_engine
from swarm_listen.policy import SR, StreamingTranscriber
from swarm_listen.textutil import norm_word, wer
from swarm_listen.vad import StreamingVad

ROOT = Path(__file__).resolve().parents[1]


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser()
    ap.add_argument("--wav", type=Path, default=ROOT / "data" / "test-audio" / "es_script.wav")
    ap.add_argument("--trace", default=None, help="muestra las hipótesis que contienen esta palabra")
    ap.add_argument("--chunk-ms", type=int, default=100)
    args = ap.parse_args()

    settings = load_settings()
    engine = create_engine(settings)
    with wave.open(str(args.wav)) as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
    ref_path = args.wav.with_suffix(".txt")

    tr: StreamingTranscriber
    trace = norm_word(args.trace) if args.trace else None

    async def infer(a, language, prompt):
        hyp = engine.transcribe(a, language, prompt)
        if trace and any(norm_word(x.text) == trace for x in hyp.words):
            t0 = tr.infer_t0
            print(f"  hyp[{t0:6.2f}+{len(a) / SR:5.2f}s] committed_end={tr._current.committed_end if tr._current else -1:6.2f} | "
                  + " ".join(f"{x.text}@{t0 + x.start:.2f}-{t0 + x.end:.2f}" for x in hyp.words))
        return hyp

    tr = StreamingTranscriber(settings, infer, StreamingVad(), settings.default_language)

    async def go():
        finals = []
        n = int(SR * args.chunk_ms / 1000)
        for i in range(0, len(audio), n):
            tr.feed(audio[i : i + n])
            for seg in await tr.step():
                if seg.kind == "final":
                    finals.append(seg)
                    print(f"FINAL [{seg.start:6.2f}-{seg.end:6.2f}] {seg.text}")
        tr.close_utterance()
        for seg in await tr.step(force=True):
            if seg.kind == "final":
                finals.append(seg)
                print(f"FINAL [{seg.start:6.2f}-{seg.end:6.2f}] {seg.text}")
        return finals

    finals = asyncio.run(go())
    if ref_path.exists():
        print(f"\nWER streaming: {wer(ref_path.read_text(encoding='utf-8'), ' '.join(f.text for f in finals)) * 100:.1f} %")


if __name__ == "__main__":
    main()
