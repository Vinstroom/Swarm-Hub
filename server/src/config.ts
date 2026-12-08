import fs from 'node:fs';
import path from 'node:path';

export const ROOT_DIR = path.resolve(import.meta.dirname, '..', '..');

const envFile = path.join(ROOT_DIR, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

export interface HubConfig {
  host: string;
  port: number;
  dataDir: string;
  dbFile: string;
  hubToken: string | null;
  webDist: string;
  donutUrlEnv: string | null;
  donutTokenEnv: string | null;
  listenUrl: string | null;
  agentsUrl: string | null;
  workerUrl: string | null;
  workerToken: string | null;
  /** Orígenes extra permitidos (p. ej. el dev server de Vite). */
  allowedOrigins: string[];
  reconcileIntervalMs: number;
  watchIntervalMs: number;
}

const UNDER_TEST = !!process.env.NODE_TEST_CONTEXT;
const service = (env: string | undefined, fallback: string): string | null => (UNDER_TEST || env === '' ? null : (env ?? fallback));

export function loadConfig(overrides: Partial<HubConfig> = {}): HubConfig {
  const dataDir = path.resolve(ROOT_DIR, process.env.HUB_DATA_DIR ?? 'data');
  const base: HubConfig = {
    host: process.env.HUB_HOST ?? '127.0.0.1',
    port: Number(process.env.HUB_PORT ?? 8790),
    dataDir,
    dbFile: path.join(dataDir, 'swarm-hub.db'),
    hubToken: process.env.HUB_TOKEN || null,
    webDist: path.join(ROOT_DIR, 'web', 'dist'),
    donutUrlEnv: process.env.DONUT_URL || null,
    donutTokenEnv: process.env.DONUT_TOKEN || null,
    // Bajo `node --test` nunca se habla con los servicios reales (un test que sincronizaba personas le pisó la lista a
    // Agents y dejó streams basura en Listen): solo se usan si el test pasa una URL explícita (normalmente un servidor falso).
    listenUrl: service(process.env.HUB_LISTEN_URL, 'http://127.0.0.1:8791'),
    agentsUrl: service(process.env.HUB_AGENTS_URL, 'http://127.0.0.1:8792'),
    workerUrl: service(process.env.HUB_WORKER_URL, 'http://127.0.0.1:8793'),
    workerToken: process.env.WORKER_TOKEN || null,
    allowedOrigins: ['http://localhost:5173', 'http://127.0.0.1:5173'],
    reconcileIntervalMs: 30_000,
    watchIntervalMs: 3_000,
  };
  return { ...base, ...overrides };
}
