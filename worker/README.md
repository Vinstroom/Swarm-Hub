# Swarm Worker

Worker ligero en Node.js + TypeScript (`playwright-core` sobre CDP) que se conecta a sesiones de navegador ya abiertas,
ejecuta escritura natural con jitter a partir de eventos de una cola (`{ session_id, target_selector, text, typing_speed_ms }`)
y ofrece lectura pasiva opcional del DOM con `MutationObserver`.

Arquitectura y mejores prácticas de concurrencia: [`../docs/worker-architecture.md`](../docs/worker-architecture.md).

## Puesta en marcha

```bash
pnpm install
pnpm start:worker            # → http://127.0.0.1:8793
# Desarrollo con recarga automática:
pnpm dev:worker
```

No descarga binarios de navegador (`playwright-core` se conecta por CDP a las sesiones abiertas de Swarm Hub o a
cualquier Chrome/Wayfern con `--remote-debugging-port`).

## Uso rápido

### 1. Con Swarm Hub (resolución automática por `session_id`)

Por defecto `WORKER_HUB_URL=http://127.0.0.1:8790` y el Hub usa `HUB_WORKER_URL=http://127.0.0.1:8793` para reenviar automáticamente las salidas de Agents al chat del canal. Si Worker tiene `WORKER_TOKEN`, el Hub usa ese mismo valor como Bearer token.

También puedes enviar manualmente un evento con el `session_id` del Hub. El editor puede estar en el documento principal o dentro de un iframe (como YouTube Live Chat):

```bash
curl -X POST "http://127.0.0.1:8793/api/v1/jobs?wait=true" \
  -H "content-type: application/json" \
  -d '{
    "session_id": "<SESSION_ID_DEL_HUB>",
    "target_selector": "#chat-input",
    "text": "Hola desde Swarm Worker",
    "typing_speed_ms": 60
  }'
```

### 2. Standalone (registrando un endpoint CDP manualmente)

```bash
curl -X POST http://127.0.0.1:8793/api/v1/sessions \
  -H "content-type: application/json" \
  -d '{"session_id":"demo-1","ws_url":"http://127.0.0.1:9222"}'
```

### 3. Lectura pasiva del DOM (`MutationObserver`)

```bash
curl -X POST http://127.0.0.1:8793/api/v1/observers \
  -H "content-type: application/json" \
  -d '{
    "session_id": "demo-1",
    "container_selector": "#messages",
    "item_selector": ".msg",
    "webhook_url": "http://127.0.0.1:8791/api/v1/streams/st_demo/events"
  }'
```

Todos los eventos (`dom.text`, `job.completed`, `job.failed`, `session.connected`, `session.disconnected`) también se
publican en vivo en `ws://127.0.0.1:8793/ws?types=dom.text,job.completed,job.failed`.

## Endpoints

| | |
|---|---|
| `POST /api/v1/jobs[?wait=true]` | Encola uno o varios `{ session_id, target_selector, text, typing_speed_ms }` |
| `GET /api/v1/jobs/:id` | Resultado de un job reciente |
| `GET/POST /api/v1/sessions` · `DELETE /api/v1/sessions/:id` | Registro estático y estado de sesiones CDP conectadas |
| `GET/POST /api/v1/observers` · `DELETE /api/v1/observers/:id` | Gestión de `MutationObserver` pasivos por sesión |
| `WS /ws[?types=...]` | Suscripción a eventos y envío directo de jobs JSON |
| `GET /api/v1/health` | Estado, colas, sesiones activas y lag del event loop (p50/p99/max) |

## Configuración

Variables en `.env` o entorno:

| Variable | Defecto | |
|---|---|---|
| `WORKER_HOST` / `WORKER_PORT` | `127.0.0.1` / `8793` | |
| `WORKER_TOKEN` | — | Obligatorio si `WORKER_HOST` no es loopback |
| `WORKER_HUB_URL` | `http://127.0.0.1:8790` | Resolución automática de `session_id` + SSE |
| `WORKER_HUB_TOKEN` | `HUB_TOKEN` | Token para hablar con Swarm Hub |
| `WORKER_QUEUE_WS_URL` | — | Suscripción a cola WebSocket externa |
| `WORKER_REDIS_URL` | — | Suscripción a Redis Stream (`XREADGROUP`) |
| `WORKER_REDIS_STREAM` / `WORKER_REDIS_GROUP` | `worker:jobs` / `swarm-workers` | |
| `WORKER_MAX_CONCURRENCY` | `40` | Sesiones escribiendo en paralelo |
| `WORKER_MAX_QUEUE_PER_SESSION` | `50` | Límite FIFO por sesión (`429` si se llena) |
| `WORKER_IDLE_TTL_MS` | `300000` | Desconexión CDP por inactividad (sin observers) |

## Tests

```bash
pnpm test:worker     # tests unitarios (jitter, grafemas, dispatcher) + E2E contra Chrome real por CDP
pnpm --filter ./worker typecheck
```
