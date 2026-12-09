<div align="center">

<img src="docs/assets/banner.svg" alt="Swarm Hub: local-first orchestration for isolated browser profiles, live stream transcription and AI chat personas" width="100%"/>

<br/>

[![License: MIT](https://img.shields.io/badge/license-MIT-a78bfa?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A524-5fa04e?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![pnpm](https://img.shields.io/badge/pnpm-10-f69220?style=for-the-badge&logo=pnpm&logoColor=white)](https://pnpm.io)
[![Python](https://img.shields.io/badge/python-3.12-3776ab?style=for-the-badge&logo=python&logoColor=white)](https://www.python.org)
[![TypeScript](https://img.shields.io/badge/typescript-7-3178c6?style=for-the-badge&logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![React](https://img.shields.io/badge/react-19-149eca?style=for-the-badge&logo=react&logoColor=white)](https://react.dev)
[![CUDA](https://img.shields.io/badge/whisper-on%20GPU-76b900?style=for-the-badge&logo=nvidia&logoColor=white)](listen/README.md)
[![100% local](https://img.shields.io/badge/runs-100%25%20local-0d1226?style=for-the-badge&logo=sqlite&logoColor=7dd3fc)](#-security)

**[Features](#-features)** ·
**[Architecture](#-architecture)** ·
**[Quick start](#-quick-start)** ·
**[Desktop launcher](#-desktop-launcher)** ·
**[API](#-api)** ·
**[Security](#-security)**

</div>

---

**Swarm Hub** is a local control center for fleets of isolated browser profiles, built on top of
[Donut Browser](https://github.com/donutbrowser/donutbrowser). Use it for QA and multi-account work: launch dozens of
fingerprinted Chromium profiles in staggered batches and connect to any of them over CDP.

It also comes with an AI stack that runs on your own machine. **Listen** transcribes live streams on your GPU.
**Agents** turns that into chat messages written by synthetic personas, each clearly labelled as a bot.
**Jev 1.14** reviews every draft before it goes out, and **Worker** types the approved ones into the stream chat from
that profile's real browser session.

The Hub keeps its data in a local SQLite file, and every API listens on `127.0.0.1`.

> [!NOTE]
> All personas identify themselves as bots. Every display name starts with `Bot - ` (the service adds the prefix if
> it is missing), and the fixed prompt rules make them say they are bots whenever someone asks.

## ✨ Features

<table>
<tr>
<td width="50%" valign="top">

### 🧬 Profiles
Create, edit, clone and delete isolated profiles. Each one has tags and a free-form persona field (plain text,
Markdown, JSON or YAML). When you clone a profile you choose whether it keeps the same fingerprint or gets a new
one, and whether its proxy, storage, tags and persona are copied too.

</td>
<td width="50%" valign="top">

### 🔎 Search filters
Filter profiles with a small query language:

```text
qa geo:es (android OR ios) -banned "checkout" is:running
```

The same filters work in the UI, in the REST API (`?q=`) and in bulk actions.

</td>
</tr>
<tr>
<td valign="top">

### 🚀 Batch launcher
Launch profiles in staggered batches, with a delay plus jitter between each one. A new launch only starts when
**concurrency, CPU, RAM and the global limit** all allow it. You can pause, resume or cancel a batch, and failed
launches are retried. Batches are named automatically as `channel · date · code`.

</td>
<td valign="top">

### 🔌 CDP gateway
Every open browser gets a WebSocket endpoint at `ws://127.0.0.1:8790/cdp/<session_id>`. You can drive it with
Playwright, Puppeteer or your own tools. The list of open sessions is at `GET /api/v1/sessions`.

</td>
</tr>
<tr>
<td valign="top">

### 🎙️ Live transcription
**Swarm Listen** transcribes Twitch, YouTube, Kick, HLS and RTMP streams with `faster-whisper large-v3-turbo` on
your GPU. On an RTX 3090 it measured **2.3% WER** with about **0.2–1.3 s** of latency. It keeps a rolling context and
publishes it over WebSocket or Redis.

</td>
<td valign="top">

### 🤖 AI personas
**Swarm Agents** gives each persona its own system prompt. Personas decide when to speak at random, within limits:
cooldowns, a global rate limit and protection against repeated messages. They follow the transcript, the chat
and **what's on screen** (a frame from the stream is described by a vision model every 90 s). They also use the chat's emotes.

</td>
</tr>
<tr>
<td valign="top">

### ⚖️ Final review by Jev 1.14
Before a message is sent, Jev 1.14 (a decision model run through OpenRouter) decides whether it gets published. It
checks for **slop, off-topic text, AI tells and made-up facts**. If Jev can't be reached, the message is not
published (fail-safe).

</td>
<td valign="top">

### 💸 AI cost tracking
See tokens **and dollars** for each message, broadcast, profile and channel. Discarded drafts, Jev reviews and vision
captures are counted too. All of it appears in charts on the dashboard.

</td>
</tr>
</table>

## 🧭 Architecture

```mermaid
flowchart LR
    stream(["📺 Live stream<br/>Twitch · YouTube · Kick"])

    subgraph local["🖥️ Your machine (127.0.0.1)"]
        direction LR
        listen["🎙️ <b>Swarm Listen</b> :8791<br/>Whisper on GPU · rolling context"]
        agents["🤖 <b>Swarm Agents</b> :8792<br/>personas · vision · emotes"]
        jev{{"⚖️ <b>Jev 1.14</b><br/>publish / discard"}}
        hub["🧠 <b>Swarm Hub</b> :8790<br/>SQLite · REST · SSE · CDP gateway"]
        worker["⌨️ <b>Swarm Worker</b> :8793<br/>playwright-core over CDP"]
        donut["🍩 <b>Donut Browser</b> :10108<br/>Wayfern profiles"]
        ui["📊 <b>Web UI</b><br/>React 19 · Tailwind 4"]
    end

    stream -- "audio + frames" --> listen
    listen -- "transcript · chat · frames" --> agents
    agents -- "draft" --> jev
    jev -- "approved" --> hub
    hub -- "job: session_id + text" --> worker
    worker -- "types into chat" --> browsers(["🌐 Profile browsers"])
    hub <-- "launch · sync" --> donut
    donut --> browsers
    hub -. "ws /cdp/:id" .- browsers
    ui <--> hub

    classDef svc fill:#1e1b4b,stroke:#a78bfa,color:#ede9fe,stroke-width:1.5px
    classDef ext fill:#0c4a6e,stroke:#7dd3fc,color:#e0f2fe,stroke-width:1.5px
    classDef judge fill:#4a044e,stroke:#f472b6,color:#fce7f3,stroke-width:1.5px
    class listen,agents,hub,worker,ui svc
    class donut,stream,browsers ext
    class jev judge
```

<details>
<summary><b>🔁 What happens to a single chat message</b></summary>
<br/>

```mermaid
sequenceDiagram
    autonumber
    participant S as 📺 Stream
    participant L as 🎙️ Listen
    participant A as 🤖 Agents
    participant J as ⚖️ Jev 1.14
    participant H as 🧠 Hub
    participant W as ⌨️ Worker
    participant B as 🌐 Browser

    S->>L: audio (HLS / RTMP)
    L->>A: transcript.final + chat events
    L-->>A: frame every 90 s → vision description
    A->>A: who speaks? (participation %, cooldowns, global RPM)
    A->>A: generate → style filter → emote normalization
    A->>J: final draft + context
    alt publish ≥ 0.5 and no risk ≥ 0.85
        J-->>A: ✅ publish
        A->>H: {agent_id, text, delay_ms}
        H->>W: job {session_id, text}
        W->>B: wait, type naturally, press Enter
        B-->>H: delivery status (logged, failures visible)
    else
        J-->>A: ❌ judge_rejected (not sent, doesn't use up the rate limit)
    end
```

</details>

### The services

| | Service | Stack | Port | What it does |
|:-:|---|---|:-:|---|
| 🧠 | **Swarm Hub** · [`server/`](server) + [`web/`](web) | Node ≥ 24 · Fastify 5 · `node:sqlite` · React 19 | `8790` | Profiles, batches, CDP gateway, channels, broadcasts, dashboard, Donut sync |
| 🎙️ | **[Swarm Listen](listen/README.md)** · [`listen/`](listen) | Python 3.12 · faster-whisper · streamlink · yt-dlp | `8791` | Live transcription on the GPU, rolling context, stream frames, WebSocket/Redis bus |
| 🤖 | **[Swarm Agents](agents/README.md)** · [`agents/`](agents) | Python 3.12 · FastAPI · Mistral API | `8792` | Personas, decision engine, vision, emotes, Jev judge, output queue |
| ⌨️ | **[Swarm Worker](worker/README.md)** · [`worker/`](worker) | Node · `playwright-core` · ioredis | `8793` | Natural typing into open sessions; HTTP, WebSocket or Redis Streams jobs; passive DOM reading |
| 🪟 | **Launcher** · [`launcher/`](launcher) | C# · WinForms · .NET 8 | — | `Swarm Hub.exe`: starts, monitors and restarts the whole stack |

Deep dives: [`architecture`](docs/architecture.md) · [`listen`](docs/listen-architecture.md) ·
[`agents`](docs/agents-architecture.md) · [`worker`](docs/worker-architecture.md)

## 🖼️ A tour of the UI

| Page | What you get |
|---|---|
| **📊 Dashboard** | AI spend (tokens and USD) with comparison to the previous period, messages sent vs. discarded, stream minutes watched, messages by hour of day, broadcasts live right now, and Jev's verdicts and the reasons it blocked messages |
| **📺 Channels** | Saved stream URLs (Twitch, YouTube, Kick, radio…). Choose which profiles take part, start or stop listening, and open their browsers on the channel. Each channel has an **"About this channel"** brief that the AI reads as background, and a **frequency** setting (low / normal / high; normal means one message every 6–15 min per profile). Both apply right away, even while the channel is being listened to. |
| **🎞️ Broadcasts** | Each continuous block of audio, saved by day (a block ends after 15 min of silence). Includes the full transcript with the AI's messages inline, search, copy, `.txt` export, how many profiles took part and what each one cost. |
| **🧬 Profiles** | Tag filters. Each profile page has its **Activity** (generated messages, whether they reached the chat, a link to the exact minute in the transcript, and the cost of each message), its **Personality** (the system prompt) and its browser **Settings**. |
| **🌐 Browsers** | Batch launcher plus the list of open browsers with their CDP endpoints. |
| **⚙️ Settings** | Donut connection, and the health of Listen and Agents. |

> [!IMPORTANT]
> **Rule: every browser open on a channel's URL must have that channel being listened to.** When a batch is launched
> with a URL, its profiles start listening right away. **`ListenGuard`** checks every 30 s, and whenever a session
> opens, and fixes problems on its own. If Listen is down, it records that on the channel and tries again 2 min later.

## 🚀 Quick start

### Requirements

| | |
|---|---|
| **Node.js ≥ 24** (tested on 25) + **pnpm 10** | Hub, UI and Worker (TypeScript runs directly in Node, with no build step) |
| **Python 3.12** + [**uv**](https://docs.astral.sh/uv/) | Listen and Agents |
| **NVIDIA GPU** | Listen (the CUDA libraries are installed as Python packages; no separate CUDA install needed; ~2.2 GB VRAM) |
| **Donut Browser** with the local API enabled | Real profiles (a bundled simulator works for development) |
| `MISTRAL_API_KEY` · `JEV_OPENROUTER_API_KEY` | AI generation and vision · the final review |

### Run it

```bash
pnpm install
cp .env.example .env        # set DONUT_URL / DONUT_TOKEN, API keys…
pnpm build                  # builds the UI (web/dist), which the Hub serves
pnpm start                  # → http://127.0.0.1:8790
```

Then start the AI services in their own terminals, or let the [launcher](#-desktop-launcher) do it:

```bash
cd listen && uv sync && uv run swarm-listen     # → :8791 (downloads the model the first time, ~1.6 GB)
cd agents && uv sync && uv run swarm-agents     # → :8792
pnpm start:worker                               # → :8793
```

> [!TIP]
> After `pnpm build`, just reload the page. The Hub picks up the new UI without a restart.

<details>
<summary><b>🍩 Connect to a real Donut Browser</b></summary>
<br/>

1. In Donut, enable the local API, accept the Wayfern terms and copy the token.
2. In `.env`, set `DONUT_URL=http://127.0.0.1:10108` and `DONUT_TOKEN=<token>` (or set them in the **Settings** tab).
3. On startup, the Hub imports every profile that already exists in Donut.

The sync works both ways. Changes made in Donut's own UI are picked up by the Hub, and profiles created there are
imported. If Donut is closed, pending operations are queued and retried.

</details>

<details>
<summary><b>🧪 Develop without Donut (simulator)</b></summary>
<br/>

```bash
pnpm mock:donut             # compatible API on :10109, token "dev-token"; launches real Chrome/Edge
pnpm dev                    # Hub on :8790 (watch) + Vite on :5173 with proxy
```

The simulator **does not fake fingerprints**. It only gives each profile its own `user-data-dir` and exposes real CDP.
Set `MOCK_FAKE_BROWSER=1` to use a fake CDP browser that opens no windows.

For Agents without an API key: `AGENTS_LLM=fake uv run swarm-agents` returns simulated replies.

</details>

## 🪟 Desktop launcher

[`launcher/`](launcher) builds **`Swarm Hub.exe`**, a Windows app (C# / WinForms / .NET 8) that starts and monitors
all five processes: Donut simulator (when `.env` points to it), Listen, Agents, Worker and Hub.

- 🟢 Live status for each service (HTTP health check) and a live log.
- ▶️ Start, stop or restart each service, or all of them at once.
- 🔍 Detects services you started by hand ("external") and can stop or restart them too.
- 🧹 Uses a Windows **job object**: if the launcher dies, the processes it started end with it, so none are left running.
- 📁 Logs are in `%LOCALAPPDATA%\SwarmHubLauncher\logs`.

```powershell
.\launcher\build.ps1        # builds and copies "Swarm Hub.exe" to your desktop (requires the .NET 8 SDK)
```

The `.exe` has this repo's path built in. Override it with `SWARM_HUB_ROOT`, or run `build.ps1` again after moving the
folder. Use `--no-autostart` to open the launcher without starting the services.

## 🔌 Use it from your own code

```js
import { chromium } from 'playwright';

const sessions = await fetch('http://127.0.0.1:8790/api/v1/sessions?q=geo:es').then((r) => r.json());

for (const s of sessions) {
  const browser = await chromium.connectOverCDP(s.cdp.ws_url);
  // s.profile_name, s.tags, s.cdp.direct.port …
}
```

To read a profile's persona, call `GET /api/v1/profiles/<id>` and use the `persona_config` field. Live events
(`session.started`, `session.ended`, `batch.updated`…) are streamed as Server-Sent Events from `GET /api/v1/events`.

## 📡 API

<details>
<summary><b>Main Hub endpoints</b></summary>
<br/>

| Endpoint | Description |
|---|---|
| `GET/POST /api/v1/profiles` · `GET/PATCH/DELETE /api/v1/profiles/:id` | CRUD (`?q=` filter; `row_version` or `If-Match` to avoid overwriting concurrent edits) |
| `POST /api/v1/profiles/:id/clone` | `{name, fingerprint: new\|same, proxy: none\|same\|{proxy_id}, copy_storage, copy_tags, copy_persona}` |
| `POST /api/v1/profiles/bulk` | `{ids\|filter, add_tags, remove_tags, delete}` |
| `POST /api/v1/profiles/:id/launch` · `/stop` | Launch or stop one profile |
| `GET/POST/PATCH/DELETE /api/v1/tags` | Tag list (color, description). Renaming a tag also updates it in Donut |
| `POST /api/v1/batches` · `/batches/preview` | Staggered batches (`stagger_ms`, `jitter_ms`, `max_concurrency`, `cpu_ceiling_pct`, `mem_floor_mb`…) |
| `POST /api/v1/batches/:id/pause\|resume\|cancel\|stop-all` | Batch control |
| `GET /api/v1/sessions` · `WS /cdp/:session_id` | List of open sessions and the CDP gateway |
| `GET /api/v1/health` · `PUT /api/v1/settings` | Health and settings |
| `GET/POST /api/v1/channels` · `GET/PATCH/DELETE /api/v1/channels/:id` | Channels (`{url, name?, language?, context?, frequency?: baja\|normal\|alta, profile_ids?}`, where `baja` = low and `alta` = high; `context` ≤ 4000 chars) |
| `POST /api/v1/channels/:id/listen` · `/stop` · `PUT /channels/:id/profiles` | Listen to a channel with its assigned profiles (Listen + Agents) |
| `GET /api/v1/channels/:id/broadcasts` · `/broadcasts/:bid` | Broadcasts and their transcript, with the AI's messages inline |
| `GET /api/v1/profiles/:id/logs` | What the AI meant to say (`?channel_id`, `broadcast_id`, `from`, `to`, `include_discarded=1`) |

Listen, Agents and Worker each have their own API, documented in their READMEs.

</details>

<details>
<summary><b>Key configuration (<code>.env</code>)</b></summary>
<br/>

| Variable | Default | |
|---|---|---|
| `HUB_PORT` / `HUB_DATA_DIR` | `8790` / `data` | Hub port and SQLite folder |
| `HUB_TOKEN` | — | Required if the Hub listens on any address other than localhost |
| `HUB_AI_PRICE_IN_PER_M` / `HUB_AI_PRICE_OUT_PER_M` | `0.30` / `1.20` | USD per million tokens (agents + vision) |
| `DONUT_URL` / `DONUT_TOKEN` | simulator | Donut's local API |
| `HUB_WORKER_URL` | `http://127.0.0.1:8793` | Where the Hub sends approved messages |
| `MISTRAL_API_KEY` · `AGENTS_MODEL` | — · `deepseek-v4-1-flash-1017` | Generation model |
| `AGENTS_GLOBAL_RPM` · `AGENTS_MAX_RESPONDERS_PER_EVENT` | `6` · `2` | Global rate limits |
| `AGENTS_VISION` · `AGENTS_VISION_INTERVAL_S` | `true` · `90` | Describe what's on screen |
| `AGENTS_EMOTES` | `true` | Chat emotes (`:KEKW:`, `:LULW:`…) |
| `JEV_OPENROUTER_API_KEY` | — | Used **only** for Jev 1.14 (model and URL are fixed in code) |
| `AGENTS_JEV_MIN_PUBLISH` · `AGENTS_JEV_MAX_RISK` · `AGENTS_JEV_FAIL_OPEN` | `0.5` · `0.85` · `false` | Jev's thresholds, and what to do if Jev fails |

See [`.env.example`](.env.example) for the full list.

</details>

## 🔒 Security

The browsers you launch run on the same machine as the Hub. To stop a random web page from taking control of them,
the Hub:

- 🛡️ rejects `Host` headers that aren't loopback (**DNS-rebinding protection**);
- 🚫 rejects requests from other origins (`Origin` header), WebSocket upgrades included;
- 🔐 never exposes CDP ports outside `127.0.0.1`.

If you need access from Docker or another network interface, set `HUB_TOKEN`. **Without a token, the Hub refuses to
listen on anything but loopback.**

## 🧪 Tests

```bash
pnpm test         # Hub (filters + end-to-end run against the simulator) and Worker tests
pnpm typecheck
cd agents && uv run pytest
cd listen && uv run pytest
```

## 🗂️ Project layout

```text
Swarm-Hub/
├── server/     🧠 Hub backend: Fastify, SQLite migrations, Donut adapter, CDP gateway, Donut simulator
├── web/        📊 React 19 + Tailwind 4 UI, served by the Hub
├── listen/     🎙️ GPU transcription service (Python)
├── agents/     🤖 Personas, decision engine, vision, emotes, Jev judge (Python)
├── worker/     ⌨️ CDP typing worker (Node)
├── launcher/   🪟 Swarm Hub.exe (C# / WinForms)
└── docs/       📚 Architecture write-ups
```

## 📜 License

Swarm Hub is released under the [MIT License](LICENSE).

Donut Browser is licensed under AGPL-3.0, and Wayfern has its own terms. Swarm Hub only talks to Donut through its
local HTTP API. It does not include or modify any of Donut's code.

<div align="center">
<br/>
<sub>Built for local machines.</sub>
</div>
