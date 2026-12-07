"""Genera audio de prueba en español con Piper (TTS local) y su transcripción de referencia.

    uv run python dev/make_audio.py            → data/test-audio/es_script.wav (+ .txt)

El monólogo alterna frases con pausas de distinta duración para ejercitar el VAD y el corte de frases.
"""

from __future__ import annotations

import subprocess
import sys
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "data" / "test-audio"
VOICE = "es_ES-davefx-medium"

SCRIPT = [
    ("Buenas tardes a todos y bienvenidos a la transmisión en directo de hoy.", 0.6),
    ("Vamos a revisar el lanzamiento de la nueva versión de la plataforma.", 0.4),
    ("La fecha prevista era el martes, pero se mueve al jueves por la tarde.", 1.2),
    ("El equipo de calidad encontró tres errores críticos en el proceso de pago.", 0.5),
    ("Dos ya están corregidos y el tercero se resolverá mañana por la mañana.", 1.5),
    ("Ahora respondo algunas preguntas del chat.", 0.8),
    ("María pregunta a qué hora empieza la demostración del jueves.", 0.3),
    ("Empieza a las seis de la tarde, hora de Madrid.", 2.0),
    ("Javier quiere saber si habrá descuentos para los usuarios actuales.", 0.4),
    ("Sí, durante la primera semana tendrán un veinte por ciento de descuento.", 1.0),
    ("Por último, recordad que la grabación estará disponible en el canal.", 0.5),
    ("Muchas gracias por acompañarnos y nos vemos el jueves.", 1.5),
]


def main() -> None:
    try:
        from piper_tts import PiperVoice  # dependencia de desarrollo (piper-tts >= 1.9)
    except ImportError:
        from piper import PiperVoice

    OUT.mkdir(parents=True, exist_ok=True)
    voice_dir = ROOT / "data" / "piper"
    model = voice_dir / f"{VOICE}.onnx"
    if not model.exists():
        voice_dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [sys.executable, "-m", "piper.download_voices", VOICE, "--data-dir", str(voice_dir)],
            check=True,
        )
    voice = PiperVoice.load(str(model))
    rate = voice.config.sample_rate

    raw = OUT / "es_script_raw.wav"
    with wave.open(str(raw), "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(b"\x00\x00" * int(rate * 1.0))
        for text, pause in SCRIPT:
            for chunk in voice.synthesize(text):
                wav.writeframes(chunk.audio_int16_bytes)
            wav.writeframes(b"\x00\x00" * int(rate * pause))

    final = OUT / "es_script.wav"
    subprocess.run(
        ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", str(raw), "-ac", "1", "-ar", "16000", str(final)],
        check=True,
    )
    raw.unlink()
    (OUT / "es_script.txt").write_text(" ".join(t for t, _ in SCRIPT), encoding="utf-8")
    with wave.open(str(final)) as w:
        print(f"{final}  {w.getnframes() / w.getframerate():.1f} s")


if __name__ == "__main__":
    main()
