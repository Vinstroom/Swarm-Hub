# Swarm Listen — Transcripción en vivo y bus de contexto (Fase 2)

> Microservicio local que escucha transmisiones en vivo (HLS/RTMP y páginas de Twitch, YouTube, Kick…), las
> transcribe en tiempo real y publica un **contexto rodante** (transcripción + eventos externos) por WebSocket
> y, opcionalmente, por Redis.
> Diseñado para la máquina actual: **RTX 3090 (24 GB)**, Ryzen 7 5800XT, 32 GB RAM, Windows 11, todo local.
> Estado: **implementado** en [`listen/`](../listen) (2026-12-07). Las cifras de la §2.4 están medidas (ver §11).

---

## 1. Decisiones principales

| Tema | Decisión | Motivo |
|---|---|---|
| Lenguaje | **Python 3.12** (vía `uv`), servicio independiente en `listen/` | faster-whisper, Silero VAD y streamlink son Python. Python 3.14 (el instalado) todavía puede no tener wheels de CTranslate2/PyTorch: `uv` fija 3.12 sin tocar el sistema. |
| Modelo de procesos | **Supervisor** (FastAPI) + **1 proceso worker por stream** + **1 proceso de inferencia** compartido | Aislamiento: si cae un stream no caen los demás. El modelo se carga **una sola vez** en la GPU y los workers le piden turno. |
| STT por defecto | **faster-whisper `large-v3-turbo`** en CUDA (`float16`), política **LocalAgreement-2** | Mejor equilibrio calidad/latencia en español con esta GPU. Da texto parcial (inestable) y final (confirmado). |
| STT alternativos | Parakeet TDT 0.6B v3 (local), Deepgram / AssemblyAI / OpenAI Realtime (API) | Interfaz `SttEngine` enchufable por stream. |
| Segmentación | **Silero VAD** sobre tramas de 32 ms | Evita transcribir silencio o música, que es la causa principal de las "alucinaciones" de Whisper. |
| Bus | **WebSocket local integrado** (por defecto) + **Redis** opcional (Pub/Sub + Streams) | Sin infraestructura extra en uso personal. Redis cuando haya consumidores en otros procesos o lenguajes. |
| Estado | SQLite: streams deseados, eventos inyectados y transcripciones finales | Al reiniciar se retoman los streams y el contexto reciente. |

---

## 2. Pipeline de audio

### 2.1 Vista general

```mermaid
flowchart LR
  subgraph SUP["Supervisor (FastAPI · 127.0.0.1:8791)"]
    API["REST /api/v1/streams…"]
    REG["Registro de streams<br/>(1 URL → 1 worker)"]
    CTX["Context Buffers<br/>(deque por stream, X min)"]
    PUB["Publisher<br/>seq + replay ring"]
    WSH["WS hub /ws"]
    DB[("SQLite")]
  end

  subgraph W1["Worker stream A (proceso)"]
    direction LR
    SL1["streamlink / yt-dlp<br/>(o ffmpeg directo)"] -->|"TS/FLV"| FF1["ffmpeg<br/>-vn -ac 1 -ar 16000 s16le"]
    FF1 -->|"PCM 16 kHz"| RD1["Lector + ring buffer<br/>(nunca bloquea)"]
    RD1 --> VAD1["Silero VAD"]
    VAD1 --> POL1["Política streaming<br/>LocalAgreement-2"]
  end

  subgraph W2["Worker stream B (proceso)"]
    SL2["…"]
  end

  subgraph INF["Proceso de inferencia (GPU)"]
    Q["Cola justa<br/>round-robin por stream"] --> M["faster-whisper<br/>large-v3-turbo fp16"]
  end

  EXT["Eventos externos<br/>(chat, logs)"] -->|"POST /events · Redis listen:inject"| CTX
  API --> REG
  REG -. "spawn / stop" .-> W1 & W2
  POL1 <-->|"ventana de audio ↔ hipótesis"| Q
  W2 <--> Q
  POL1 -->|"partial / final / status"| CTX
  W2 --> CTX
  CTX --> PUB
  PUB --> WSH
  PUB -->|"opcional"| R[("Redis<br/>Pub/Sub + Streams")]
  WSH --> C1["Consumidor 1"] & C2["Consumidor N"]
  R --> C3["Consumidor en otro proceso"]
  CTX --> DB
```

### 2.2 Dentro de un worker

```
URL ──► resolver ──► fuente de bytes ──────────► ffmpeg ──────────► PCM s16le 16 kHz mono
        │            ├─ página (Twitch/YT/Kick):   -re NO (live)       │ tramas de 32 ms (512 muestras)
        │            │   streamlink --stdout       -vn -ac 1 -ar 16000 ▼
        │            │   (fallback: yt-dlp -o -)   -af aresample=async=1   ring buffer 120 s (sobrescribe)
        │            ├─ .m3u8 directo: ffmpeg -i   -fflags nobuffer        │
        │            └─ rtmp:// : ffmpeg -i        -flags low_delay        ▼
        │                                                         Silero VAD (umbral 0.5)
        └─ guarda la URL ORIGINAL (no la .m3u8 firmada)                  │ voz / no-voz
                                                                         ▼
                                       buffer de hipótesis (≤ 15 s de audio, recortado en fin de frase)
                                                                         │ cada step = 1.0 s
                                                                         ▼
                                           petición a inferencia: audio[buffer] + prompt (últimos ~200 chars)
                                                                         │
                                                                         ▼
                                   LocalAgreement-2: confirma el prefijo común de las 2 últimas hipótesis
                                         ├─ prefijo confirmado ─► transcript.final   (estable)
                                         └─ resto ──────────────► transcript.partial (puede cambiar)
```

### 2.3 Parámetros por defecto

| Parámetro | Valor | Efecto |
|---|---|---|
| Audio | 16 kHz, mono, s16le | Formato nativo de Whisper y Silero |
| Trama VAD | 32 ms | Granularidad de voz/no-voz |
| `step_s` | 1.0 s | Cada cuánto se re-transcribe el buffer. Más bajo = menos latencia y más GPU |
| `max_buffer_s` | 15 s | Si no hay fin de frase, se fuerza la confirmación y se recorta |
| `min_silence_ms` | 500 ms | Silencio que cierra una frase y confirma todo lo pendiente |
| `language` | `es` (fijo por stream) o `auto` | `auto` detecta en los primeros 30 s y luego **fija** el idioma, para evitar saltos |
| `initial_prompt` | Últimos ~200 caracteres confirmados | Continuidad de puntuación y nombres propios |
| `condition_on_previous_text` | `false` | Evita que un error se propague en bucle |

### 2.4 Presupuesto de latencia (estimación inicial; los valores medidos están en la §11)

| Tramo | Latencia |
|---|---|
| Plataforma → HLS (fuera de nuestro control) | HLS normal 6–20 s; LL-HLS / Twitch low-latency 2–5 s; RTMP directo < 1 s |
| streamlink + ffmpeg → PCM | 0.2–0.5 s (`--hls-live-edge 1`, `--twitch-low-latency`, `-fflags nobuffer`) |
| Espera del step | 0–1 s |
| Inferencia large-v3-turbo fp16 en 3090 (ventana ≤ 15 s) | ~0.15–0.4 s |
| LocalAgreement (necesita 2 hipótesis coincidentes) | +1 step para el texto **final** |
| **Añadido por Swarm Listen** | **Parcial ≈ 0.5–1.5 s · Final ≈ 1.5–3 s** sobre la latencia propia del stream |

**Capacidad estimada:** con step de 1 s y ventanas de hasta 15 s, una 3090 debería sostener del orden de **4–8
streams** con large-v3-turbo usando el `BatchedInferencePipeline` de faster-whisper. Es una estimación y hay que
medirla. Si se satura, el planificador degrada por stream (step de 2 s, luego un modelo menor) antes de acumular
retraso (§4.4).

---

## 3. Stack recomendado

### 3.1 Ingesta

| Herramienta | Uso |
|---|---|
| **ffmpeg** (ya instalado) | Decodificación y remuestreo. Lee `.m3u8` y `rtmp://` directamente |
| **streamlink** (`uv tool install streamlink`) | Páginas de plataformas en vivo (Twitch, YouTube Live, Kick…), refresco de tokens HLS y opciones de baja latencia |
| **yt-dlp** (fallback) | Sitios que streamlink no soporta |

### 3.2 STT — opciones comparadas

| Motor | Tipo | Español | Latencia en esta máquina | Comentario |
|---|---|---|---|---|
| **faster-whisper large-v3-turbo** (CTranslate2, CUDA) | Local | Muy bueno | Parcial ~1 s, final ~2–3 s | **Recomendado**. Timestamps por palabra y VAD integrado. Pseudo-streaming con LocalAgreement (patrón de `whisper_streaming`, UFAL) |
| faster-whisper `large-v3` | Local | Algo mejor en audio difícil | ~2× más lento que turbo | Para 1–2 streams críticos |
| NVIDIA **Parakeet TDT 0.6B v3** (NeMo u ONNX vía sherpa-onnx / onnx-asr) | Local | Sí (25 idiomas europeos) | Muy rápido | Alternativa ligera si se necesitan más streams. Puntuación propia, menos robusto con ruido o música. Hay que evaluarlo con tus streams |
| SimulStreaming (UFAL, sucesor de whisper_streaming) | Local | Igual que Whisper | Menor que LocalAgreement | Política AlignAtt. Vale la pena evaluarlo cuando el pipeline base funcione |
| Deepgram (Nova, WebSocket live) | API | Sí | ~0.3–0.8 s | Streaming real, pago por minuto, el audio sale de la máquina |
| AssemblyAI Universal-Streaming | API | Comprobar idiomas vigentes | ~0.3–0.8 s | Igual que Deepgram |
| OpenAI Realtime (transcripción `gpt-4o-transcribe` / `-mini`) | API | Sí | ~0.5–1 s | Igual que Deepgram |

Precios, modelos e idiomas de las APIs cambian a menudo: hay que verificarlos en el momento de integrar. Por
defecto todo es local, y las APIs son motores opcionales con su clave en `.env`.

### 3.3 Resto

| Capa | Elección |
|---|---|
| API / WS | FastAPI + uvicorn (WebSocket nativo) |
| Procesos | `asyncio` en supervisor y workers. `multiprocessing` (spawn) para los workers. IPC con `multiprocessing.connection` (audio como bytes PCM) |
| VAD | `silero-vad` v5 (ONNX, CPU, < 1 ms por trama) |
| Redis (opcional) | `redis-py` asyncio. En Windows: `docker run -p 6379:6379 redis:7` (Docker ya instalado) |
| Persistencia | SQLite (`sqlite3` stdlib, WAL) |
| Métricas | `/metrics` con contadores propios (lag, RTF, reconexiones) |
| Tests | pytest + un **servidor HLS falso** (ffmpeg generando un `.m3u8` desde un WAV con voz) para E2E sin internet |

---

## 4. Robustez: reconexiones, caídas y retraso

### 4.1 Máquina de estados del worker

```mermaid
stateDiagram-v2
  [*] --> resolving
  resolving --> connecting: URL resuelta
  resolving --> offline: "No playable streams"
  connecting --> live: primeros bytes PCM
  connecting --> backoff: error / timeout 20 s
  live --> stalled: 0 bytes durante 10 s
  stalled --> live: vuelven datos
  stalled --> backoff: 20 s sin datos → mata el pipeline
  live --> backoff: streamlink/ffmpeg terminó (código ≠ 0)
  live --> ended: fin de stream (EOF limpio + plataforma "offline")
  backoff --> resolving: espera exponencial 1→2→4…60 s ± 20 %
  offline --> resolving: sondeo cada 30–60 s
  offline --> stopped: superado max_offline (opcional)
  ended --> offline: se queda esperando si keep_waiting
  live --> stopped: DELETE / sin leases
  stopped --> [*]
```

### 4.2 Reglas

| Situación | Manejo |
|---|---|
| **Caída de red o del CDN** | Se mata el pipeline completo (streamlink + ffmpeg, árbol de procesos con `taskkill /T` en Windows) y se reintenta con backoff exponencial con jitter. El backoff vuelve a 1 s tras 60 s sano. |
| **Stream offline / terminado** | No es un error. Pasa a `offline`, sondea con poca frecuencia y lo informa con `stream.status`. Opcionalmente se detiene tras `max_offline` (p. ej. 2 h). |
| **Token HLS caducado** | Se reconecta a partir de la **URL original** de la página, nunca de la `.m3u8` firmada. Streamlink la vuelve a resolver. |
| **Stall (sin datos)** | Un watchdog sobre los bytes leídos distingue "sin datos" de "silencio": el silencio digital sigue produciendo bytes. |
| **Continuidad tras reconectar** | Antes de reconectar, el texto parcial pendiente se confirma con `truncated: true`. El contexto se conserva. Se emite `stream.status` con `gap_ms`. `session` se incrementa. |
| **Audio repetido al reconectar** | El borde vivo de HLS puede repetir 2–6 s. Cada nuevo texto confirmado se compara con la cola del anterior (coincidencia aproximada de las últimas ~12 palabras) y se descarta el solapamiento. |
| **Crash del worker** | El supervisor detecta la salida del proceso y lo relanza con el mismo backoff. Tras 5 crashes en 5 min pasa a `failed` y emite `stream.status` con el error. |
| **Crash del proceso de inferencia** | El supervisor lo relanza. Los workers siguen leyendo audio (el ring buffer absorbe hasta 120 s) y vuelven a pedir turno. |
| **Reinicio del servicio** | Los streams con `desired_state = running` se relanzan. El contexto se reconstruye desde SQLite (finales y eventos dentro de la ventana). |

### 4.3 Reloj y alineación temporal

- `audio.start/end`: segundos de **reloj de stream**, monótono entre reconexiones:
  `(inicio_sesión_wall − registro_stream_wall) + muestras / 16000`.
- `wall.start/end`: hora estimada (ISO-8601 UTC) en la que se **capturó** el audio. No es la hora de emisión: el
  retraso propio de HLS no se puede medir sin `EXT-X-PROGRAM-DATE-TIME`, y se publica como estimación en
  `stream.latency_ms` cuando la plataforma lo expone.
- Los eventos externos traen su propio `ts`, o el servidor les asigna la hora de recepción. El contexto se
  **ordena por hora wall**.

### 4.4 Retraso y backpressure

**El lector nunca bloquea el stdout de ffmpeg.** Si lo bloqueara, ffmpeg y streamlink se detendrían y el stream
se quedaría atrás del borde vivo. Si la inferencia se retrasa:

1. `lag_s` = audio pendiente sin transcribir. Se publica en `stream.status` y en `/metrics`.
2. Si `lag_s` > 5 s, el planificador sube el step de ese stream a 2 s.
3. Si `lag_s` > 15 s, se descarta el audio más antiguo y se emite `gap` con `reason: "overload"`. Se prefiere
   perder unos segundos a ir minutos por detrás del directo.
4. La cola de inferencia es **round-robin por stream**, para que un stream ruidoso no deje sin turno a los demás.

### 4.5 Calidad: alucinaciones de Whisper

En español, Whisper "inventa" frases como *"Gracias por ver el video"* o *"Subtítulos realizados por la comunidad
de Amara.org"* cuando recibe silencio o música. Mitigaciones:

- Solo se envía a inferencia el audio con voz según el VAD.
- Se descartan segmentos con `no_speech_prob > 0.6`, con `avg_logprob < −1.0` o con `compression_ratio > 2.4`.
- Se descartan las frases de una lista negra configurable de alucinaciones conocidas.

---

## 5. Context Buffer

Hay un buffer por stream en el supervisor: un `deque` de entradas ordenadas por `wall`, con dos límites:

- `window_s` (por defecto 300 s = 5 min, configurable por stream);
- `max_chars` (por defecto 20 000), como red de seguridad para ráfagas de chat.

```python
@dataclass
class ContextEntry:
    id: str                 # seg_… / evt_…
    kind: Literal['transcript', 'event']
    wall_start: datetime
    wall_end: datetime
    text: str
    source: str             # 'stt' | 'chat' | 'log' | 'system' | lo que envíe el productor
    author: str | None      # autor en eventos de chat
    meta: dict              # libre (p. ej. {"badges": [...], "level": "warn"})
```

- **Solo entran los finales.** Los parciales se publican, pero no se guardan en el contexto.
- **Inyección de eventos externos:**
  - `POST /api/v1/streams/{id}/events` con un evento o una lista;
  - un mensaje WS `{"op":"inject", ...}` de un cliente con permiso;
  - Redis `PUBLISH listen:{stream_id}:inject <json>`.
- **Render a texto:** formato estable y compacto, pensado para pasarlo tal cual a un LLM o un agente:

```
[16:41:58] (voz) …y por eso el lanzamiento se mueve al jueves, no al martes.
[16:42:01] (chat) @maria_qa: ¿a qué hora el jueves?
[16:42:03] (voz) A las seis de la tarde, hora de Madrid.
```

---

## 6. Distribución Pub/Sub

### 6.1 Canales

| Transporte | Canal | Contenido |
|---|---|---|
| WebSocket | `ws://127.0.0.1:8791/ws?streams=<id>,<id>&types=transcript.final,event&since=<seq>` | Mensajes filtrados por stream y tipo. `since` reenvía lo perdido desde el *replay ring* (últimos 2000 mensajes por stream) |
| WebSocket | mismo endpoint con `&snapshot=1` | Además envía un `context.snapshot` al conectar y en cada final |
| Redis Pub/Sub | `listen:{stream_id}` · patrón `listen:*` | Igual que el WS (sin replay: Pub/Sub no guarda nada) |
| Redis Streams | `XADD listen:stream:{stream_id} MAXLEN ~ 10000` | Replay duradero para consumidores que se desconectan (`XREAD` desde su último id) |
| REST | `GET /api/v1/streams/{id}/context?minutes=5&format=json\|text` | Snapshot bajo demanda |

**Garantías:**

- `seq` es monótono por stream. Si un consumidor ve un hueco en `seq`, sabe que perdió mensajes: hace `since=` o
  pide un snapshot.
- El orden está garantizado dentro de un stream, no entre streams.
- La entrega es *at-most-once* en Pub/Sub y *at-least-once* con replay. Un consumidor deduplica por `chunk.id`
  más `status`.

### 6.2 Formato del payload (v1)

Todos los mensajes comparten un sobre común:

```json
{
  "v": 1,
  "type": "transcript.final",
  "stream_id": "st_7f3a9c",
  "seq": 1842,
  "emitted_at": "2026-12-07T16:42:03.412Z",
  "session": 3,
  "data": {}
}
```

`type` puede ser `transcript.partial`, `transcript.final`, `event`, `context.snapshot` o `stream.status`.

#### `transcript.partial` y `transcript.final`

```json
{
  "v": 1, "type": "transcript.final", "stream_id": "st_7f3a9c", "seq": 1842,
  "emitted_at": "2026-12-07T16:42:03.412Z", "session": 3,
  "data": {
    "id": "seg_000913",
    "text": "A las seis de la tarde, hora de Madrid.",
    "lang": "es",
    "audio": { "start": 1834.20, "end": 1836.95 },
    "wall":  { "start": "2026-12-07T16:42:00.610Z", "end": "2026-12-07T16:42:03.360Z" },
    "confidence": 0.91,
    "words": [
      { "w": "A", "s": 1834.20, "e": 1834.31, "p": 0.97 },
      { "w": "las", "s": 1834.31, "e": 1834.48, "p": 0.98 }
    ],
    "speaker": null,
    "truncated": false,
    "engine": { "name": "faster-whisper", "model": "large-v3-turbo" },
    "latency_ms": { "pipeline": 1780, "inference": 240 }
  }
}
```

- Un **parcial** tiene el mismo `id` que el final que lo sustituirá. Los consumidores lo reemplazan en pantalla
  y no lo acumulan.
- `words` es opcional (`?words=1` en la suscripción) para no inflar los mensajes.
- `speaker` queda reservado para diarización en una fase posterior.

#### `event` (inyectado)

```json
{
  "v": 1, "type": "event", "stream_id": "st_7f3a9c", "seq": 1843,
  "emitted_at": "2026-12-07T16:42:03.600Z", "session": 3,
  "data": {
    "id": "evt_01JF2K…",
    "source": "chat",
    "author": "maria_qa",
    "text": "¿a qué hora el jueves?",
    "wall": "2026-12-07T16:42:01.000Z",
    "meta": { "platform": "twitch" }
  }
}
```

#### `context.snapshot`

```json
{
  "v": 1, "type": "context.snapshot", "stream_id": "st_7f3a9c", "seq": 1844,
  "emitted_at": "2026-12-07T16:42:03.650Z", "session": 3,
  "data": {
    "window_s": 300,
    "from": "2026-12-07T16:37:03.650Z",
    "to":   "2026-12-07T16:42:03.650Z",
    "entries_count": 57,
    "chars": 4210,
    "last_entry_id": "seg_000913",
    "text": "[16:41:58] (voz) …\n[16:42:01] (chat) @maria_qa: ¿a qué hora el jueves?\n[16:42:03] (voz) A las seis de la tarde, hora de Madrid.",
    "entries": [ { "id": "seg_000912", "kind": "transcript", "source": "stt", "wall": "…", "text": "…" } ]
  }
}
```

`entries` es opcional (`format=text` solo envía `text`).

#### `stream.status`

```json
{
  "v": 1, "type": "stream.status", "stream_id": "st_7f3a9c", "seq": 1790,
  "emitted_at": "2026-12-07T16:40:11.002Z", "session": 3,
  "data": {
    "state": "backoff",
    "previous_state": "live",
    "reason": "ffmpeg exited (code 1): Connection reset by peer",
    "attempt": 2,
    "next_retry_ms": 4000,
    "gap_ms": null,
    "lag_s": 0.4,
    "url": "https://www.twitch.tv/ejemplo"
  }
}
```

`state` puede ser `resolving`, `connecting`, `live`, `stalled`, `backoff`, `offline`, `ended`, `stopped` o
`failed`. Al volver a `live` tras un corte, `gap_ms` indica cuánto audio se perdió.

---

## 7. API del servicio

| Método | Ruta | Descripción |
|---|---|---|
| POST | `/api/v1/streams` | `{url, label?, language?, engine?, model?, window_s?, keep: "pinned"\|"lease"}`. **Idempotente por URL normalizada**: si el stream ya existe, devuelve el mismo `stream_id` (1 URL → 1 worker) |
| GET | `/api/v1/streams` · `/streams/{id}` | Estado, métricas (lag, RTF, reconexiones) y suscriptores |
| DELETE | `/api/v1/streams/{id}` | Detiene el worker |
| POST | `/api/v1/streams/{id}/lease` | `{ttl_s}`. Con `keep: "lease"`, el worker se detiene solo cuando no queda ningún lease vivo, así no quedan workers huérfanos |
| POST | `/api/v1/streams/{id}/events` | Inyecta uno o varios eventos externos |
| GET | `/api/v1/streams/{id}/context` | Snapshot (`minutes`, `format=json\|text`, `sources=stt,chat`) |
| GET | `/api/v1/streams/{id}/transcript` | Histórico de finales en SQLite (`from`, `to`) |
| WS | `/ws` | Suscripción multi-stream (§6.1). Admite `{"op":"subscribe"\|"unsubscribe"\|"inject"}` |
| GET | `/api/v1/health` · `/metrics` | Estado de la GPU, cola de inferencia y workers |

Seguridad local, igual que en la fase 1: escucha en `127.0.0.1`, con validación de `Host` y `Origin` (también en el
upgrade WebSocket) y un `LISTEN_TOKEN` opcional.

---

## 8. Integración con Swarm Hub (fase 1)

Son dos servicios independientes, en el mismo monorepo (`listen/` junto a `server/` y `web/`).

- Un consumidor típico combina la **persona** del perfil (`GET hub/api/v1/profiles/{id}`), el **contexto** del
  stream (WS de Listen) y el **navegador** (CDP del gateway del Hub).
- En una fase posterior, la UI del Hub puede añadir una pestaña "Streams" que consuma el WS de Listen:
  transcripción en vivo, estado y botón de inyectar evento.

---

## 9. Riesgos

| Riesgo | Mitigación |
|---|---|
| Latencia propia de HLS (6–20 s) que no depende de nosotros | Opciones de baja latencia de streamlink y RTMP directo cuando esté disponible. `latency_ms` informa de lo que se mide |
| GPU saturada con muchos streams | Cola justa + degradación por stream (§4.4) + motor alternativo (Parakeet o API) por stream |
| Alucinaciones en silencio o música | VAD + umbrales + lista negra (§4.5) |
| Cambios en las plataformas que rompen streamlink | `uv tool upgrade streamlink` + fallback a yt-dlp |
| Wheels de CUDA/CTranslate2 en Windows | `uv` con Python 3.12. La alternativa es correr el worker de inferencia en WSL2 o Docker con GPU |
| Términos de uso de las plataformas y derechos del contenido | Uso personal y local. No se redistribuye el audio; solo se guarda texto |

---

## 10. Plan de implementación

| Fase | Contenido | Criterio de éxito |
|---|---|---|
| **A. Banco de pruebas** | Servidor HLS falso con audio de voz conocida; benchmark de faster-whisper turbo en la 3090 (RTF, VRAM, streams simultáneos) | Números reales en lugar de las estimaciones de §2.4 |
| **B. Worker** | Ingesta streamlink/ffmpeg, ring buffer, VAD, LocalAgreement, proceso de inferencia compartido | Parciales y finales correctos sobre el stream falso; WER aceptable |
| **C. Supervisor y bus** | Registro 1-URL→1-worker, context buffer, inyección de eventos, WS con `seq` y replay, SQLite | N consumidores reciben lo mismo; reanudación con `since` |
| **D. Robustez** | Máquina de estados, backoff, watchdog, deduplicación tras reconectar, backpressure; tests de caos (matar ffmpeg o el servidor HLS) | Un corte de 30 s se recupera solo, sin texto duplicado |
| **E. Extras** | Adaptador Redis, motores por API, pestaña "Streams" en la UI del Hub | — |

---

## 11. Notas de implementación (lo aprendido al construirlo)

**Medido** en RTX 3090 con large-v3-turbo fp16:

- WER en streaming del 2,3 % sobre voz sintética en español (en lote, 3,0 %).
- Inferencia de 145–273 ms por ventana de 2–15 s.
- Finales entre 0,2 y 1,3 s después de llegar el audio.
- 2,2 GB de VRAM.
- `int8_float16` usa la mitad de VRAM, pero en esta GPU es **más lento** y no mejora el WER, así que se descartó.

**Errores que aparecieron con audio real y su solución** (cada uno tiene su test de regresión en `tests/test_policy.py`):

| Síntoma | Causa | Solución |
|---|---|---|
| Palabras perdidas en mitad de frase | El prompt incluía texto ya confirmado **cuyo audio estaba dentro del buffer**. Whisper lo da por transcrito, se salta ese tramo y comprime el resto al principio | El prompt solo lleva texto cuyo audio termina antes del inicio del buffer |
| Palabras perdidas o duplicadas al confirmar | Whisper desplaza las marcas de tiempo hasta ~1 s entre pasadas | Las palabras nuevas se buscan **alineando por texto** (`difflib`) con lo confirmado; el tiempo solo se usa si no hay ancla |
| "seis 6" | Variante de escritura entre pasadas | La palabra confirmada sin pareja tras el ancla se trata como sustitución |
| Sin puntuación ni mayúsculas | Las palabras se confirman antes de que Whisper vea la pausa, y el prompt contagia el estilo | Se refrescan las palabras confirmadas aún no emitidas con la última hipótesis, y el prompt empieza con una frase semilla bien puntuada |
| "Adiós." inventado al conectar | Se entra al directo a mitad de palabra | Se descarta la primera utterance de una sesión si ya había voz en la primera trama y dura menos de 0,6 s |
| Latencias negativas | ffmpeg recibe varios segmentos HLS de golpe al conectar | `wall` = hora real de **llegada** del audio, no reloj de stream |
| Proceso de inferencia huérfano en Windows | Un hijo `daemon` sobrevive si el padre muere de golpe | Vigila al proceso padre y sale con él (libera la VRAM) |

**Detalles del protocolo implementado** que precisan la §6:

- `context.snapshot` **no consume `seq`**: lleva el `seq` del último mensaje que incluye.
- Si `since` es más antiguo que el replay en memoria, se envía `{"type":"replay.truncated","oldest_available":N}`.
- Si un consumidor no lee a tiempo, se le cierra con el código 4008. Puede reanudar con `since`.
- Cada 15 s sin tráfico se envía `{"type":"ping"}`. El WS responde a `op:"inject"` con `{"type":"ack"}`.
- Si el servicio se reinicia, `seq` salta +100 respecto al último persistido, para no reutilizar números de parciales no guardados.

**Windows:**

- CTranslate2 necesita cuBLAS y cuDNN en el PATH. Se instalan como wheels (`nvidia-*-cu12`) y `cuda_dlls.py` los registra.
- `tool.uv.required-environments` hace que uv elija versiones con wheels para Windows.
