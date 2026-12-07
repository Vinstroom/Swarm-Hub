"""Silero VAD v6 en streaming (ONNX, CPU). Usa el modelo que ya trae faster-whisper."""

from __future__ import annotations

from pathlib import Path

import numpy as np

FRAME = 512  # 32 ms a 16 kHz
CONTEXT = 64


class StreamingVad:
    def __init__(self) -> None:
        import faster_whisper
        import onnxruntime

        path = Path(faster_whisper.__file__).parent / "assets" / "silero_vad_v6.onnx"
        opts = onnxruntime.SessionOptions()
        opts.inter_op_num_threads = 1
        opts.intra_op_num_threads = 1
        opts.log_severity_level = 4
        self._session = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"], sess_options=opts)
        self.reset()

    def reset(self) -> None:
        self._h = np.zeros((1, 1, 128), dtype=np.float32)
        self._c = np.zeros((1, 1, 128), dtype=np.float32)
        self._context = np.zeros(CONTEXT, dtype=np.float32)

    def __call__(self, frame: np.ndarray) -> float:
        """Probabilidad de voz de una trama de 512 muestras float32."""
        x = np.concatenate([self._context, frame]).reshape(1, FRAME + CONTEXT).astype(np.float32)
        out, self._h, self._c = self._session.run(None, {"input": x, "h": self._h, "c": self._c})
        self._context = frame[-CONTEXT:].copy()
        return float(np.asarray(out).reshape(-1)[0])


class EnergyVad:
    """VAD trivial por energía. Solo para tests (determinista, sin modelo)."""

    def __init__(self, threshold: float = 0.01) -> None:
        self.threshold = threshold

    def reset(self) -> None:
        pass

    def __call__(self, frame: np.ndarray) -> float:
        return 1.0 if float(np.sqrt(np.mean(frame**2))) > self.threshold else 0.0
