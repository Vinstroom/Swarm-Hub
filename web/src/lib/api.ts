export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const TOKEN_KEY = 'swarm-hub-token';

export function getHubToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function setHubToken(token: string | null) {
  try {
    if (token) localStorage.setItem(TOKEN_KEY, token);
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* almacenamiento no disponible */
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const token = getHubToken();
  const res = await fetch(`/api/v1${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { message: text };
  }
  if (!res.ok) {
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? `HTTP ${res.status}`, data?.details);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  del: <T = void>(path: string) => request<T>('DELETE', path),
};

// ---------------------------------------------------------------------------
// Tipos (espejo de las respuestas del servidor)
// ---------------------------------------------------------------------------

export type Os = 'windows' | 'macos' | 'linux' | 'android' | 'ios';
export type PersonaFormat = 'text' | 'markdown' | 'json' | 'yaml';

export interface Profile {
  id: string;
  donut_id: string | null;
  name: string;
  description: string | null;
  persona_config: string;
  persona_format: PersonaFormat;
  tags: string[];
  cloned_from_id: string | null;
  engine: {
    os: Os | null;
    version: string | null;
    proxy_id: string | null;
    vpn_id: string | null;
    group_id: string | null;
    start_urls: string[];
    dns_server: string | null;
    running_in_donut: boolean;
  };
  sync_state: 'pending_create' | 'synced' | 'pending_update' | 'pending_delete' | 'error' | 'orphaned';
  sync_error: string | null;
  row_version: number;
  log_count?: number;
  session: { id: string; status: string; cdp_port: number; batch_id: string | null } | null;
  last_launched_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Tag {
  id: number;
  name: string;
  namespace: string | null;
  color: string | null;
  description: string | null;
  profile_count: number;
}

export interface SavedFilter {
  id: string;
  name: string;
  query: string;
}

export interface Proxy {
  id: string;
  name: string;
  type: string | null;
}

export interface Session {
  session_id: string;
  profile_id: string;
  profile_name: string;
  tags: string[];
  batch_id: string | null;
  status: 'running' | 'stopping' | 'ended';
  browser: string | null;
  headless: boolean;
  attached: boolean;
  started_at: string;
  last_seen_at: string | null;
  ended_at: string | null;
  end_reason: string | null;
  cdp: { ws_url: string; http_url: string; direct: { port: number; ws_url: string } };
  gateway_connections: number;
}

export type BatchStatus = 'pending' | 'running' | 'paused' | 'completed' | 'cancelled';

export interface Batch {
  id: string;
  name: string | null;
  filter: unknown;
  target_url: string | null;
  headless: boolean;
  stagger_ms: number;
  jitter_ms: number;
  max_concurrency: number;
  max_starting: number;
  cpu_ceiling_pct: number;
  mem_floor_mb: number;
  est_mem_per_instance_mb: number;
  ready_timeout_ms: number;
  max_attempts: number;
  on_existing: 'attach' | 'skip' | 'restart';
  status: BatchStatus;
  counts: Record<string, number>;
  total: number;
  wait_reason: string | null;
  /** Solo en la respuesta al crear: el canal que se escucha (todo lote con URL escucha) y, si falló, el motivo. */
  listen_channel?: { id: string; name: string } | null;
  listen_error?: string | null;
  swarm?: {
    stream_url: string;
    stream_id: string | null;
    mode: 'logs_only' | 'browser_and_logs';
    status: 'active' | 'stopped' | 'error';
    error: string | null;
    listen_state?: string | null;
    listen_bytes?: number;
    listen_finals?: number;
    listen_error?: string | null;
  } | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  jobs?: {
    id: string;
    seq: number;
    profile_id: string;
    profile_name: string;
    status: string;
    attempt: number;
    error: string | null;
    cdp_port: number | null;
  }[];
}

export type EngineHealth =
  | { ok: true; url: string; profileCount: number }
  | { ok: false; url: string; reason: string; message: string };

export interface Health {
  hub: 'ok';
  engine: EngineHealth;
  last_reconcile_at: string | null;
  system: { cpu_pct: number; free_mem_mb: number; total_mem_mb: number; cpus: number };
  active_sessions: number;
  max_instances: number;
}

export interface Settings {
  donut_url: string;
  donut_url_from_env: boolean;
  donut_token_set: boolean;
  donut_token_from_env: boolean;
  max_instances: number;
  hub_token_required: boolean;
}

export interface BotLog {
  id: string;
  profile_id: string;
  batch_id: string | null;
  stream_id: string | null;
  stream_url: string | null;
  channel_id: string | null;
  channel_name?: string | null;
  channel_platform?: Platform | null;
  broadcast_id: string | null;
  broadcast_started_at?: string | null;
  text: string;
  trigger_text: string | null;
  delay_ms: number | null;
  model: string | null;
  status: 'emitted' | 'discarded';
  reason: string | null;
  detail: string | null;
  prompt_tokens: number;
  completion_tokens: number;
  created_at: string;
}

export type Frequency = 'baja' | 'normal' | 'alta';

export type Platform = 'twitch' | 'youtube' | 'kick' | 'tiktok' | 'facebook' | 'x' | 'stream' | 'web';

export interface Broadcast {
  id: string;
  channel_id: string;
  started_at: string;
  last_activity_at: string;
  ended_at: string | null;
  live: boolean;
  duration_ms: number;
  /** Perfiles que generaron mensajes en esta emisión y tokens gastados entre todos. */
  profile_count?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  transcript_count?: number;
  message_count?: number;
  discarded_count?: number;
}

export interface Channel {
  id: string;
  name: string;
  url: string;
  platform: Platform;
  language: string | null;
  stream_id: string | null;
  listen_state: 'idle' | 'listening' | 'error';
  listen_error: string | null;
  profile_ids: string[];
  broadcast_count: number;
  last_broadcast: Broadcast | null;
  listen: { state: string | null; bytes: number; finals: number; error: string | null } | null;
  /** Lo que el usuario cuenta del canal (quién lo lleva, de qué va…): la IA lo lee antes de participar. */
  context: string;
  /** Con qué frecuencia escriben los perfiles que lo escuchan. */
  frequency: Frequency;
  /** Última reparación automática del vigilante de escucha (hay navegadores abiertos y el canal no escuchaba). */
  guard_note: string | null;
  guard_at: string | null;
  /** Navegadores abiertos al empezar a escuchar ("también abrir navegadores"). */
  browsers: { batch_id: string; batch_status: string; open: number; total: number } | null;
  created_at: string;
  updated_at: string;
}

export interface TranscriptItem {
  kind: 'transcript';
  id: string;
  at: string;
  text: string;
  lang: string | null;
  wall_start: string;
  wall_end: string;
  confidence: number | null;
}

export interface MessageItem {
  kind: 'message';
  id: string;
  at: string;
  profile_id: string;
  profile_name: string | null;
  text: string;
  trigger_text: string | null;
  status: 'emitted' | 'discarded';
  reason: string | null;
  detail: string | null;
  model: string | null;
  delay_ms: number | null;
  prompt_tokens: number;
  completion_tokens: number;
  created_at: string;
}

export type TimelineItem = TranscriptItem | MessageItem;

/** Gasto de un perfil dentro de una emisión. */
export interface BroadcastProfileUsage {
  profile_id: string;
  profile_name: string | null;
  messages: number;
  discarded: number;
  prompt_tokens: number;
  completion_tokens: number;
}

export interface Timeline {
  broadcast: Broadcast;
  items: TimelineItem[];
  usage: BroadcastProfileUsage[];
}

/** Gasto de tokens de un perfil agregado por transmisión. */
export interface ProfileUsageBroadcast {
  broadcast_id: string | null;
  channel_id: string | null;
  channel_name: string | null;
  channel_platform: Platform | null;
  started_at: string;
  messages: number;
  discarded: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}

export interface ProfileUsage {
  total: { messages: number; discarded: number; prompt_tokens: number; completion_tokens: number; total_tokens: number };
  broadcasts: ProfileUsageBroadcast[];
}

export interface SwarmStatus {
  listen: { configured: boolean; ok: boolean; url: string | null };
  agents: { configured: boolean; ok: boolean; url: string | null };
  worker: { configured: boolean; ok: boolean; url: string | null };
}
