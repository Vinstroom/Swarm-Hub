# Swarm Hub

Orquestador **local** de perfiles de navegador aislados (QA y gestión multi‑cuenta) sobre
[Donut Browser](https://github.com/donutbrowser/donutbrowser). Todo corre en tu máquina: SQLite local, API en `127.0.0.1`.

- **Perfiles**: crear, editar, clonar y eliminar. Cada perfil tiene tags y un campo de persona/configuración en texto libre (texto, Markdown, JSON o YAML).
- **Filtro avanzado**: `qa geo:es (android OR ios) -banned "checkout" is:running`.
- **Batch Launcher**: lanzamiento escalonado con delay + jitter y control de admisión por concurrencia, CPU, RAM y límite global. Se puede pausar, reanudar o cancelar, y reintenta si algo falla.
- **Gateway CDP**: cada instancia abierta queda expuesta en `ws://127.0.0.1:8790/cdp/<session_id>` para Playwright, Puppeteer o tus propios servicios. La lista está en `GET /api/v1/sessions`.
- **Sincronización con Donut**: los cambios hechos desde la UI de Donut se adoptan en el Hub y los perfiles creados allí se importan. Si Donut está cerrado, las operaciones quedan pendientes y se reintentan.

Arquitectura y decisiones: [`docs/architecture.md`](docs/architecture.md).

### La interfaz

- **Canales**: guarda la URL de cada stream (Twitch, YouTube, Kick, radio…). Desde el canal eliges qué perfiles
  participan, empiezas o detienes la escucha y abres sus navegadores en la URL del canal. En Twitch, YouTube y Kick,
  cada mensaje generado se escribe y se envía en el chat del streamer desde la sesión de ese mismo perfil; la cuenta
  debe haber iniciado sesión y tener permiso para chatear. El estado del envío queda registrado y los fallos son visibles.
  Cada transmisión (bloque continuo de audio; se corta tras 15 min sin actividad) queda guardada por día con su
  transcripción y los mensajes de la IA. Se puede buscar, copiar y descargar en `.txt`, y ver cuántos perfiles
  participaron y cuánto gastó cada uno en tokens de la IA.
  Cada canal tiene un texto **«Sobre este canal»** (quién lo lleva, de qué habla, cómo es su comunidad…) que la IA lee
  como trasfondo antes de participar, y una **frecuencia** (poca / normal / mucha) que fija cada cuánto escribe cada
  perfil: normal = entre 6 y 15 min. Ambos se aplican en caliente aunque el canal esté escuchando.
- **Perfiles**: lista con filtros por tags. La ficha de cada perfil muestra su **Actividad** (mensajes generados,
  resultado del envío al chat, enlace al minuto exacto de la transcripción y el gasto de tokens de cada mensaje,
  de cada transmisión y del periodo), su **Personalidad** (el system prompt) y sus **Ajustes** de navegador.
- **Navegadores**: lanzamiento escalonado en lote y lista de navegadores abiertos con su endpoint CDP. Los lotes se
  llaman `canal · fecha · código`. **Regla del sistema: todo navegador abierto en la URL de un canal tiene que tener ese
  canal escuchándose** para que lo que pasa en el directo llegue a los modelos. Al lanzar un lote con URL (de un canal
  guardado o escrita a mano, que se guarda como canal) los perfiles empiezan a escuchar en el acto, y un **vigilante**
  (`ListenGuard`, cada 30 s y al abrirse cualquier sesión) lo repara solo si algo falla: si el canal no escucha, Listen
  perdió el stream o un perfil con el navegador abierto no participa, lanza una única escucha por canal. Si no puede
  (Listen apagado), lo anota en el canal y reintenta a los 2 min. Un navegador abierto sin URL cuenta como el canal de
  su primera URL de inicio guardada.
- **Ajustes**: conexión con Donut y estado de Swarm Listen y Swarm Agents.

Tras `pnpm build` basta con recargar la página: el Hub sirve la UI nueva sin reiniciarse.

El repo incluye además **[Swarm Listen](listen/README.md)** (fase 2): transcripción en vivo de streams (HLS/RTMP,
Twitch, YouTube…) en la GPU local, con contexto rodante y bus pub/sub por WebSocket o Redis. Es un servicio Python
independiente en `listen/`, en el puerto 8791.

Y **[Swarm Agents](agents/README.md)** (fase 3): personas sintéticas, siempre identificadas como `Bot - Nombre` y
cada una con su propio `system_prompt`, que reaccionan a la transcripción y al chat de Listen. Deciden de forma
probabilística, con cooldowns aleatorios, límite global y anti-duplicación, generan con Mistral y emiten
`{agent_id, text, delay_ms}` a una cola local. Puerto 8792.

Y **[Swarm Worker](worker/README.md)** (fase 4): worker ligero en Node.js (`playwright-core` sobre CDP) que se conecta
a sesiones de navegador ya abiertas por `session_id`. El Hub le reenvía las salidas de Agents para escribirlas y enviarlas
en el chat (`HUB_WORKER_URL=http://127.0.0.1:8793`), con espera de reacción, escritura natural y Enter final. También
acepta trabajos `{session_id, target_selector, text, typing_speed_ms}` desde HTTP, WebSocket o Redis Streams y ofrece
lectura pasiva del DOM con `MutationObserver`. Diseño: [`docs/worker-architecture.md`](docs/worker-architecture.md).

## Requisitos

- Node.js ≥ 24 (probado con 25). Usa `node:sqlite` y ejecuta TypeScript sin compilar.
- pnpm 10.
- Donut Browser con la API local activada. Para desarrollar sin Donut, usa el simulador incluido (ver abajo).

## Puesta en marcha

```bash
pnpm install
cp .env.example .env        # ajusta DONUT_URL / DONUT_TOKEN
pnpm build                  # compila la UI (web/dist), que sirve el propio Hub
pnpm start                  # → http://127.0.0.1:8790
```

### Conectar con Donut real

1. En Donut, activa la API local, acepta los términos de Wayfern y copia el token.
2. En `.env` pon `DONUT_URL=http://127.0.0.1:10108` y `DONUT_TOKEN=<token>`. También puedes configurarlos en la pestaña **Ajustes** de la UI.
3. Al arrancar, el Hub importa los perfiles que ya existan en Donut.

### Desarrollo sin Donut (simulador)

```bash
pnpm mock:donut             # API compatible en :10109, token "dev-token"; lanza Chrome/Edge real
pnpm dev                    # Hub en :8790 (watch) + Vite en :5173 con proxy
```

El simulador **no falsifica fingerprints**. Solo aísla un `user-data-dir` por perfil y expone CDP real.
Con `MOCK_FAKE_BROWSER=1` usa un navegador CDP falso, sin ventanas.

## Uso desde otros servicios

```js
import { chromium } from 'playwright';

const sessions = await fetch('http://127.0.0.1:8790/api/v1/sessions?q=geo:es').then((r) => r.json());
for (const s of sessions) {
  const browser = await chromium.connectOverCDP(s.cdp.ws_url);
  // s.profile_name, s.tags, s.cdp.direct.port …
}
```

Para leer la persona de un perfil: `GET /api/v1/profiles/<profile_id>` → `persona_config`. Los eventos en vivo
(`session.started`, `session.ended`, `batch.updated`…) están en `GET /api/v1/events` (SSE).

### Endpoints principales

| | |
|---|---|
| `GET/POST /api/v1/profiles` · `GET/PATCH/DELETE /api/v1/profiles/:id` | CRUD (`?q=` filtro textual; `row_version` o `If-Match` para concurrencia) |
| `POST /api/v1/profiles/:id/clone` | `{name, fingerprint: new\|same, proxy: none\|same\|{proxy_id}, copy_storage, copy_tags, copy_persona}` |
| `POST /api/v1/profiles/bulk` | `{ids\|filter, add_tags, remove_tags, delete}` |
| `POST /api/v1/profiles/:id/launch` · `/stop` | Lanzamiento individual |
| `GET/POST/PATCH/DELETE /api/v1/tags` | Catálogo de tags (color, descripción). Renombrar re‑espeja a Donut |
| `POST /api/v1/batches` · `/batches/preview` | Lotes escalonados (`stagger_ms`, `jitter_ms`, `max_concurrency`, `cpu_ceiling_pct`, `mem_floor_mb`…) |
| `POST /api/v1/batches/:id/pause\|resume\|cancel\|stop-all` | Control de lotes |
| `GET /api/v1/sessions` · `WS /cdp/:session_id` | Registro CDP y gateway |
| `GET /api/v1/health` · `PUT /api/v1/settings` | Estado y ajustes |
| `GET/POST /api/v1/channels` · `GET/PATCH/DELETE /api/v1/channels/:id` | Canales: URLs de stream guardadas (`{url, name?, language?, profile_ids?}`) |
| `POST /api/v1/channels/:id/listen` · `/stop` · `PUT /channels/:id/profiles` | Escuchar un canal con los perfiles asignados (Listen + Agents) |
| `GET /api/v1/channels/:id/broadcasts` · `/broadcasts/:bid` | Transmisiones (bloques de actividad, corte tras 15 min sin audio) y su transcripción con los mensajes de la IA |
| `PATCH /api/v1/channels/:id` | `{name?, url?, language?, context?, frequency?: baja\|normal\|alta}` (`context` hasta 4000 caracteres) |
| `GET /api/v1/profiles/:id/logs` | Lo que la IA pensaba decir (`?channel_id`, `broadcast_id`, `from`, `to`, `include_discarded=1`) |

## Seguridad

Los navegadores que lanzas corren en la misma máquina que el Hub. Para que una página web cualquiera no pueda
controlarlos, el Hub:

- rechaza cabeceras `Host` que no sean loopback (protección contra DNS rebinding);
- rechaza `Origin` ajenos, también en los upgrades WebSocket;
- nunca expone los puertos CDP fuera de `127.0.0.1`.

Si necesitas acceder desde Docker u otra interfaz, define `HUB_TOKEN`. Sin token, el Hub se niega a escuchar
fuera de loopback.

## Tests

```bash
pnpm test        # parser/compilador de filtros + E2E completo contra el simulador (navegador CDP falso)
pnpm typecheck
```

## Licencias

Swarm Hub se distribuye bajo la licencia [MIT](LICENSE).

Donut Browser es AGPL‑3.0 y Wayfern tiene sus propios términos. Swarm Hub solo habla con Donut por su API HTTP
local y no incluye ni modifica su código.
