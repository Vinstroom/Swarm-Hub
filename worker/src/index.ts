import { buildServer, createWorker } from './app.ts';
import { loadConfig } from './config.ts';
import { isLoopbackHost } from './types.ts';

const cfg = loadConfig();

if (!isLoopbackHost(cfg.host) && !cfg.workerToken) {
  console.error(
    `[swarm-worker] Rechazo arrancar en ${cfg.host} sin WORKER_TOKEN. Define WORKER_TOKEN o usa WORKER_HOST=127.0.0.1.`,
  );
  process.exit(1);
}

const worker = createWorker(cfg);
const app = await buildServer(worker);
worker.start();

await app.listen({ host: cfg.host, port: cfg.port });
console.log(`[swarm-worker] http://${cfg.host}:${cfg.port}  (hub=${cfg.hubUrl ?? 'manual'})`);
if (cfg.queueWsUrl) console.log(`[swarm-worker] WS queue ← ${cfg.queueWsUrl}`);
if (cfg.redisUrl) console.log(`[swarm-worker] Redis stream ← ${cfg.redisStream} (${cfg.redisGroup}/${cfg.redisConsumer})`);

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  await worker.stop();
  await app.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
