# Swarm Listen

Microservicio local que escucha transmisiones en vivo (HLS, RTMP, Twitch, YouTube, Kick…), las transcribe en
tiempo real en la GPU y publica por WebSocket o Redis un **contexto rodante**: transcripción más eventos externos
como chat o logs.

Diseño y decisiones: [`../docs/listen-architecture.md`](../docs/listen-architecture.md).

## Medido en esta máquina (RTX 3090, faster-whisper `large-v3-turbo` fp16)

| | |
|---|---|
| WER en streaming (53 s de voz en español) | **2,3 %** (`dev/replay.py`) |
| Inferencia por ventana de 2 / 5 / 10 / 15 s | 145 / 181 / 218 / 273 ms |
| Latencia de un final (desde que llega el audio) | ~0,2–1,3 s; 2–3 s en los primeros finales tras conectar |
| VRAM | ~2,2 GB, con el modelo cargado una sola vez para todos los streams |
| Streams simultáneos | ~4 con step de 1 s. El step sube solo a 2 s si hay retraso (~8) |

A esto se suma la latencia propia de la plataforma: HLS normal 6–20 s, baja latencia 2–5 s.

## Puesta en marcha

```bash
cd listen
uv sync                       # Python 3.12 + CUDA (cuBLAS/cuDNN como wheels; no hace falta instalar CUDA)
uv run swarm-listen           # → http://127.0.0.1:8791  (la 1.ª vez descarga el modelo, ~1,6 GB)
```

Registrar un stream y verlo en la consola:

```bash
uv run python dev/listen_client.py --url https://www.twitch.tv/<canal>
uv run python dev/listen_client.py --url https://www.youtube.com/watch?v=<id_en_directo> --snapshot
```

## Uso desde otros servicios

```python
import asyncio, json, httpx, websockets

async def main():
    s = httpx.post("http://127.0.0.1:8791/api/v1/streams", json={"url": "https://www.twitch.tv/canal"}).json()
    async with websockets.connect(f"ws://127.0.0.1:8791/ws?streams={s['stream_id']}&types=transcript.final,event") as ws:
        async for raw in ws:
            m = json.loads(raw)
            print(m["seq"], m["type"], m["data"]["text"])

asyncio.run(main())
```

Para inyectar chat o logs en el contexto:

```bash
curl -X POST http://127.0.0.1:8791/api/v1/streams/<id>/events -H 'content-type: application/json' \
  -d '{"source":"chat","author":"maria","text":"¿a qué hora el jueves?"}'
```

Para leer el contexto listo para un LLM: `GET /api/v1/streams/<id>/context?minutes=5&format=text`.

### API

| | |
|---|---|
| `POST /api/v1/streams` | `{url, label?, language?="es"\|"auto", window_s?=300, keep?="pinned"\|"lease", lease_ttl_s?}`. Idempotente por URL: 201 si es nuevo, 200 si ya existía |
| `GET /api/v1/streams[/{id}]` · `DELETE /api/v1/streams/{id}[?purge=true]` | Estado, métricas y detención |
| `POST /api/v1/streams/{id}/lease` | `{ttl_s}`. Con `keep:"lease"`, el worker se detiene cuando no queda ningún lease |
| `POST /api/v1/streams/{id}/events` | Uno o varios `{text, source?, author?, ts?, meta?}` |
| `GET /api/v1/streams/{id}/context` | `minutes`, `format=json\|text`, `sources=stt,chat` |
| `GET /api/v1/streams/{id}/transcript` | Histórico de finales (SQLite) |
| `WS /ws` | `streams=a,b\|*`, `types=…`, `since=N` o `since=a:N,b:M`, `words=1`, `snapshot=1`. Admite `{"op":"subscribe"\|"unsubscribe"\|"inject"\|"ping"}` |
| `GET /api/v1/health` · `GET /metrics` | Salud y métricas en formato Prometheus |

Formato de los mensajes (`transcript.partial`, `transcript.final`, `event`, `context.snapshot`, `stream.status`):
ver la §6 del documento de diseño.

### Redis (opcional)

Con `LISTEN_REDIS_URL=redis://127.0.0.1:6379` (por ejemplo `docker run -p 6379:6379 redis:7`):

- Pub/Sub en `listen:{id}`, con snapshots de contexto en `listen:{id}:context`.
- Histórico duradero en `listen:stream:{id}` (Redis Streams, `XREAD`).
- Inyección de eventos con `PUBLISH listen:{id}:inject '{"source":"chat","text":"…"}'`.

## Configuración

Cualquier campo de `Settings` (`src/swarm_listen/config.py`) se puede fijar con `LISTEN_<CAMPO>`, en el entorno o en
`.env`. Los más útiles:

| Variable | Defecto | |
|---|---|---|
| `LISTEN_PORT` | 8791 | |
| `LISTEN_MODEL` | `large-v3-turbo` | `large-v3`, `medium`, `small`… |
| `LISTEN_DEFAULT_LANGUAGE` | `es` | Idioma por defecto (`auto` = se detecta una vez y se fija) |
| `LISTEN_STEP_S` | 1.0 | Cada cuánto se re-transcribe mientras alguien habla |
| `LISTEN_MAX_BUFFER_S` | 15 | Máximo de audio sin pausa antes de forzar la confirmación |
| `LISTEN_DEFAULT_WINDOW_S` | 300 | Ventana del contexto rodante |
| `LISTEN_STALL_KILL_S` | 20 | Segundos sin datos antes de reiniciar la ingesta |
| `LISTEN_REDIS_URL` | — | Activa el puente Redis |
| `LISTEN_TOKEN` | — | Obligatorio si `LISTEN_HOST` no es loopback |

## Herramientas de desarrollo

| | |
|---|---|
| `dev/make_audio.py` | Genera voz de prueba en español con Piper (TTS local) y su texto de referencia |
| `dev/fake_hls.py` | Servidor HLS en vivo falso (bucle del WAV, segmentos de 1 s). `pause()` simula caídas |
| `dev/bench.py` | Benchmark del modelo en la GPU: RTF, latencia por ventana, VRAM y WER |
| `dev/replay.py` | Pasa un WAV por la política de streaming real y mide el WER. `--trace palabra` muestra las hipótesis |
| `dev/listen_client.py` | Cliente de consola |

## Tests

```bash
uv run pytest tests/test_policy.py tests/test_bus.py   # rápidos, sin GPU
uv run pytest tests/test_e2e.py -v                     # ~1 min, GPU: calidad, fan-out, eventos, since, caída del CDN, crash del worker, seguridad
```
