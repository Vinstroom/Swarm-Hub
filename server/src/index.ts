import { loadConfig } from './config.ts';
import { buildServer, createHub, startBackground, stopBackground } from './app.ts';
import { isLoopbackHost } from './lib/util.ts';

const cfg = loadConfig();

if (!isLoopbackHost(cfg.host) && !cfg.hubToken) {
  console.error(`HUB_HOST=${cfg.host} expone el Hub fuera de esta máquina: define HUB_TOKEN o usa 127.0.0.1.`);
  process.exit(1);
}

const hub = createHub(cfg);
const app = await buildServer(hub);
await app.listen({ host: cfg.host, port: cfg.port });
startBackground(hub);

console.log(`Swarm Hub escuchando en http://${cfg.host}:${cfg.port}`);
console.log(`  Donut: ${hub.settings.donutUrl}  ·  datos: ${cfg.dbFile}`);

let closing = false;
async function shutdown(signal: string) {
  if (closing) return;
  closing = true;
  console.log(`\n${signal}: cerrando (los navegadores abiertos siguen corriendo en Donut)…`);
  stopBackground(hub);
  await app.close();
  hub.db.close();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
