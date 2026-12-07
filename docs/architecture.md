# Swarm Hub — Arquitectura

> Orquestador local de perfiles de navegador aislados (QA / multi-cuenta) construido **sobre** Donut Browser.
> Basado en Donut Browser **v0.37.1** (revisado el 2026-12-07). Los nombres de campos y endpoints de Donut citados
> aquí salen de `src-tauri/src/api_server.rs`, `profile/types.rs`, `wayfern_manager.rs` y `sdk/api-paths.json`.
> Hay que fijar la versión y verificarlos con contract tests (ver §9).

## Estado de implementación (2026-12-07)

Implementado para **uso personal y 100 % local**. Respecto al diseño original, se simplificó lo siguiente:

| Diseño original | Implementado |
|---|---|
| SQLite o PostgreSQL, con Kysely | Solo SQLite con `node:sqlite` (sin dependencias nativas) y SQL directo. Esquema: [`server/src/db/migrations/001_init.sql`](../server/src/db/migrations/001_init.sql) |
| `api_clients` con scopes y `audit_log` | Un solo `HUB_TOKEN` opcional; sin token, el Hub solo escucha en loopback |
| Cliente generado desde el OpenAPI de Donut | Adaptador escrito a mano (`server/src/engine/donut.ts`), contrastado con `api_server.rs` de v0.37.1 |
| Token en el keychain del SO | `.env` o tabla `settings` (es una máquina personal) |
| Monorepo con 5 paquetes | `server/` + `web/` (pnpm workspaces). El backend es TypeScript ejecutado directamente por Node ≥ 24 |

Datos de la API real de Donut que afectaron al diseño:

- `ApiProfile` no expone `updated_at` ni `wayfern_config`. La reconciliación compara contra el último snapshot
  observado para detectar ediciones hechas en Donut.
- El SO del fingerprint solo se fija al crear el perfil.
- Para clonar con la misma identidad se lee `GET /v1/profiles/{id}/fingerprint`.

Para desarrollar sin Donut existe un simulador (`server/dev/mock-donut.ts`) con las mismas formas JSON que lanza
Chrome real.

---

## 0. Lo que Donut ya ofrece (y lo que no)

Este diseño parte de lo que hay hoy en el repositorio, no de lo que se suele asumir:

| Necesidad | Donut v0.37.1 | Consecuencia para el wrapper |
|---|---|---|
| Motor | **Solo Wayfern** (fork de Chromium con fingerprint a nivel de motor). Camoufox fue eliminado (`CAMOUFOX_REMOVED`). | Todo es Chromium → **CDP** nativo. No hace falta Marionette ni Juggler. |
| API | REST en `127.0.0.1:10108`, `Authorization: Bearer <token>`, OpenAPI en `/v1/openapi.json`. 403 hasta aceptar los términos de Wayfern. 429 con `Retry-After` en rutas de automatización. | Se genera un cliente tipado desde el OpenAPI. Hay que manejar 403, 429 y que el puerto cambie. |
| Ejecución | Solo dentro de la app de escritorio Tauri. **No hay modo daemon ni CLI.** | La app de Donut tiene que estar abierta. En un servidor hace falta un escritorio, aunque sea virtual (Xvfb/RDP). |
| CRUD perfiles | `GET/POST /v1/profiles`, `GET/PUT/DELETE /v1/profiles/{id}`, `bulk-edit` | Se usa directamente. |
| Tags | `tags: Vec<String>` en el perfil, editables vía create/update. Solo `GET /v1/tags` (no hay CRUD de tags). | El catálogo de tags (color, descripción, namespaces) vive en Swarm Hub y se **espeja** a Donut. |
| Notas | Campo `note` en disco, **no expuesto** en la API. | `persona_config` vive **solo** en la BD de Swarm Hub. |
| Clonar | `clone_profile` existe internamente, **sin endpoint REST**. | El wrapper implementa la clonación (§5.3). |
| Lanzar | `POST /v1/profiles/{id}/run` `{url, headless}` → `{profile_id, remote_debugging_port, headless, attached}` | El puerto CDP viene en la respuesta. |
| Batch | `POST /v1/profiles/batch/run` | No vimos control de escalonado ni de recursos → **el escalonado lo hace Swarm Hub** llamando a `/run` perfil por perfil. |
| Proxies | `/v1/proxies` (http/https/socks4/5/vless/vmess/trojan/hysteria2) y VPN WireGuard (`vpn_id`, excluyente con `proxy_id`). Hay un forwarder local `donut-proxy` por proxy. | Donut es dueño de los proxies. Swarm Hub solo referencia `proxy_id`. |
| Storage | `GET/POST /v1/profiles/{id}/storage-state`, `cookies/import` | Sirve para la clonación con sesión (opcional). |

**Decisión principal: sidecar, no fork.** Swarm Hub es un proceso aparte que habla con Donut por HTTP. Así se puede
actualizar Donut sin rebase, el límite de la licencia AGPL queda claro (§10) y el motor se puede cambiar en el futuro
(interfaz `BrowserEngine`). Se pueden proponer PRs upstream concretos (endpoint de clone, `note` en la API) pero
el diseño no depende de ellos.

---

## 1. Vista general

```mermaid
flowchart LR
  subgraph Host["Máquina local (escritorio)"]
    UI["Web UI (React)<br/>127.0.0.1:8790"]
    subgraph Hub["Swarm Hub server (Node/Fastify)"]
      API["REST API /api/v1"]
      GW["CDP Gateway<br/>WS /cdp/:session"]
      PS["ProfileService"]
      LO["LaunchOrchestrator"]
      SR["SessionRegistry + Watcher"]
      RC["Reconciler"]
      AD["DonutAdapter<br/>(BrowserEngine)"]
      DB[("SQLite (WAL)<br/>o PostgreSQL")]
    end
    subgraph Donut["Donut Browser (Tauri)"]
      DAPI["REST 127.0.0.1:10108"]
      W1["Wayfern #1<br/>CDP :5xxxx"]
      W2["Wayfern #N<br/>CDP :5yyyy"]
      PX["donut-proxy workers"]
    end
  end
  MS["Microservicios<br/>(Playwright / Puppeteer / agentes)"]

  UI --> API
  API --> PS & LO & SR
  PS --> AD
  LO --> AD
  LO --> SR
  RC --> AD
  PS & LO & SR & RC --> DB
  AD --> DAPI
  DAPI --> W1 & W2
  W1 & W2 --> PX
  SR -. probe /json/version .-> W1 & W2
  MS -- "GET /api/v1/sessions" --> API
  MS -- "WS (token)" --> GW
  GW -- "WS pipe + Host rewrite" --> W1 & W2
```

### Responsabilidades

| Componente | Responsabilidad |
|---|---|
| **REST API** | CRUD de perfiles/tags, filtros, batches, sesiones, eventos SSE. Valida con zod y publica su propio OpenAPI. |
| **ProfileService** | Escrituras transaccionales BD + motor (saga con `sync_state`), clonación, tags en bloque. |
| **TagQuery compiler** | Convierte el AST de filtro (§4) en SQL con Kysely. Funciona en SQLite y en Postgres. |
| **LaunchOrchestrator** | Cola persistente de jobs, escalonado con delay + jitter, control de admisión por CPU/RAM/concurrencia, reintentos, cancelación. |
| **SessionRegistry + Watcher** | Registra sesiones vivas (`cdp_port`, `ws_url`), sondea cada 5 s (`GET /v1/profiles` → `is_running` + `GET :port/json/version`) y emite eventos. |
| **CDP Gateway** | Proxy WebSocket autenticado hacia el CDP de cada instancia. Los puertos crudos no salen de loopback. |
| **Reconciler** | Al arrancar y cada 60 s compara la BD con `GET /v1/profiles`: importa perfiles creados en la UI de Donut, marca huérfanos y reintenta los `pending_*`. |
| **DonutAdapter** | Única pieza que conoce Donut: cliente generado, descubrimiento de puerto y token, mapeo de errores, respeto de `Retry-After`. |

---

## 2. Stack recomendado

| Capa | Elección | Por qué |
|---|---|---|
| Runtime | **Node.js 22 LTS + TypeScript** | El ecosistema CDP (Playwright, Puppeteer, `ws`) es nativo. El cliente de Donut se genera desde su OpenAPI y los tipos se comparten con la UI. |
| HTTP | **Fastify 5** + `@fastify/websocket` + `fastify-type-provider-zod` + `@fastify/swagger` | Rápido, con WS integrado y OpenAPI propio para los microservicios. |
| BD | **Kysely** + `better-sqlite3` (por defecto) / `pg` | El mismo query builder sirve para los dos dialectos, y el compilador de filtros dinámicos es natural en Kysely. Migraciones con `kysely-ctl`. |
| Cliente Donut | `openapi-typescript` + `openapi-fetch`, generados desde `/v1/openapi.json` de una versión fija | Tipado exacto. Un cambio de contrato rompe el build y no falla en producción. |
| Recursos | `systeminformation` | CPU y memoria libre para el control de admisión. |
| Proxy CDP | `ws` (servidor y cliente) | Pipe bidireccional de frames sin parsear. |
| Frontend | **React 19 + Vite + TanStack Query/Table/Router + shadcn/ui**, CodeMirror 6 para `persona_config` | Tablas grandes con selección múltiple y un editor de texto o JSON/YAML con validación. |
| Escritorio (opcional) | **Tauri 2** con el server como sidecar | Igual que Donut. En v1 basta con servir la UI en `127.0.0.1:8790`. |
| Tests | Vitest, **Prism** (mock desde el OpenAPI de Donut) y `playwright-core` para smoke tests de CDP | Contract tests sin abrir navegadores reales. |

Python (FastAPI + SQLAlchemy + `websockets`) también sirve si el equipo de QA trabaja en Python. La arquitectura
y la interfaz `BrowserEngine` no cambian.

### Estructura del monorepo (pnpm workspaces)

```
swarm-hub/
├─ apps/
│  ├─ server/            # Fastify: routes, services, orchestrator, gateway
│  └─ web/               # React UI
├─ packages/
│  ├─ engine/            # interfaz BrowserEngine + DonutAdapter
│  ├─ donut-client/      # generado (no editar) + script de regeneración
│  ├─ db/                # esquema Kysely, migraciones sqlite/pg, filter compiler
│  └─ shared/            # esquemas zod compartidos (DTOs, Filter AST, eventos)
└─ docs/
   ├─ architecture.md
   └─ schema.sql
```

---

## 3. Modelo de datos

El DDL completo está en [`server/src/db/migrations/001_init.sql`](../server/src/db/migrations/001_init.sql). Resumen conceptual (la implementación simplificó algunas tablas, ver arriba):

```mermaid
erDiagram
  profiles ||--o{ profile_tags : has
  tags ||--o{ profile_tags : labels
  profiles ||--o{ browser_sessions : runs
  profiles ||--o{ launch_jobs : queued_in
  launch_batches ||--o{ launch_jobs : contains
  launch_jobs |o--o| browser_sessions : produces
  profiles |o--o{ profiles : cloned_from
  saved_filters ||--o{ launch_batches : used_by
  api_clients ||--o{ audit_log : acts

  profiles {
    text id PK
    text donut_id UK
    text name
    text persona_config
    text persona_format
    text engine_snapshot "JSON ApiProfile"
    text sync_state
    int row_version
  }
  tags { int id PK
    text name UK
    text namespace "generado: 'geo' de 'geo:es'"
    text color }
  launch_batches { text id PK
    text target_url
    text filter_json
    int stagger_ms
    int jitter_ms
    int max_concurrency
    text status }
  launch_jobs { text id PK
    int seq
    text status
    int attempt }
  browser_sessions { text id PK
    int cdp_port
    text ws_path
    text status }
```

### Quién es dueño de cada dato

| Dato | Fuente de verdad | Notas |
|---|---|---|
| `persona_config`, descripción, catálogo de tags, `cloned_from` | **Swarm Hub** | Donut no lo expone. |
| Asignación de tags a perfiles | **Swarm Hub**, espejada a `tags` en Donut | Así la UI de Donut también los muestra. Si alguien edita tags desde Donut, el Reconciler los importa cuando `donut.updated_at > profiles.donut_updated_at`. |
| Fingerprint, `wayfern_config`, proxy, versión del navegador, cookies, storage | **Donut** | Swarm Hub guarda solo un snapshot JSON (`engine_snapshot`) para mostrar y filtrar. |
| Estado de ejecución | **Donut + CDP** | `browser_sessions` es un registro derivado, que reconstruye el Watcher. |

### PostgreSQL

El mismo esquema lógico, con estos cambios: `uuid` en lugar de `TEXT`, `jsonb` para `engine_snapshot` y
`filter_json`, `timestamptz`, `citext` para `tags.name`, tipos `enum` para los estados, `tsvector` + índice GIN
(o `pg_trgm`) en lugar de FTS5, y `UNIQUE … WHERE` como índices parciales (ambos motores los soportan). Tiene
sentido pasar a Postgres solo si varios operadores comparten un Hub central. Para uso local en un solo equipo,
SQLite en modo WAL es suficiente y no necesita ningún proceso extra.

---

## 4. Filtrado avanzado por tags

### Filter AST (compartido entre UI, API y batches)

```ts
type Filter =
  | { and: Filter[] } | { or: Filter[] } | { not: Filter }
  | { tag: string }                      // tag exacto, case-insensitive
  | { tagNs: string }                    // cualquier tag "geo:*"
  | { text: string }                     // FTS sobre name + persona_config
  | { field: 'sync_state' | 'fingerprint_os' | 'proxy_id' | 'running', eq: string | boolean };
```

La UI lo construye con un query builder visual, y también acepta una sintaxis textual que se parsea al mismo AST:

```
tag:qa AND (tag:android OR tag:ios) AND NOT tag:banned AND geo:* AND "checkout flow"
```

### Compilación a SQL

Cada hoja se compila a un `EXISTS` correlacionado. Combinados con AND/OR/NOT funcionan igual en los dos dialectos
y aprovechan el índice `(tag_id, profile_id)`:

```sql
SELECT p.* FROM profiles p
WHERE p.deleted_at IS NULL
  AND EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
              WHERE pt.profile_id = p.id AND t.name = 'qa')
  AND (   EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
                  WHERE pt.profile_id = p.id AND t.name = 'android')
       OR EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
                  WHERE pt.profile_id = p.id AND t.name = 'ios'))
  AND NOT EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
                  WHERE pt.profile_id = p.id AND t.name = 'banned')
  AND EXISTS (SELECT 1 FROM profile_tags pt JOIN tags t ON t.id = pt.tag_id
              WHERE pt.profile_id = p.id AND t.namespace = 'geo')
  AND p.rowid IN (SELECT rowid FROM profiles_fts WHERE profiles_fts MATCH '"checkout flow"');
```

Los filtros se pueden guardar (`saved_filters`) y reutilizar en el Batch Launcher. El batch guarda una **copia**
del AST y la lista resuelta de perfiles (`launch_jobs`) en el momento de crearse, para que sea reproducible aunque
los tags cambien después.

---

## 5. Wrapper sobre Donut

### 5.1 Puerto `BrowserEngine` (`packages/engine`)

```ts
export interface BrowserEngine {
  readonly kind: 'donut';
  health(): Promise<EngineHealth>;                       // reachable, version, termsAccepted, port

  listProfiles(): Promise<EngineProfile[]>;
  getProfile(engineId: string): Promise<EngineProfile | null>;
  createProfile(spec: EngineProfileSpec): Promise<EngineProfile>;
  updateProfile(engineId: string, patch: Partial<EngineProfileSpec>): Promise<EngineProfile>;
  deleteProfile(engineId: string): Promise<void>;        // Donut lo manda a la papelera (30 días)

  exportStorageState(engineId: string): Promise<StorageState>;
  importStorageState(engineId: string, s: StorageState): Promise<void>;

  launch(engineId: string, opts: { url?: string; headless?: boolean }): Promise<LaunchResult>;
  stop(engineId: string): Promise<void>;
  runtimeStatus(engineId: string): Promise<{ running: boolean; pid?: number }>;
}

export interface EngineProfileSpec {
  name: string;
  tags: string[];                       // espejo de los tags del Hub
  proxyId?: string | null;
  vpnId?: string | null;                // excluyente con proxyId
  groupId?: string | null;
  fingerprint: { os?: 'windows'|'macos'|'linux'|'android'|'ios'; identityId?: string; overrides?: Record<string, unknown> };
  startUrls?: string[];
  dnsServer?: string | null;
  launchArgs?: string[];                // Donut aplica una allowlist; --remote-debugging-*, --proxy-* y --headless están reservados
  ephemeral?: boolean;
}

export interface LaunchResult {
  engineId: string;
  cdpPort: number;
  attached: boolean;                    // true = ya estaba corriendo
  headless: boolean;
}
```

Así el resto del sistema no conoce los DTOs de Donut, y cambiar de versión o de motor solo toca el adapter.

### 5.2 `DonutAdapter`: detalles de integración

- **Descubrimiento:** prueba `127.0.0.1:10108`. Si no responde, usa el puerto configurado (Donut cae a un puerto
  aleatorio si 10108 está ocupado y emite `api-port-conflict`). Si Donut no está corriendo, `health()` devuelve
  `unreachable` y la UI muestra un aviso bloqueante (opcionalmente con un botón para lanzar el ejecutable).
- **Token:** se configura una sola vez y se guarda en el keychain del SO (`@napi-rs/keyring`), nunca en la BD ni
  en el repo. No se registra en logs.
- **Mapeo de errores:**
  - 401 → `EngineAuthError`.
  - 403 → `EngineTermsNotAccepted`: la UI pide aceptar los términos de Wayfern en Donut.
  - 429 → se espera `Retry-After` y se reintenta (máximo 3 veces).
  - 404 → `EngineNotFound`: el Reconciler marca el perfil como `orphaned`.
  - 5xx o red → reintento con backoff exponencial.
- **Serialización:** un mutex por `engineId` evita, por ejemplo, un `update` y un `run` simultáneos sobre el mismo perfil.
- **Lanzamiento:** se llama a `POST /v1/profiles/{id}/run` con `{url, headless}`. Donut elige el puerto ligando
  `:0` y soltándolo, lo que deja una carrera conocida. Si el probe CDP falla con `EADDRINUSE` o timeout, el adapter
  hace `kill` y reintenta una vez.

### 5.3 Clonación (implementada en el wrapper)

```
POST /api/v1/profiles/{id}/clone
{ "name": "qa-es-02", "copy_persona": true, "copy_tags": true,
  "fingerprint": "new" | "same",          // por defecto "new"
  "proxy": "none" | "same" | { "proxy_id": "..." },   // por defecto "none"
  "copy_storage": false }                 // cookies/localStorage
```

1. `GET /v1/profiles/{src}` y se toma el `engine_snapshot`.
2. Se arma un `EngineProfileSpec` con la misma config (versión, OS, grupo, start_urls, DNS, launch_args, extension group).
   - `fingerprint: "new"` (por defecto): se quitan `identity_id` y `fingerprint` de `wayfern_config` y se conserva
     `os`, así que Donut genera una identidad nueva.
   - `"same"` duplica la identidad. Útil solo para QA de regresión, porque **dos perfiles con la misma
     identidad o el mismo proxy son vinculables entre sí**. La UI lo advierte.
3. Se crea el perfil en Donut (saga de §5.4) y en el Hub, con `cloned_from_id = src` y tags y persona copiados.
4. Si `copy_storage`: se hace `GET /storage-state` del origen y `POST /storage-state` al destino. El origen no
   puede estar corriendo, para tener un snapshot consistente.

### 5.4 Consistencia BD ↔ Donut (saga con `sync_state`)

No hay transacciones distribuidas ni idempotency keys en Donut, así que se sigue este orden:

| Operación | Pasos |
|---|---|
| **Crear** | 1) `INSERT profiles (sync_state='pending_create')` + tags en una transacción local. 2) `engine.createProfile`. 3) `UPDATE donut_id, engine_snapshot, sync_state='synced'`. Si 2 falla: `sync_state='error'` y el Reconciler reintenta. Antes de reintentar busca en `GET /v1/profiles` por nombre exacto (el nombre es único en el Hub) para no crear duplicados. |
| **Editar** | Solo campos del Hub (persona, descripción): transacción local y listo. Campos del motor o tags: transacción local con `pending_update` → `updateProfile` → `synced`. Concurrencia optimista con `row_version` (409 si no coincide). Si el perfil está corriendo, los cambios de proxy o fingerprint se aplican en el siguiente arranque y la UI lo indica. |
| **Eliminar** | Si está corriendo, primero `stop`. Luego `pending_delete` → `deleteProfile` → `deleted_at = now()` (soft delete, igual que la papelera de Donut). Un purge hace el borrado definitivo. |

---

## 6. Batch Launcher

### 6.1 API

```
POST /api/v1/batches
{
  "name": "smoke checkout ES",
  "filter": { "and": [ {"tag":"qa"}, {"tag":"geo:es"}, {"not":{"tag":"banned"}} ] },
  "target_url": "https://staging.example.com/checkout",
  "stagger_ms": 4000,          // delay base entre lanzamientos
  "jitter_ms": 1500,           // +- aleatorio, evita ráfagas sincronizadas
  "max_concurrency": 8,        // instancias vivas simultáneas de este batch
  "max_starting": 1,           // lanzamientos en curso a la vez (arranque de Chromium = pico de CPU)
  "cpu_ceiling_pct": 75,       // no lanzar si la CPU (media 5 s) supera esto
  "mem_floor_mb": 1500,        // no lanzar si queda menos RAM libre
  "est_mem_per_instance_mb": 450,
  "headless": false,
  "on_existing": "attach" | "skip" | "restart",
  "ready_timeout_ms": 30000,
  "max_attempts": 2
}
→ 202 { "batch_id": "...", "jobs": 23 }

GET  /api/v1/batches/{id}            # progreso + jobs + sesiones
POST /api/v1/batches/{id}/pause | /resume | /cancel
POST /api/v1/batches/{id}/stop-all   # kill de todas las instancias del batch
```

### 6.2 Algoritmo de escalonado con control de admisión

```ts
async function runBatch(batch: Batch) {
  const jobs = await db.jobs.queued(batch.id);            // orden: seq (estable, reproducible)
  for (const job of jobs) {
    if (batch.cancelled) break;
    await admission.waitUntil(() =>
      registry.runningCount(batch.id) < batch.maxConcurrency &&
      registry.startingCount() < batch.maxStarting &&
      metrics.cpu5s() < batch.cpuCeilingPct &&
      metrics.freeMemMb() - batch.estMemPerInstanceMb > batch.memFloorMb,
      { pollMs: 500, signal: batch.abort });

    void launchJob(job);                                   // no se espera aquí: el arranque se solapa con el delay
    await sleep(batch.staggerMs + randInt(-batch.jitterMs, batch.jitterMs), batch.abort);
  }
}

async function launchJob(job: Job) {
  await db.jobs.mark(job.id, 'launching');
  try {
    const r = await engine.launch(job.engineId, { url: job.targetUrl, headless: job.headless });
    const ver = await cdpProbe(r.cdpPort, job.readyTimeoutMs);   // GET :port/json/version hasta 200
    const s = await registry.register({ job, cdpPort: r.cdpPort, wsPath: new URL(ver.webSocketDebuggerUrl).pathname,
                                        browser: ver.Browser, attached: r.attached });
    await db.jobs.mark(job.id, 'running', { sessionId: s.id });
    events.emit('session.started', s);
  } catch (e) {
    if (job.attempt < job.maxAttempts && isRetryable(e)) await db.jobs.requeue(job.id);
    else await db.jobs.mark(job.id, 'failed', { error: String(e) });
  }
}
```

- **Por qué no `batch/run` de Donut:** no vimos parámetros de delay ni de recursos. Si una versión futura los
  agrega, `DonutAdapter` puede delegar sin cambiar la API del Hub.
- **Durabilidad:** jobs y batches viven en la BD. Al reiniciar el Hub, los jobs en `launching` se resuelven con
  `runtimeStatus` + probe CDP, y los `queued` se reanudan si el batch estaba `running`.
- **Límite global:** además del límite por batch, hay un `global.max_instances` en la configuración, para que
  varios batches simultáneos no saturen la máquina.
- **Referencia de recursos:** cada Chromium con una pestaña usa ~300–600 MB y tiene un pico de CPU de 1–3 s al
  arrancar. Por eso `max_starting=1` y `stagger_ms` de 3–5 s son buenos valores por defecto en un equipo de 16 GB.

---

## 7. Exposición de CDP para microservicios

### 7.1 Registro de sesiones

```
GET /api/v1/sessions?filter=<url-encoded AST o query textual>&batch_id=&status=running
GET /api/v1/sessions/{session_id}
GET /api/v1/profiles/{id}/session             # sesión activa del perfil (404 si no hay)
GET /api/v1/events                            # SSE: session.started | session.ended | batch.progress | profile.updated
```

```json
{
  "session_id": "01JF…",
  "profile": { "id": "…", "name": "qa-es-02", "tags": ["qa","geo:es"], "persona_config": "…" },
  "batch_id": "01JF…",
  "status": "running",
  "browser": "Chrome/158.0.…",
  "started_at": "2026-12-07T10:22:31Z",
  "cdp": {
    "ws_url": "ws://127.0.0.1:8790/cdp/01JF…",
    "http_url": "http://127.0.0.1:8790/cdp/01JF…/json",
    "direct": { "port": 53417, "ws_url": "ws://127.0.0.1:53417/devtools/browser/…" }
  }
}
```

`persona_config` solo se incluye si el token tiene el scope `profiles:read_persona`. `direct` solo se incluye para
clientes en loopback con el scope `cdp:direct`.

Uso desde un microservicio:

```ts
const s = await (await fetch(`${HUB}/api/v1/sessions/${id}`, { headers: { authorization: `Bearer ${T}` } })).json();
const browser = await chromium.connectOverCDP(s.cdp.ws_url, { headers: { authorization: `Bearer ${T}` } });
```

### 7.2 CDP Gateway (`WS /cdp/:session_id`)

- Autentica en el upgrade (`Authorization: Bearer` o `?token=` para clientes que no envían headers). Requiere el
  scope `cdp:connect` y comprueba que la sesión esté `running`.
- Abre un WS hacia `ws://127.0.0.1:<cdp_port><ws_path>` y hace pipe de frames sin parsearlos (latencia mínima).
- **Reescribe `Host` a `127.0.0.1:<port>`.** Chromium rechaza peticiones a `/json/*` con un Host que no sea
  `localhost` ni una IP (protección contra DNS rebinding). Esto pasa con clientes en Docker que usan
  `host.docker.internal`.
- `GET /cdp/:id/json/version` y `/json/list` se reenvían reescribiendo `webSocketDebuggerUrl` hacia la URL del
  gateway, para que `connectOverCDP(http_url)` y Puppeteer `browserURL` funcionen sin cambios.
- Por cada conexión se registran `client_id`, sesión y duración en `audit_log`. Si la sesión termina, se cierran
  todas sus conexiones con el código 1001.

### 7.3 Seguridad

Un endpoint CDP da control total del navegador: cookies, sesiones iniciadas, ejecución de JS. Hay que tratarlo
como una credencial.

- El Hub escucha en `127.0.0.1` por defecto. Para exponerlo a contenedores u otra máquina hay que configurar
  `bind` de forma explícita, y en ese caso es obligatorio usar TLS (o un túnel WireGuard/SSH) y tokens.
- Los tokens van por cliente en `api_clients` (se guarda el hash argon2id), con scopes `profiles:read`,
  `profiles:write`, `profiles:read_persona`, `batches:run`, `sessions:read`, `cdp:connect` y `cdp:direct`.
- Los puertos CDP de Donut **nunca** se reenvían a `0.0.0.0`. Solo se accede a través del gateway.
- La UI usa una cookie de sesión `SameSite=Strict` y comprueba `Origin` para evitar CSRF desde otras pestañas.
  Nota: Donut usa `CorsLayer::permissive()`, así que su token tampoco debe salir de la máquina.

---

## 8. API REST del Hub (resumen)

| Método | Ruta | Descripción |
|---|---|---|
| GET | `/api/v1/profiles?filter=&sort=&cursor=` | Lista con filtro avanzado y paginación por cursor |
| POST | `/api/v1/profiles` | Crear perfil (tags, persona, spec del motor) |
| GET/PATCH/DELETE | `/api/v1/profiles/{id}` | Leer, editar (`If-Match: row_version`) o eliminar |
| POST | `/api/v1/profiles/{id}/clone` | Clonar (§5.3) |
| POST | `/api/v1/profiles/bulk` | `{ids \| filter, add_tags, remove_tags, set_proxy, delete}` |
| POST | `/api/v1/profiles/{id}/launch` · `/stop` | Lanzamiento individual (pasa por el mismo admission controller) |
| GET/POST/PATCH/DELETE | `/api/v1/tags[/{id}]` | Catálogo de tags. Renombrar re-espeja los tags a Donut en segundo plano |
| GET/POST/DELETE | `/api/v1/filters[/{id}]` | Filtros guardados |
| — | `/api/v1/batches…` | §6.1 |
| — | `/api/v1/sessions…`, `/api/v1/events`, `WS /cdp/:id` | §7 |
| GET | `/api/v1/engine/health` | Estado de Donut (conectado, versión, términos, puerto) |
| GET | `/api/v1/openapi.json` | Contrato del Hub |

---

## 9. Calidad y operación

- **Contract tests:** CI descarga `/v1/openapi.json` de la versión de Donut fijada (`DONUT_VERSION=0.37.1`),
  regenera `donut-client` y falla si hay un diff que no se ha revisado. Los tests de integración del adapter corren
  contra Prism con ese mismo OpenAPI.
- **Smoke E2E (manual o nightly):** Donut real → crear perfil → `launch` → `connectOverCDP` vía gateway →
  `page.goto` → `stop` → `delete`.
- **Observabilidad:** logs JSON con `pino` y métricas en `/metrics` (formato Prometheus, opcional): instancias
  vivas, latencia de arranque p50/p95, fallos por causa y CPU/RAM en el momento de admisión.
- **Backups:** con SQLite basta copiar el archivo `.db` en WAL checkpoint. Los perfiles del navegador los respalda
  Donut, que tiene sincronización propia (`donut-sync`, self-hostable).

---

## 10. Riesgos y decisiones abiertas

| Riesgo | Mitigación |
|---|---|
| **Licencia AGPL-3.0 de Donut**, más `commercial_license.rs` y los términos propios de Wayfern (gate 403). | Integrar por HTTP sin modificar ni enlazar el código mantiene a Swarm Hub como programa separado. Si se hace fork o se parchea Donut, ese fork queda bajo AGPL (incluida la obligación de ofrecer el código a usuarios en red). **Antes de un uso comercial o multi-puesto, revisar con legal** la licencia, `commercial_license.rs` y los términos de Wayfern. |
| Donut no tiene modo headless/daemon: requiere la app de escritorio abierta. | v1 es de escritorio. Para granjas en servidor: VM con escritorio virtual, o proponer upstream un modo daemon (el archivo `donut-browser-daemon` del repo está vacío). |
| La API de Donut cambia entre versiones (ya eliminó Camoufox). | Versión fija + contract tests + todo el acoplamiento aislado en `DonutAdapter`. |
| Carrera en la asignación de puerto CDP. | Probe + un reintento (§5.2). |
| Clonar fingerprint o proxy vincula cuentas entre sí. | Valores por defecto seguros (`new` / `none`) y advertencia en la UI. |
| Tags editados en dos sitios (UI de Donut y Hub). | El Hub es el maestro. El Reconciler importa cambios más nuevos de Donut y registra el conflicto en `audit_log`. |
| Uso multi-cuenta frente a los términos de servicio de las plataformas objetivo. | Fuera del alcance técnico, pero conviene documentar en el README el uso previsto (QA en entornos propios o autorizados, cuentas gestionadas legítimamente). |

### Upstream PRs sugeridos a Donut (opcionales)

1. `POST /v1/profiles/{id}/clone`, que expone el `clone_profile` interno.
2. Exponer `note` en `ApiProfile` y `UpdateProfileRequest`.
3. Parámetros `stagger_ms` / `max_concurrency` en `batch/run`.
4. Modo daemon sin UI.

---

## 11. Plan de implementación

| Fase | Contenido | Resultado |
|---|---|---|
| **1** | Monorepo, `donut-client` generado, `DonutAdapter.health/list/create/update/delete`, esquema + migraciones, CRUD de perfiles y tags, Reconciler básico | CRUD completo sincronizado con Donut |
| **2** | Filter AST + compilador + FTS, filtros guardados, bulk tag, clonación | Gestión avanzada |
| **3** | LaunchOrchestrator + admission controller + SessionRegistry/Watcher + SSE | Batch Launcher funcional |
| **4** | CDP Gateway, `api_clients` y scopes, audit log, OpenAPI del Hub | Integración con microservicios |
| **5** | UI pulida (tabla virtualizada, editor de persona, panel de batch en vivo), empaquetado Tauri opcional, smoke E2E nightly | v1 |
