"""Política de streaming con VAD por energía y un motor simulado que "oye" una línea de tiempo de palabras."""

from __future__ import annotations

import asyncio

import numpy as np

from swarm_listen.config import Settings
from swarm_listen.engine import Hypothesis, Word
from swarm_listen.policy import SR, StreamingTranscriber
from swarm_listen.textutil import norm_words
from swarm_listen.vad import EnergyVad


def build(sentences: list[tuple[str, float, float]], start: float = 0.5):
    """sentences: (texto, duración_voz_s, pausa_s) → (audio, timeline de palabras con tiempos absolutos)."""
    audio, timeline, t = [np.zeros(int(start * SR), np.float32)], [], start
    for text, dur, pause in sentences:
        words = text.split()
        per = dur / len(words)
        for i, w in enumerate(words):
            timeline.append(Word(t + i * per, t + (i + 1) * per - 0.02, w, 0.9))
        n = int(dur * SR)
        audio.append((0.3 * np.sin(2 * np.pi * 220 * np.arange(n) / SR)).astype(np.float32))
        audio.append(np.zeros(int(pause * SR), np.float32))
        t += dur + pause
    return np.concatenate(audio), timeline


def make(timeline: list[Word], **overrides):
    settings = Settings(**overrides)
    calls = []
    tr: StreamingTranscriber

    async def infer(audio, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio) / SR
        words = []
        for w in timeline:
            if w.start >= t0 - 0.05 and w.start < t1:
                if w.end > t1 - 0.25:  # palabra cortada al final de la ventana → texto inestable
                    words.append(Word(w.start - t0, t1 - t0, w.text[: max(1, len(w.text) // 2)], 0.4))
                else:
                    words.append(w.shifted(-t0))
        calls.append((t0, t1))
        return Hypothesis(words=words, language="es", inference_ms=5)

    tr = StreamingTranscriber(settings, infer, EnergyVad(), language="es")
    return tr, calls


def run(tr: StreamingTranscriber, audio: np.ndarray, chunk_s: float = 0.1, step_every: int = 10):
    segs = []

    async def go():
        n = int(chunk_s * SR)
        for i in range(0, len(audio), n):
            tr.feed(audio[i : i + n])
            if (i // n) % step_every == 0:
                segs.extend(await tr.step())
        tr.close_utterance()
        segs.extend(await tr.step(force=True))

    asyncio.run(go())
    return segs


SCRIPT = [
    ("Buenas tardes a todos y bienvenidos al directo.", 3.0, 0.8),
    ("La fecha se mueve al jueves por la tarde.", 2.6, 1.2),
    ("Empieza a las seis, hora de Madrid.", 2.2, 1.0),
]


def test_finales_reproducen_el_texto_y_parciales_comparten_id():
    audio, timeline = build(SCRIPT)
    tr, calls = make(timeline)
    segs = run(tr, audio)
    finals = [s for s in segs if s.kind == "final"]
    partials = [s for s in segs if s.kind == "partial"]

    assert [f.text for f in finals] == [s[0] for s in SCRIPT]
    assert len(partials) >= 3, "debe haber parciales mientras se habla"
    final_ids = {f.id for f in finals}
    assert {p.id for p in partials} <= final_ids, "cada parcial acaba en un final con el mismo id"
    assert len(final_ids) == len(finals)
    # tiempos coherentes y crecientes
    assert all(a.end <= b.start + 0.01 for a, b in zip(finals, finals[1:]))
    assert len(calls) >= 6, "re-transcribe en cada step mientras dura la utterance"


def test_frase_larga_sin_pausa_se_confirma_y_recorta_el_buffer():
    long_text = " ".join(f"palabra{i}" for i in range(60)) + "."
    audio, timeline = build([(long_text, 24.0, 1.0)])
    tr, calls = make(timeline, max_buffer_s=8.0, max_words_without_punct=20)
    segs = run(tr, audio)
    finals = [s for s in segs if s.kind == "final"]
    assert norm_words(" ".join(f.text for f in finals)) == norm_words(long_text)
    assert len(finals) >= 3, "emite finales antes de que termine la frase"
    assert max(t1 - t0 for t0, t1 in calls) <= 8.0 + 1.5, "el buffer nunca supera max_buffer_s (+1 step)"


def test_reconexion_deduplica_el_audio_repetido():
    audio1, tl1 = build(SCRIPT[:2])
    tr, _ = make(tl1)
    first = [s for s in run(tr, audio1) if s.kind == "final"]
    assert [f.text for f in first] == [SCRIPT[0][0], SCRIPT[1][0]]

    # Nueva sesión: el HLS repite la última frase y luego sigue.
    t = tr.now + 3.0
    tr.set_clock(t)
    audio2, tl2 = build([SCRIPT[1], SCRIPT[2]], start=0.3)
    tl2 = [w.shifted(t) for w in tl2]
    tr2_timeline = tl1 + tl2

    async def infer(audio, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio) / SR
        return Hypothesis(
            words=[w.shifted(-t0) for w in tr2_timeline if t0 - 0.05 <= w.start and w.end <= t1], language="es"
        )

    tr.infer = infer
    second = [s for s in run(tr, audio2) if s.kind == "final"]
    assert [f.text for f in second] == [SCRIPT[2][0]], "la frase repetida se descarta"


def test_alucinaciones_conocidas_no_se_publican():
    audio, timeline = build([("Subtítulos realizados por la comunidad de Amara.org", 3.0, 1.0), SCRIPT[0]])
    tr, _ = make(timeline)
    finals = [s for s in run(tr, audio) if s.kind == "final"]
    assert [f.text for f in finals] == [SCRIPT[0][0]]
    assert tr.dropped_hallucinations == 1


def test_sobrecarga_descarta_backlog():
    audio, timeline = build(SCRIPT * 3)
    tr, _ = make(timeline)
    tr.feed(audio)  # 30 s de audio sin procesar
    assert tr.lag_s() > 15
    dropped = tr.drop_backlog(keep_s=5.0)
    assert dropped > 10
    assert tr.lag_s() <= 5.0 + 0.1


def test_puntuacion_tardia_se_aplica_a_lo_confirmado():
    """Como Whisper: el punto final solo aparece cuando la ventana incluye la pausa posterior."""
    audio, timeline = build(SCRIPT)
    tr: StreamingTranscriber
    settings = Settings()

    async def infer(audio_, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio_) / SR
        out = []
        for w in timeline:
            if t0 - 0.05 <= w.start and w.end <= t1:
                text = w.text
                if t1 - w.end < 0.4:  # todavía no "ve" la pausa → sin puntuación ni mayúscula decidida
                    text = text.rstrip(".,?!").lower()
                out.append(Word(w.start - t0, w.end - t0, text, 0.9))
        return Hypothesis(words=out, language="es")

    tr = StreamingTranscriber(settings, infer, EnergyVad(), language="es")
    finals = [s for s in run(tr, audio) if s.kind == "final"]
    assert [f.text for f in finals] == [s[0] for s in SCRIPT]


def test_fragmento_al_conectar_se_descarta():
    """Al unirse al directo a mitad de palabra, el trozo inicial no debe convertirse en una palabra inventada."""
    audio, timeline = build([("jueves.", 0.3, 0.8), SCRIPT[0]], start=0.0)
    tr, _ = make(timeline)
    tr.set_clock(0.0)
    finals = [s for s in run(tr, audio) if s.kind == "final"]
    assert [f.text for f in finals] == [SCRIPT[0][0]]
    assert tr.dropped_fragments == 1


def test_timestamps_inestables_no_pierden_palabras():
    """Whisper mueve las marcas de tiempo entre pasadas (±0.2 s): no debe perderse ni duplicarse ninguna palabra."""
    import random

    long_script = [
        ("Dos ya están corregidos y el tercero se resolverá mañana por la mañana.", 4.0, 1.0),
        ("La fecha prevista era el martes, pero se mueve al jueves por la tarde.", 4.0, 0.9),
        ("Ahora respondo algunas preguntas del chat.", 2.2, 1.0),
    ]
    audio, timeline = build(long_script)
    rng = random.Random(7)
    tr: StreamingTranscriber

    async def infer(audio_, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio_) / SR
        out = []
        for w in timeline:
            if t0 - 0.05 <= w.start and w.end <= t1:
                j = rng.uniform(-0.2, 0.2)
                out.append(Word(max(0.0, w.start - t0 + j), max(0.01, w.end - t0 + j), w.text, 0.9))
        return Hypothesis(words=out, language="es")

    for _ in range(5):  # varias semillas de jitter
        tr = StreamingTranscriber(Settings(), infer, EnergyVad(), language="es")
        finals = [s for s in run(tr, audio) if s.kind == "final"]
        assert [f.text for f in finals] == [s[0] for s in long_script]


def test_hipotesis_final_reescribe_el_principio_sin_perder_palabras():
    """Caso real: la última pasada omite 'Empieza a las' y coloca '6' encima de lo ya confirmado."""
    sentence = ("Empieza a las 6 de la tarde hora de Madrid.", 2.3, 1.0)
    audio, timeline = build([SCRIPT[0], sentence])
    target_start = timeline[len(SCRIPT[0][0].split())].start
    tr: StreamingTranscriber
    calls = {"n": 0}

    async def infer(audio_, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio_) / SR
        words = [w for w in timeline if t0 - 0.05 <= w.start and w.end <= t1]
        if t0 >= target_start - 0.4 and t1 - t0 > 2.6:  # pasada final de la 2.ª frase
            calls["n"] += 1
            words = [w for w in words if w.text not in ("Empieza", "a", "las")]
            words[0] = Word(t0, words[0].end, words[0].text, 0.8)  # '6' arrastrado al inicio del buffer
        return Hypothesis(words=[w.shifted(-t0) for w in words], language="es")

    tr = StreamingTranscriber(Settings(), infer, EnergyVad(), language="es")
    finals = [s for s in run(tr, audio) if s.kind == "final"]
    assert calls["n"] >= 1
    assert [f.text for f in finals] == [SCRIPT[0][0], sentence[0]]


def test_prompt_no_incluye_texto_del_audio_en_curso():
    audio, timeline = build(SCRIPT)
    seen: list[tuple[float, str | None]] = []
    tr: StreamingTranscriber

    async def infer(audio_, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio_) / SR
        seen.append((t0, prompt))
        return Hypothesis(words=[w.shifted(-t0) for w in timeline if t0 - 0.05 <= w.start and w.end <= t1], language="es")

    tr = StreamingTranscriber(Settings(), infer, EnergyVad(), language="es")
    run(tr, audio)
    from collections import Counter

    counts = Counter(w.text for w in timeline)
    words_by_text = {w.text: w for w in timeline if counts[w.text] == 1}
    for t0, prompt in seen:
        for token in (prompt or "").split():
            w = words_by_text.get(token)
            if w is not None and token not in ("Hola,", "buenas", "tardes.", "¿Qué", "tal", "estáis?", "Bien,", "gracias."):
                assert w.end <= t0 + 0.05, f"'{token}' está dentro del buffer que empieza en {t0:.2f}"
    assert any(p and "directo." in p for _, p in seen), "el historial previo sí entra en el prompt"


def test_variante_de_escritura_no_se_duplica():
    """Se confirmó 'seis' y la pasada final dice '6': debe quedar una sola."""
    sentence = ("Empieza a las seis de la tarde, hora de Madrid.", 2.6, 1.0)
    audio, timeline = build([sentence])
    tr: StreamingTranscriber

    async def infer(audio_, language, prompt):
        t0 = tr.infer_t0
        t1 = t0 + len(audio_) / SR
        words = [w for w in timeline if t0 - 0.05 <= w.start and w.end <= t1]
        if t1 - t0 > 2.8:  # pasada final
            words = [Word(w.start, w.end, "6" if w.text == "seis" else w.text, w.prob) for w in words]
        return Hypothesis(words=[w.shifted(-t0) for w in words], language="es")

    tr = StreamingTranscriber(Settings(), infer, EnergyVad(), language="es")
    finals = [s for s in run(tr, audio) if s.kind == "final"]
    assert len(finals) == 1
    assert norm_words(finals[0].text) in (norm_words(sentence[0]), norm_words(sentence[0].replace("seis", "6")))
