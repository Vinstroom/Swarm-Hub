"""Fase A: benchmark de faster-whisper en la GPU local.

    uv run python dev/bench.py [--model large-v3-turbo] [--compute float16]

Mide: carga del modelo, VRAM, WER sobre el audio de prueba y latencia de inferencia por tamaño de ventana
(lo que hace el worker en cada step).
"""

from __future__ import annotations

import argparse
import statistics
import subprocess
import time
import wave
from pathlib import Path

import numpy as np

from swarm_listen.cuda_dlls import register_cuda_dlls
from swarm_listen.textutil import wer

ROOT = Path(__file__).resolve().parents[1]


def vram_mb() -> int:
    out = subprocess.run(
        ["nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits"], capture_output=True, text=True
    ).stdout
    return int(out.strip().splitlines()[0])


def load_wav(path: Path) -> np.ndarray:
    with wave.open(str(path)) as w:
        assert w.getframerate() == 16000 and w.getnchannels() == 1
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--compute", default="float16")
    ap.add_argument("--beam", type=int, default=1)
    args = ap.parse_args()

    register_cuda_dlls()
    from faster_whisper import WhisperModel

    audio = load_wav(ROOT / "data" / "test-audio" / "es_script.wav")
    reference = (ROOT / "data" / "test-audio" / "es_script.txt").read_text(encoding="utf-8")

    base_vram = vram_mb()
    t = time.perf_counter()
    model = WhisperModel(args.model, device="cuda", compute_type=args.compute)
    print(f"modelo {args.model} {args.compute}: carga {time.perf_counter() - t:.1f} s, VRAM +{vram_mb() - base_vram} MB")

    def run(chunk: np.ndarray, words: bool = True) -> tuple[str, float]:
        t0 = time.perf_counter()
        segs, _ = model.transcribe(
            chunk, language="es", beam_size=args.beam, word_timestamps=words,
            condition_on_previous_text=False, vad_filter=False,
        )
        text = " ".join(s.text.strip() for s in segs)
        return text, time.perf_counter() - t0

    run(audio[: 16000 * 5])  # calentamiento (kernels CUDA)

    text, dt = run(audio)
    print(f"\narchivo completo ({len(audio) / 16000:.0f} s): {dt:.2f} s → RTF {dt / (len(audio) / 16000):.3f}")
    print(f"WER: {wer(reference, text) * 100:.1f} %")
    print(f"hipótesis: {text[:300]}…")

    print("\nlatencia por ventana (word_timestamps=True, 8 repeticiones):")
    results = {}
    for win in (2, 5, 10, 15):
        times = []
        for i in range(8):
            start = int((3 + i * 2.3) * 16000) % (len(audio) - win * 16000)
            times.append(run(audio[start : start + win * 16000])[1])
        p50, p95 = statistics.median(times), sorted(times)[int(0.95 * (len(times) - 1))]
        results[win] = p50
        print(f"  {win:>2} s → p50 {p50 * 1000:6.0f} ms   p95 {p95 * 1000:6.0f} ms")

    # Capacidad: cada stream pide ~1 inferencia/step sobre una ventana media de ~8 s.
    avg = (results[5] + results[10]) / 2
    print(f"\ncapacidad estimada con step=1 s: ~{int(0.8 / avg)} streams en paralelo (80 % de ocupación de GPU)")
    print(f"VRAM total en uso: {vram_mb()} MB")


if __name__ == "__main__":
    main()
