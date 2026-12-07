import fs from 'node:fs';
import path from 'node:path';

export const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');

const envFile = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export interface WorkerConfig {
  host: string;
  port: number;
  workerToken: string | null;
  allowedOrigins: string[];

  /** URL de Swarm Hub (fase 1) para resolver session_id → endpoint CDP. Vacío = solo registro manual. */
  hubUrl: string | null;
  hubToken: string | null;
  hubWatchEvents: boolean;

  /** Cola WebSocket externa opcional (emite JSON { session_id, target_selector, text, typing_speed_ms }). */
  queueWsUrl: string | null;
  queueWsToken: string | null;

  /** Cola Redis Stream opcional (XREADGROUP). */
  redisUrl: string | null;
  redisStream: string;
  redisGroup: string;
  redisConsumer: string;

  /** Concurrencia y resiliencia. */
  maxConcurrentJobs: number;
  maxQueuePerSession: number;
  connectTimeoutMs: number;
  defaultActionTimeoutMs: number;
  idleSessionTtlMs: number;
  maxReconnectAttempts: number;
  webhookTimeoutMs: number;
}

const num = (v: string | undefined, fallback: number) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== '' ? n : fallback;
};

export function loadConfig(overrides: Partial<WorkerConfig> = {}): WorkerConfig {
  const base: WorkerConfig = {
    host: process.env.WORKER_HOST ?? '127.0.0.1',
    port: num(process.env.WORKER_PORT, 8793),
    workerToken: process.env.WORKER_TOKEN || null,
    allowedOrigins: ['http://localhost:5173', 'http://127.0.0.1:5173'],

    hubUrl: process.env.WORKER_HUB_URL ?? (process.env.HUB_PORT ? `http://127.0.0.1:${process.env.HUB_PORT}` : 'http://127.0.0.1:8790'),
    hubToken: process.env.WORKER_HUB_TOKEN || process.env.HUB_TOKEN || null,
    hubWatchEvents: process.env.WORKER_HUB_SSE !== 'false',

    queueWsUrl: process.env.WORKER_QUEUE_WS_URL || null,
    queueWsToken: process.env.WORKER_QUEUE_WS_TOKEN || null,

    redisUrl: process.env.WORKER_REDIS_URL || null,
    redisStream: process.env.WORKER_REDIS_STREAM ?? 'worker:jobs',
    redisGroup: process.env.WORKER_REDIS_GROUP ?? 'swarm-workers',
    redisConsumer: process.env.WORKER_REDIS_CONSUMER ?? `worker-${process.pid}`,

    maxConcurrentJobs: num(process.env.WORKER_MAX_CONCURRENCY, 40),
    maxQueuePerSession: num(process.env.WORKER_MAX_QUEUE_PER_SESSION, 50),
    connectTimeoutMs: num(process.env.WORKER_CONNECT_TIMEOUT_MS, 10_000),
    defaultActionTimeoutMs: num(process.env.WORKER_ACTION_TIMEOUT_MS, 15_000),
    idleSessionTtlMs: num(process.env.WORKER_IDLE_TTL_MS, 5 * 60_000),
    maxReconnectAttempts: num(process.env.WORKER_MAX_RECONNECTS, 5),
    webhookTimeoutMs: num(process.env.WORKER_WEBHOOK_TIMEOUT_MS, 5_000),
  };
  return { ...base, ...overrides };
}
