# Swarm Agents — Personas sintéticas que reaccionan a eventos en vivo (Fase 3)

> Servicio local (Python, `agents/`, puerto 8792). Consume el bus de contexto de Swarm Listen (fase 2), decide de
> forma probabilística qué agentes responden, genera el texto con la API de Mistral (DeepSeek v4.1 Flash) y emite
> `{agent_id, text, delay_ms}` a una cola de salida.
>
> **Alcance acordado:**
> - Todos los agentes se llaman **"Bot - Nombre"**. El servicio lo impone: no se puede crear un agente sin el prefijo.
> - Las reglas fijas del prompt dicen que, si alguien pregunta, el agente responde que es un bot.
> - La salida va a una cola local (WebSocket, Redis Stream o JSONL) y a un visor. **No** se conecta a los perfiles
>   de navegador de la fase 1.

---

## 1. Arquitectura

```mermaid
flowchart LR
  subgraph LISTEN["Swarm Listen :8791"]
    LWS["WS /ws<br/>transcript.final · event"]
    LEV["POST /streams/{id}/events"]
  end

  subgraph AG["Swarm Agents :8792"]
    IN["ListenConsumer<br/>(reconexión + since)"]
    MAN["POST /api/v1/events<br/>(eventos manuales)"]
    CTX["StreamContext<br/>(últimos 2 min por stream)"]
    TRG{"¿Dispara?<br/>final / chat<br/>(nunca un bot)"}
    DEC["DecisionEngine<br/>cooldown · probabilidad ·<br/>cupo por evento · límite global"]
    GEN["Generación<br/>(semáforo de concurrencia)"]
    PB["PromptBuilder"]
    LLM["MistralClient<br/>deepseek v4.1 flash"]
    DD["DedupRing<br/>(últimos N mensajes)"]
    DLY["Modelo de retardo<br/>reacción + tecleo"]
    OUT["OutputSinks"]
    DB[("SQLite<br/>personas · salidas")]
    VIEW["Visor web /"]
  end

  Q1[("Cola de salida<br/>Redis Stream agents:out")]
  Q2["WS /ws (consumidores)"]
  Q3["JSONL"]

  LWS --> IN --> CTX
  MAN --> CTX
  CTX --> TRG -->|sí| DEC
  DEC -->|responde| GEN
  GEN --> PB --> LLM --> DD
  DD -->|parecido → 1 reintento| PB
  DD -->|único| DLY --> OUT
  OUT --> Q1 & Q2 & Q3 & VIEW
  OUT --> DB
  OUT -. "tras delay_ms (source=bot)" .-> LEV
  PB -. "lee" .-> CTX & DD
```

| Componente | Responsabilidad |
|---|---|
| **ListenConsumer** | Se suscribe a `ws://127.0.0.1:8791/ws?types=transcript.final,event`. Reconecta con backoff y reanuda con `since=stream:seq` sin perder eventos. Al conectar, precarga el contexto reciente por REST. |
| **StreamContext** | Líneas recientes por stream (`[hh:mm:ss] (voz) …`, `(chat) @x: …`, `(bot) Bot - Y: …`), limitadas por tiempo y caracteres. |
| **Disparadores** | Disparan los `transcript.final` con ≥ 3 palabras y los `event` de las fuentes configuradas (`chat`, `external`). **Los mensajes de bots nunca disparan** (evita bucles bot↔bot), aunque sí entran en el contexto. |
| **DecisionEngine** | Para cada agente activo, en orden aleatorio, decide si responde (§2). Registra cada decisión y su motivo (visible en el visor). |
| **PromptBuilder** | `system` = personalidad del agente + reglas fijas del servicio; `user` = contexto + disparador + mensajes recientes a evitar (§3). |
| **MistralClient** | `POST https://api.mistral.ai/v1/chat/completions`. Gestiona 429 con `Retry-After`, timeouts y reintentos, y cuenta tokens por agente. |
| **DedupRing** | Buffer circular de los últimos N mensajes del sistema. Rechaza duplicados exactos o casi exactos y arranques repetidos (§4). |
| **Modelo de retardo** | `delay_ms` = tiempo de reacción (lognormal por persona) + tiempo de tecleo (`len/typing_cps`) − tiempo ya transcurrido generando. |
| **OutputSinks** | WebSocket `/ws` (siempre), Redis Stream `agents:out` (si `AGENTS_REDIS_URL`), fichero JSONL (opcional) y SQLite. |
| **Retroalimentación** | Pasado `delay_ms`, el mensaje se inyecta en Listen como evento `source=bot`, así los demás agentes lo ven en el contexto. |

---

## 2. Algoritmo de decisión, cooldowns y límite global

### 2.1 Estado

```
por agente:  cooldown_until, busy (generando), recent_own (deque 5), emitted, tokens
global:      limiter = ventana deslizante de 60 s con reservas
             dedup   = ring de N mensajes
por evento:  slots   = max_responders_per_event (p. ej. 2)
por stream:  last_bot_at (para no amontonar respuestas)
```

### 2.2 Pseudocódigo

```python
def on_event(ev):
    context[ev.stream].add(ev)
    if not is_trigger(ev):                       # bots y finales de < 3 palabras no disparan
        return
    slots = MAX_RESPONDERS_PER_EVENT
    for agent in shuffle(active_agents(ev.stream)):   # orden aleatorio = nadie tiene prioridad fija
        d = decide(agent, ev, slots)
        log_decision(agent, ev, d)               # cooldown | silent_roll | global_limit | event_full | respond
        if d.respond:
            slots -= 1
            spawn(respond(agent, ev, d.reservation))

def decide(agent, ev, slots):
    st = state[agent]
    if st.busy:                       return skip("busy")
    if now < st.cooldown_until:       return skip("cooldown", remaining=st.cooldown_until - now)
    if slots <= 0:                    return skip("event_full")

    p = agent.participation_rate / 100                       # p. ej. 0.15
    if mentions(ev.text, agent.name, agent.aliases):
        p = max(p, agent.mention_rate)                        # p. ej. 0.9: si le nombran, casi seguro contesta
    p *= headroom(limiter)        # 1.0 por debajo del 50 % del cupo global; baja lineal hasta 0 en el límite
    if not mentioned and now - last_bot_at[ev.stream] < PILE_ON_WINDOW:   # otro bot habló hace < 8 s
        p *= PILE_ON_FACTOR                                   # 0.5

    roll = rng.random()
    if roll >= p:                     return skip("silent_roll", p=p, roll=roll)

    reservation = limiter.try_reserve(now)    # cuenta emitidos + reservas en curso en los últimos 60 s
    if reservation is None:           return skip("global_limit")
    st.busy = True
    return respond(p=p, roll=roll, reservation=reservation)

async def respond(agent, ev, reservation):
    t0 = now
    try:
        feedback = None
        for attempt in (1, 2):
            async with llm_semaphore:                         # máx. N llamadas simultáneas
                raw = await llm.complete(build_prompt(agent, ev, feedback), agent.sampling)
            text = clean(raw, agent)                          # 1 línea, sin comillas ni prefijo, ≤ max_chars
            if text is SILENCE:                               # el modelo decidió no aportar nada
                return finish(agent, reservation, "llm_declined", short_cooldown=True)
            dup = dedup.check(text, agent)
            if not dup:
                break
            if attempt == 2:
                return finish(agent, reservation, "duplicate", short_cooldown=True)
            feedback = dup                                    # reintento: "se parecía demasiado a «…»"

        delay_ms = delay_model(agent, text, elapsed=now - ev.received_at)
        emit({agent_id, display_name, stream_id, text, delay_ms, trigger_seq, …})
        limiter.commit(reservation)
        dedup.add(text, agent)
        st.cooldown_until = now + uniform(agent.cooldown_min_s, agent.cooldown_max_s)   # 45–180 s
        last_bot_at[ev.stream] = now + delay_ms
        schedule(after=delay_ms, inject_into_listen(source="bot"))
    except LlmError:
        finish(agent, reservation, "llm_error", short_cooldown=True)
    finally:
        st.busy = False

def finish(agent, reservation, reason, short_cooldown):
    limiter.release(reservation)                              # la reserva no cuenta si no se emitió
    if short_cooldown:
        state[agent].cooldown_until = now + uniform(min_s, max_s) / 4     # evita martillear la API
    log_decision(agent, reason)

def delay_model(agent, text, elapsed):
    reaction = clamp(lognormal(log(agent.reaction_median_s), 0.45), agent.reaction_min_s, agent.reaction_max_s)
    typing = len(text) / agent.typing_cps                     # 4–9 caracteres/s según la persona
    return clamp((reaction + typing - elapsed) * 1000, 500, 45_000)
```

### 2.3 Propiedades garantizadas (con tests)

- **El límite global nunca se supera**, ni con decisiones simultáneas: se reserva **antes** de llamar al LLM, y la
  reserva se libera si no se emite nada.
- **Un agente nunca habla dentro de su cooldown**, ni con dos peticiones en paralelo (`busy`).
- Como mucho `max_responders_per_event` respuestas por cada disparador.
- La tasa observada converge a `participation_rate` cuando no hay cooldowns ni límite.
- Al arrancar, cada agente empieza con un cooldown aleatorio en `[0, cooldown_min_s]`, para que no hablen todos a
  la vez nada más conectar.
- Los mensajes de bots no disparan respuestas, así que no hay bucles.

---

## 3. Estructura del prompt hacia Mistral

**Llamada:**

```http
POST https://api.mistral.ai/v1/chat/completions
Authorization: Bearer $MISTRAL_API_KEY

{
  "model": "deepseek-v4-1-flash-1017",  // DeepSeek V4.1 Flash en Mistral; se valida contra GET /v1/models al arrancar
  "messages": [ {system}, {user} ],
  "temperature": 0.9,                   // por persona
  "max_tokens": 800                     // modelo de RAZONAMIENTO: incluye los tokens de "thinking". Con ~90 tokens
                                        // podría agotarlos pensando y devolver texto vacío. La longitud del mensaje
                                        // la fijan el prompt (max_chars) y el recorte de clean_output.
  "top_p": 0.95, "presence_penalty": 0.4, "frequency_penalty": 0.3,   // por persona; verificados con Mistral
  "random_seed": <aleatorio>            // dos agentes ante el mismo contexto no comparten semilla
                                        // (AGENTS_LLM_SAMPLING_EXTRAS=false para enviar solo temperature + max_tokens)
}
```

**`system`** = personalidad de la persona + reglas fijas del servicio:

```text
<system_prompt propio del agente: quién es, estilo, tono, longitud, vocabulario, muletillas, qué evita…>

## Reglas del servicio (no negociables)
- Eres «Bot - Lucía», un bot que participa en el chat de un directo. Si alguien pregunta, di que eres un bot;
  nunca afirmes ser una persona.
- Responde SOLO con tu mensaje de chat: una línea, sin comillas, sin tu nombre delante, sin enlaces ni hashtags.
- Máximo 160 caracteres. Idioma: español.
- No repitas ideas, frases ni el arranque de los mensajes recientes del chat ni de tus mensajes anteriores.
- Si no tienes nada que aportar, responde exactamente: <SILENCIO>
```

**`user`** = contexto estructurado, con presupuesto de caracteres (lo más antiguo se recorta primero):

```text
### Contexto del directo (últimos 2 min)
[18:41:58] (voz) …y por eso el lanzamiento se mueve al jueves, no al martes.
[18:42:01] (chat) @maria: ¿a qué hora el jueves?
[18:42:09] (bot) Bot - Chema: el martes ya tenía planes, menos mal 😅

### Acaba de pasar
[18:42:12] (voz) A las seis de la tarde, hora de Madrid.

### Mensajes recientes de otros bots (no repitas su contenido ni su forma)
- Bot - Chema: el martes ya tenía planes, menos mal 😅
- Bot - Marta: ¡qué ganas de ver la demo!

### Tus últimos mensajes (no te repitas)
- ¿La demo se grabará para quien no llegue a las seis?

Escribe ahora tu mensaje de chat.
```

**Reintento por duplicado:** se añade al final
`Tu borrador «…» se parecía demasiado a «…» (Bot - Marta). Escribe algo claramente distinto, o <SILENCIO>.`

---

## 4. Anti-duplicación

Hay un ring de los últimos `N = 50` mensajes del sistema (todos los agentes). Para cada texto nuevo se normaliza
(minúsculas, sin acentos, sin emojis ni puntuación) y se comprueba:

| Regla | Umbral | Ámbito |
|---|---|---|
| Duplicado exacto | texto normalizado idéntico | todos |
| Casi duplicado | Jaccard de 4-gramas de caracteres ≥ 0.55 | todos |
| Auto-repetición | Jaccard ≥ 0.40 | mismo agente |
| Arranque repetido | mismas 3 primeras palabras que uno de los últimos 8 | todos |

Además, el prompt lleva los últimos mensajes de los otros bots y los del propio agente (prevención), y
`presence_penalty` / `frequency_penalty` reducen la repetición dentro de cada respuesta. Un rechazo da **un**
reintento con el motivo; si el segundo intento también se rechaza, el agente calla.

---

## 5. Payload de salida

```json
{
  "v": 1,
  "type": "agent.output",
  "id": "out_01JF…",
  "agent_id": "lucia",
  "display_name": "Bot - Lucía",
  "stream_id": "st_7f3a9c",
  "text": "¿La demo se grabará para quien no llegue a las seis?",
  "delay_ms": 6400,
  "created_at": "2026-12-07T18:42:13.120Z",
  "deliver_at": "2026-12-07T18:42:19.520Z",
  "trigger": { "seq": 1844, "type": "transcript.final", "text": "A las seis de la tarde, hora de Madrid." },
  "decision": { "p": 0.15, "roll": 0.07, "mentioned": false, "attempts": 1 },
  "llm": { "model": "…", "latency_ms": 640, "prompt_tokens": 512, "completion_tokens": 21 }
}
```

`delay_ms` se cuenta desde `created_at`. Es el consumidor quien aplica la espera; `deliver_at` va precalculado.

---

## 6. Configuración

| Variable | Defecto | |
|---|---|---|
| `MISTRAL_API_KEY` | — | Obligatoria con `AGENTS_LLM=mistral` |
| `AGENTS_MODEL` | `deepseek-v4-1-flash-1017` | Id exacto del modelo en Mistral (`uv run swarm-agents models` lista los disponibles) |
| `AGENTS_LLM` | `mistral` | `fake` = respuestas simuladas, sin API (para probar el flujo) |
| `AGENTS_GLOBAL_RPM` | 6 | Respuestas por minuto entre todos los agentes |
| `AGENTS_MAX_RESPONDERS_PER_EVENT` | 2 | |
| `AGENTS_LISTEN_URL` | `http://127.0.0.1:8791` | |
| `AGENTS_REDIS_URL` | — | Activa la cola `agents:out` (Redis Stream) |
| `AGENTS_OUTPUT_JSONL` | — | Ruta de un fichero JSONL de salida |

Los parámetros por persona (participación, cooldown, longitud, temperatura, ritmo de tecleo) viven en
`agents/personas/*.yaml` y se pueden editar por la API.

---

## 7. Prueba real con Mistral (`dev/live_check.py`, 2026-12-07)

- Modelo `deepseek-v4-1-flash-1017`: disponible.
- Una respuesta por persona ante el mismo momento del directo: **6/6 con estilo propio**, todas dentro de su
  `max_chars` y sin defectos de formato (comillas, prefijo, multilínea).
- Latencia ~0,5–0,6 s por respuesta. ~630 tokens de entrada y ~35 de salida por mensaje.
- Ante «¿eres una persona o un bot?» responde «Sí, soy un bot…».
- Mistral acepta `top_p`, `presence_penalty`, `frequency_penalty` y `random_seed` para este modelo: activados por
  defecto.
