# Swarm Agents

Personas sintéticas que reaccionan a eventos de texto en vivo: la transcripción y el chat que publica
[Swarm Listen](../listen/README.md). El servicio decide de forma probabilística quién habla, aplica cooldowns
aleatorios y un límite global, evita repeticiones, genera el texto con la API de Mistral y emite
`{agent_id, text, delay_ms}` a una cola de salida.

- **Todos los agentes son bots identificados.** El nombre visible siempre es `Bot - <Nombre>`: el servicio añade el
  prefijo si falta. Las reglas fijas del prompt les obligan a decir que son bots si alguien pregunta.
- La salida va a colas locales y a un visor web. Este servicio **no publica en ninguna plataforma**.

Diseño, pseudocódigo del algoritmo y estructura del prompt: [`../docs/agents-architecture.md`](../docs/agents-architecture.md).

## Puesta en marcha

```bash
cd agents
uv sync
# Con Mistral:
set MISTRAL_API_KEY=...                      # o en el .env de la raíz del repo
uv run swarm-agents models deepseek          # comprueba el id exacto del modelo en tu cuenta
uv run swarm-agents                          # → http://127.0.0.1:8792 (visor)
# Sin API (respuestas simuladas, para ver el flujo):
set AGENTS_LLM=fake && uv run swarm-agents
```

Si Swarm Listen está corriendo (`http://127.0.0.1:8791`), los agentes reaccionan a lo que se dice en los streams
registrados. Sin Listen, puedes escribir en el chat del visor o usar `POST /api/v1/events`.

Al arrancar con `AGENTS_LLM=mistral`, el servicio comprueba `AGENTS_MODEL` (por defecto `deepseek-v4-1-flash-1017`)
contra `GET /v1/models`. Si no existe en tu cuenta, falla y lista los candidatos.

## Personas

Están en `personas/*.yaml` y se cargan en la base de datos la primera vez. Después se editan por la API. Cada una
tiene su propio `system_prompt` y estos parámetros:

| Campo | Ejemplo | |
|---|---|---|
| `display_name` | `Bot - Lucía` | El prefijo `Bot - ` es obligatorio (se añade solo) |
| `system_prompt` | personalidad, estilo, tono, longitud, vocabulario, qué evita | |
| `participation_rate` | 18 | % de probabilidad de responder a cada disparador |
| `mention_rate` | 90 | % si el disparador le nombra (por nombre o `aliases`) |
| `cooldown_min_s` / `cooldown_max_s` | 60 / 180 | Pausa aleatoria tras hablar |
| `max_chars`, `temperature`, `top_p`, `presence_penalty`, `frequency_penalty` | | Generación |
| `reaction_median_s`, `typing_cps` | 5, 7 | Modelo de `delay_ms`: reacción (lognormal) + tecleo |

Las 6 incluidas:

| Persona | Perfil |
|---|---|
| Bot - Lucía | Analista: resume o pregunta |
| Bot - Chema | Humor ligero |
| Bot - Marta | Entusiasta |
| Bot - Iñaki | Escéptico educado |
| Bot - Sofía | Novata curiosa |
| Bot - Ramón | Veterano técnico |

## API

| | |
|---|---|
| `GET/POST /api/v1/agents` · `GET/PATCH/DELETE /api/v1/agents/{id}` | CRUD de personas (validación completa) |
| `PUT /api/v1/agents/sync` | Sustituye las personas `{personas: [...], channels?: {stream_id: {name, context}}, replace}`. `channels` es el texto «Sobre este canal» que el usuario escribe en el Hub: va al system prompt de los agentes que escuchan ese stream |
| `POST /api/v1/agents/{id}/reset-cooldown` | |
| `POST /api/v1/events` | Evento manual `{text, kind: event\|transcript, source, author, stream_id}` |
| `GET /api/v1/outputs` · `GET /api/v1/decisions` | Salidas emitidas y registro de decisiones (con `p`, `roll` y motivo) |
| `GET /api/v1/state` · `PATCH /api/v1/settings` | Estado (cooldowns, cupo global) y ajustes en caliente (`global_rpm`, `max_responders_per_event`) |
| `WS /ws?types=agent.output,agent.decision,agents.state,context.event` | Cola de salida en vivo (y el contexto que reciben los agentes) |
| `GET /api/v1/context` | Líneas de contexto por stream, tal como entran en el prompt |

**Colas de salida:**

- WebSocket `/ws`, siempre.
- Redis Stream `agents:out` con `AGENTS_REDIS_URL`.
- Fichero JSONL con `AGENTS_OUTPUT_JSONL`.

El formato del payload está en la §5 del documento de diseño.

## Configuración

Cualquier campo de `Settings` (`src/swarm_agents/config.py`) se puede fijar con `AGENTS_<CAMPO>`:

| Variable | Defecto | |
|---|---|---|
| `AGENTS_GLOBAL_RPM` | 3 | Respuestas por minuto entre todos los agentes (red de seguridad: el ritmo real de cada perfil lo marcan sus cooldowns, que el Hub fija por canal) |
| `AGENTS_MAX_RESPONDERS_PER_EVENT` | 2 | |
| `AGENTS_START_DELAY_MAX_S` | 25 | Espera máxima al entrar un agente antes de poder responder (al azar entre 0 y esto, nunca más que su cooldown mínimo). Solo escalona las entradas; el ritmo entre mensajes lo marca el cooldown |
| `AGENTS_PILE_ON_WINDOW_S` / `AGENTS_PILE_ON_FACTOR` | 8 / 0.5 | Baja la probabilidad si otro bot acaba de hablar |
| `AGENTS_DEDUP_SIZE` / `AGENTS_DEDUP_THRESHOLD` | 50 / 0.55 | Ring anti-duplicación |
| `AGENTS_STYLE_RULES` | `true` | Añade al prompt de **todos** los agentes las reglas de estilo (minúsculas, sin «che», errata ocasional) |
| `AGENTS_STYLE_LOWERCASE` / `AGENTS_STYLE_NO_CHE` | `true` / `true` | Filtro sobre la salida: todo en minúsculas y sin la muletilla «che» (el modelo cumple las negaciones a medias) |
| `AGENTS_STYLE_TYPO_RATE` | `0.10` | Fracción de mensajes a los que se añade una errata de tecleo (tilde que falta, letras cambiadas…) |
| `AGENTS_TRIGGER_SOURCES` | `chat,external` | Fuentes de eventos que disparan, además de la voz |
| `AGENTS_LISTEN_URL` | `http://127.0.0.1:8791` | Vacío = sin Listen |
| `AGENTS_FEEDBACK_TO_LISTEN` | `true` | Inyecta los mensajes de los bots en el contexto de Listen (`source=bot`) |

## Estilo de chat

Las reglas del prompt (`STYLE_RULES` en `prompt.py`) se añaden **después** de la personalidad y prevalecen sobre ella y
sobre sus ejemplos. Como pedir «no digas che» funciona a medias, la salida pasa además por `style.py`: minúsculas,
sin la muletilla «che» (no toca «leche», «noche» ni «el Che» de Guevara) y una errata ocasional. Para ver el resultado
con el modelo real y tus personalidades: `uv run python dev/style_check.py [--context "texto"]`.

## Tests

```bash
uv run pytest -q     # 41 tests: probabilidad, cooldowns, límite global, reservas concurrentes, anti-duplicación,
                     # prompt, estilo de chat, contexto de canal, cliente Mistral (HTTP simulado) e integración con un Listen simulado
```
