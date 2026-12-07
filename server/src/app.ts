import fs from 'node:fs';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { z } from 'zod';
import type { HubConfig } from './config.ts';
import { openDb, type Db } from './db/db.ts';
import { DonutEngine } from './engine/donut.ts';
import { EngineError, type BrowserEngine } from './engine/types.ts';
import { GATEWAY_MAX_PAYLOAD, registerCdpGateway } from './gateway/cdp.ts';
import { EventBus } from './lib/events.ts';
import { SystemMonitor } from './lib/monitor.ts';
import { HubError, isLoopbackHost } from './lib/util.ts';
import { registerRoutes } from './routes/api.ts';
import { ChannelService } from './services/channels.ts';
import { Launcher } from './services/launcher.ts';
import { ListenGuard } from './services/listen_guard.ts';
import { ProfileService } from './services/profiles.ts';
import { Reconciler } from './services/reconciler.ts';
import { SessionService } from './services/sessions.ts';
import { Settings } from './services/settings.ts';
import { SwarmBridge } from './services/swarm_bridge.ts';
import { TagService } from './services/tags.ts';

export interface Hub {
  cfg: HubConfig;
  db: Db;
  engine: BrowserEngine;
  events: EventBus;
  monitor: SystemMonitor;
  settings: Settings;
  tags: TagService;
  profiles: ProfileService;
  sessions: SessionService;
  channels: ChannelService;
  swarm: SwarmBridge;
  guard: ListenGuard;
  launcher: Launcher;
  reconciler: Reconciler;
}

export function createHub(cfg: HubConfig, opts: { engine?: BrowserEngine; db?: Db } = {}): Hub {
  const db = opts.db ?? openDb(cfg.dbFile);
  const events = new EventBus();
  const monitor = new SystemMonitor();
  const settings = new Settings(db, cfg);
  const engine = opts.engine ?? new DonutEngine(() => ({ url: settings.donutUrl, token: settings.donutToken }));
  const tags = new TagService(db, events);
  const profiles = new ProfileService(db, engine, tags, events);
  const sessions = new SessionService(db, engine, events);
  profiles.stopSession = (id) => sessions.stopProfile(id);
  const channels = new ChannelService(db, events);
  channels.adoptLegacy();
  const swarm = new SwarmBridge(db, events, channels, {
    listenUrl: cfg.listenUrl,
    agentsUrl: cfg.agentsUrl,
    workerUrl: cfg.workerUrl,
    workerToken: cfg.workerToken,
  });
  const launcher = new Launcher({ db, engine, profiles, sessions, settings, monitor, events, swarm, channels });
  const reconciler = new Reconciler(engine, profiles, sessions, events);
  const guard = new ListenGuard({ db, channels, swarm, events });
  return { cfg, db, engine, events, monitor, settings, tags, profiles, sessions, channels, swarm, guard, launcher, reconciler };
}

export async function buildServer(hub: Hub): Promise<FastifyInstance> {
  const { cfg } = hub;
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, bodyLimit: 5 * 1024 * 1024 });

  // --- Seguridad local ------------------------------------------------------
  // Los navegadores que lanzamos corren en esta misma máquina: una página web cualquiera podría
  // intentar hablar con 127.0.0.1:8790. Bloqueamos DNS-rebinding (Host) y peticiones cross-origin
  // (Origin), incluidos los upgrades WebSocket, que no están protegidos por CORS.
  const extraOrigins = new Set(cfg.allowedOrigins);
  const deny = (req: FastifyRequest, reply: FastifyReply, status: number, error: string, message: string) => {
    // Un upgrade WebSocket rechazado ya no pertenece al ciclo HTTP: hay que cerrar el socket a mano.
    if (req.headers.upgrade?.toLowerCase() === 'websocket') {
      const socket = req.raw.socket;
      reply.raw.once('finish', () => socket.destroy());
    }
    return reply.code(status).send({ error, message });
  };
  app.addHook('onRequest', async (req, reply) => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const hostname = hostHeader.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    if (!cfg.hubToken && !isLoopbackHost(hostname)) {
      return deny(req, reply, 403, 'forbidden_host', 'Host no permitido (configura HUB_TOKEN para acceso no-loopback)');
    }
    const origin = req.headers.origin;
    if (origin && origin !== `http://${hostHeader}` && !extraOrigins.has(origin)) {
      return deny(req, reply, 403, 'forbidden_origin', `Origen no permitido: ${origin}`);
    }
    if (cfg.hubToken && (req.url.startsWith('/api/') || req.url.startsWith('/cdp/'))) {
      const auth = req.headers.authorization;
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
      const query = (req.query as { token?: string } | undefined)?.token ?? null;
      if (bearer !== cfg.hubToken && query !== cfg.hubToken) {
        return deny(req, reply, 401, 'unauthorized', 'Token del Hub requerido');
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'validation', message: z.prettifyError(err), issues: err.issues });
    }
    if (err instanceof HubError) {
      return reply.code(err.status).send({ error: err.code, message: err.message, details: err.details });
    }
    if (err instanceof EngineError) {
      const status =
        { unreachable: 503, not_found: 404, conflict: 409, rate_limited: 429, bad_request: 400 }[err.kind as string] ?? 502;
      return reply.code(status).send({ error: `engine_${err.kind}`, message: err.message });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'bad_request', message: e.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal', message: e.message ?? 'Error interno' });
  });

  await app.register(websocket, { options: { maxPayload: GATEWAY_MAX_PAYLOAD } });
  registerCdpGateway(app, hub.sessions);
  registerRoutes(app, hub);

  // --- UI estática (web/dist) -------------------------------------------------
  // Modo comodín: los archivos se buscan en disco en cada petición, así un `pnpm build` nuevo se sirve sin
  // reiniciar el Hub (los assets llevan hash en el nombre). Las rutas de la SPA caen en index.html.
  await app.register(fastifyStatic, {
    root: cfg.webDist,
    wildcard: true,
    logLevel: 'warn',
    setHeaders: (reply, filePath) => {
      const rel = path.relative(cfg.webDist, filePath).replaceAll('\\', '/');
      reply.header('cache-control', rel.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.method === 'GET' && !req.url.startsWith('/api/') && !req.url.startsWith('/cdp/')) {
      if (fs.existsSync(path.join(cfg.webDist, 'index.html'))) return reply.sendFile('index.html');
      return reply
        .code(503)
        .type('text/plain; charset=utf-8')
        .send('La interfaz no está compilada. Ejecuta "pnpm build" y recarga la página.');
    }
    return reply.code(404).send({ error: 'not_found', message: 'Ruta no encontrada' });
  });

  return app;
}

export function startBackground(hub: Hub) {
  hub.monitor.start();
  hub.launcher.recover();
  hub.reconciler.start({ reconcileMs: hub.cfg.reconcileIntervalMs, watchMs: hub.cfg.watchIntervalMs });
  hub.swarm.start();
  hub.guard.start();
}

export function stopBackground(hub: Hub) {
  hub.guard.stop();
  hub.swarm.stop();
  hub.reconciler.stop();
  hub.launcher.shutdown();
  hub.monitor.stop();
}
