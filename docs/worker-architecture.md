# Swarm Worker — Automatización ligera por CDP (Fase 4)

> Servicio local (Node.js ≥ 24 + TypeScript + `playwright-core`, `worker/`, puerto `8793`). Se conecta a sesiones de
> navegador ya abiertas mediante CDP/WebSocket (vía Swarm Hub o endpoints registrados), consume eventos de una cola
> (`{ session_id, target_selector, text, typing_speed_ms }`), simula escritura natural con jitter y opcionalmente
> observa nuevos nodos de texto del DOM de forma pasiva con `MutationObserver`.

---

## 1. Arquitectura

```mermaid
flowchart LR
  subgraph QUEUES["Fuentes de eventos"]
    HTTP["POST /api/v1/jobs"]
    QWS["WS Queue externa<br/>(WORKER_QUEUE_WS_URL)"]
    RDS[("Redis Stream<br/>XREADGROUP + XACK")]
    INWS["WS /ws (entrada)"]
  end

  subgraph WK["Swarm Worker :8793 (Node.js + playwright-core)"]
    DISP["JobDispatcher<br/>FIFO por session_id +<br/>semáforo global"]
    RES["SessionResolver<br/>mapa estático + Hub REST/SSE"]
    POOL["SessionPool<br/>connectOverCDP single-flight ·<br/>idle TTL · reconexión"]
    TYPE["executeNaturalTyping<br/>Intl.Segmenter + jitter + Enter"]
    OBS["DomObserverManager<br/>exposeBinding + MutationObserver"]
    BUS["WorkerEventBus<br/>WS /ws (salida)"]
    MON["monitorEventLoopDelay<br/>p50 / p99 / max"]
  end

  subgraph HUB["Swarm Hub :8790 (o Chrome CDP directo)"]
    API["GET /api/v1/sessions/:id<br/>SSE /api/v1/events"]
    GW["CDP Gateway<br/>WS /cdp/:session_id"]
    B1["Browser #1"]
    B2["Browser #N"]
  end

  WH["Webhook local /<br/>Swarm Listen"]

  HTTP & QWS & RDS & INWS --> DISP
  DISP --> POOL
  POOL --> RES
  RES -. "resuelve ws_url / session.ended" .-> API
  POOL -- "chromium.connectOverCDP" --> GW
  GW --> B1 & B2
  DISP --> TYPE --> B1 & B2
  OBS -. "MutationObserver" .- B1 & B2
  OBS --> BUS & WH
  DISP --> BUS
  POOL --> BUS
```

### Responsabilidades

| Componente | Archivo | Responsabilidad |
|---|---|---|
| **SessionResolver** | [`worker/src/resolver.ts`](../worker/src/resolver.ts) | Mapea `session_id → ws_url` (registro estático o `GET /api/v1/sessions/:id` de Swarm Hub) y escucha `SSE /api/v1/events` para expulsar sesiones terminadas al instante. |
| **SessionPool** | [`worker/src/pool.ts`](../worker/src/pool.ts) | Mantiene una conexión `chromium.connectOverCDP` por sesión con coalescing (*single-flight*), selección de pestaña (`url_match`), reconexión con backoff exponencial + jitter si hay observers activos y expulsión por inactividad (`idleTtlMs`). |
| **JobDispatcher** | [`worker/src/dispatcher.ts`](../worker/src/dispatcher.ts) | Cola FIFO estricta por `session_id` (evita pulsaciones mezcladas), paralelismo entre sesiones acotado por semáforo global, timeouts dinámicos, backpressure (`429`) y reintento seguro ante caídas CDP antes del primer carácter. |
| **Natural Typing** | [`worker/src/typing.ts`](../worker/src/typing.ts) | Segmentación por grafemas (`Intl.Segmenter`, respeta emojis/acentos), localización del primer editor visible en el documento o sus iframes (YouTube Live Chat), foco seguro (`scrollIntoViewIfNeeded` + `click`), distribución de jitter triangular con micro-pausas en espacios/puntuación, `Shift+Enter` en saltos de línea y `Enter` final. |
| **DomObserverManager** | [`worker/src/observer.ts`](../worker/src/observer.ts) | Inyecta `MutationObserver` ligero (`childList + subtree`) sobre `page.exposeBinding`, deduplica ráfagas en el navegador, re-adjunta tras recargas (`load`) o reconexiones CDP y reenvía eventos `dom.text` al bus WS y a webhooks HTTP no bloqueantes. |
| **Queue Consumers** | [`worker/src/queues.ts`](../worker/src/queues.ts) | Consumidor WebSocket con reconexión automática y consumidor opcional de Redis Streams (`XREADGROUP` + `XACK`). |
| **HTTP / WS API** | [`worker/src/app.ts`](../worker/src/app.ts) | API Fastify 5 en `127.0.0.1:8793` con protección contra DNS rebinding (`Host`), chequeo de `Origin`, token opcional (`WORKER_TOKEN`) y telemetría de lag del event loop (`monitorEventLoopDelay`). |

---

## 2. Contrato de eventos

### Evento de entrada (escritura)

```json
{
  "session_id": "01JF9X...",
  "target_selector": "div[contenteditable='true'][role='textbox']",
  "text": "Hola, ¿a qué hora empieza la demo? 😅",
  "typing_speed_ms": 65,
  "jitter_ratio": 0.35,
  "press_enter": true,
  "clear_first": false,
  "url_match": "/chat",
  "timeout_ms": 15000,
  "max_attempts": 2
}
```

Solo `session_id`, `target_selector` y `text` son obligatorios (`typing_speed_ms` tiene valor por defecto `65`).

### Evento de lectura pasiva (`dom.text`)

```json
{
  "type": "dom.text",
  "observer_id": "obs_01...",
  "session_id": "01JF9X...",
  "selector": ".chat-line",
  "text": "@maria: ¡empieza a las seis!",
  "url": "https://ejemplo.local/sala",
  "ts": "2026-12-07T19:30:12.405Z"
}
```

---

## 3. Modelo de escritura natural

1. **Grafemas, no code units**: dividir con `Intl.Segmenter('es', { granularity: 'grapheme' })` evita partir emojis (`😅`) o secuencias combinadas.
2. **Editor visible en cualquier frame**: enumerar los frames de la pestaña y las coincidencias del selector permite atravesar el iframe de YouTube Live Chat sin fijar su URL interna. Se ignoran coincidencias ocultas y se reintenta la enumeración mientras la SPA monta el editor.
3. **Jitter triangular**: `(u1 + u2 - 1) * jitter_ratio` sobre `typing_speed_ms` concentra las pulsaciones cerca del ritmo objetivo en lugar de ruido uniforme plano. Los espacios añaden `+15 %` y la puntuación (`.,!?;:`) `+35 %`.
4. **100 % asíncrono**: cada espera usa `setTimeout` cancelable con `AbortSignal` (`sleep(ms, signal)`). Con 50 sesiones tecleando a la vez el event loop permanece prácticamente ocioso (`p99 < 20 ms`).
5. **Reintentos sin duplicados**: si CDP se desconecta **antes** de la primera tecla (p. ej. socket obsoleto al conectar o localizar el selector), el dispatcher expulsa la conexión, reconecta y reintenta. Si se cae **después** de empezar a escribir, falla limpio sin reenviar medio mensaje repetido.

---

## 4. Mejores prácticas de concurrencia (múltiples pestañas e instancias)

1. **Una cola FIFO por `session_id` (o por pestaña), paralelismo solo entre sesiones distintas**:
   Nunca ejecutes dos acciones de teclado en paralelo sobre el mismo `Page` o navegador: `keyboard.type` y `focus` son globales a la pestaña/ventana activa y mezclarían los caracteres.
2. **Un único `connectOverCDP` por instancia (`single-flight`)**:
   Abrir múltiples conexiones CDP simultáneas al mismo navegador duplica tráfico de eventos `Target.*`/`DOM.*` y dispara uso de CPU en Chromium. Coalescear el `connectOverCDP` en curso en un `Map<sessionId, Promise<Browser>>` evita tormentas al recibir ráfagas.
3. **Desconectar sin cerrar el navegador remoto**:
   Sobre un `Browser` obtenido con `chromium.connectOverCDP`, `browser.close()` solo cierra el cliente WebSocket CDP y deja vivo el navegador del usuario. **Nunca** llames a `context.close()` ni `page.close()` al desconectar el worker.
4. **Evitar `page.bringToFront()` salvo necesidad**:
   Llamar a `bringToFront()` en decenas de ventanas locales pelea por el foco del gestor de ventanas del SO. `locator.click()` y `page.keyboard.*` envían eventos de entrada por CDP directamente a la pestaña destino sin necesidad de robar el foco global del escritorio.
5. **Usar `url_match` cuando una sesión tiene varias pestañas**:
   Filtrar pestañas (`about:blank`, `devtools://`, `chrome-extension://`) y fijar `url_match` evita escribir en una pestaña auxiliar o pop-up inesperado.
6. **Observadores pasivos acotados y sin polling**:
   Limitar `MutationObserver` a `{ childList: true, subtree: true }` dentro de `container_selector` (nunca `attributes: true` ni sobre `document.body` salvo en espera inicial de SPA) y enviar solo texto extraído por `exposeBinding` minimiza la serialización CDP. Limpiar siempre `observer.disconnect()` al desmontar.
7. **Backpressure y límites explícitos**:
   - Semáforo global (`WORKER_MAX_CONCURRENCY`, p. ej. `40`) para limitar operaciones CDP simultáneas.
   - Cola acotada por sesión (`WORKER_MAX_QUEUE_PER_SESSION`, p. ej. `50`) devolviendo `429` (en Redis: sin `XACK` para reintentar) si un productor satura una sesión.
   - `idleSessionTtlMs` para cerrar sockets CDP de sesiones inactivas sin observers y liberar descriptores y memoria.
8. **Timeouts dinámicos y watchdog del event loop**:
   Un timeout fijo corto rompe mensajes largos a baja velocidad (`typing_speed_ms: 120` × 200 chars = 24 s), mientras que un timeout infinito cuelga la lane ante un navegador congelado. Calcular `totalTimeout = actionTimeout + chars * speed * 2.5 + 5000` y vigilar `monitorEventLoopDelay` mantiene el servicio predecible.
9. **Webhooks desacoplados con límite de concurrencia**:
   La lectura pasiva del DOM no debe `await` un webhook lento dentro del callback del navegador: despacha el `fetch` con timeout corto (`5 s`) y un cupo máximo en vuelo (`maxWebhooks = 32`).
10. **Escalado horizontal**:
    Un solo proceso Node.js maneja cómodamente 30–80 sesiones CDP activas. Por encima de ~100 sesiones simultáneas con observers de alto volumen, levanta múltiples procesos `worker` compartiendo el mismo `WORKER_REDIS_GROUP` (o particionando por hash de `session_id` para preservar el orden estricto por sesión).
