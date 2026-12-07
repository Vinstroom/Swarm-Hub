import fs from 'node:fs';
import path from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import type WebSocket from 'ws';
import { z } from 'zod';
import type { WorkerConfig } from './config.ts';
import { JobDispatcher, type JobExecutor } from './dispatcher.ts';
import { WorkerEventBus } from './events.ts';
import { DomObserverManager } from './observer.ts';
import { SessionPool } from './pool.ts';
import { RedisStreamConsumer, WsQueueConsumer, type QueueConsumerStatus } from './queues.ts';
import { SessionResolver } from './resolver.ts';
import {
  isLoopbackHost,
  ObserverCreateSchema,
  parseTypingJob,
  SessionRegisterSchema,
  WorkerError,
} from './types.ts';

export interface WorkerRuntime {
  cfg: WorkerConfig;
  events: WorkerEventBus;
  resolver: SessionResolver;
  pool: SessionPool;
  observers: DomObserverManager;
  dispatcher: JobDispatcher;
  wsConsumer: WsQueueConsumer | null;
  redisConsumer: RedisStreamConsumer | null;
  eventLoop: ReturnType<typeof monitorEventLoopDelay>;
  start(): void;
  stop(): Promise<void>;
}

export function createWorker(cfg: WorkerConfig, opts: { executor?: JobExecutor } = {}): WorkerRuntime {
  const events = new WorkerEventBus();
  const eventLoop = monitorEventLoopDelay({ resolution: 20 });

  let pool!: SessionPool;
  let observers!: DomObserverManager;

  const resolver = new SessionResolver({
    hubUrl: cfg.hubUrl,
    hubToken: cfg.hubToken,
    onSessionEnded: (sessionId, reason) => {
      void observers.detachForSession(sessionId);
      void pool.evict(sessionId, reason);
    },
  });

  pool = new SessionPool({
    resolver,
    events,
    connectTimeoutMs: cfg.connectTimeoutMs,
    idleTtlMs: cfg.idleSessionTtlMs,
    maxReconnectAttempts: cfg.maxReconnectAttempts,
  });

  observers = new DomObserverManager(pool, events, cfg.webhookTimeoutMs);

  const dispatcher = new JobDispatcher({
    pool,
    events,
    maxConcurrentJobs: cfg.maxConcurrentJobs,
    maxQueuePerSession: cfg.maxQueuePerSession,
    defaultActionTimeoutMs: cfg.defaultActionTimeoutMs,
    executor: opts.executor,
  });

  pool.setKeepAlivePredicate((sid) => observers.hasForSession(sid) || dispatcher.hasPendingFor(sid));

  const wsConsumer = cfg.queueWsUrl ? new WsQueueConsumer(cfg.queueWsUrl, cfg.queueWsToken, dispatcher) : null;
  const redisConsumer = cfg.redisUrl
    ? new RedisStreamConsumer({
        url: cfg.redisUrl,
        stream: cfg.redisStream,
        group: cfg.redisGroup,
        consumer: cfg.redisConsumer,
        dispatcher,
      })
    : null;

  return {
    cfg,
    events,
    resolver,
    pool,
    observers,
    dispatcher,
    wsConsumer,
    redisConsumer,
    eventLoop,
    start() {
      eventLoop.enable();
      if (cfg.hubUrl && cfg.hubWatchEvents) resolver.startHubWatcher();
      wsConsumer?.start();
      redisConsumer?.start();
    },
    async stop() {
      eventLoop.disable();
      resolver.stopHubWatcher();
      await Promise.allSettled([wsConsumer?.stop(), redisConsumer?.stop()]);
      await dispatcher.shutdown();
      await observers.closeAll();
      await pool.closeAll();
    },
  };
}

export async function buildServer(worker: WorkerRuntime): Promise<FastifyInstance> {
  const { cfg, resolver, pool, observers, dispatcher, events, eventLoop } = worker;
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'warn' }, bodyLimit: 2 * 1024 * 1024 });

  // --- Seguridad local (misma política que Hub / Listen / Agents) -----------
  const extraOrigins = new Set(cfg.allowedOrigins);
  const deny = (req: FastifyRequest, reply: FastifyReply, status: number, error: string, message: string) => {
    if (req.headers.upgrade?.toLowerCase() === 'websocket') {
      const socket = req.raw.socket;
      reply.raw.once('finish', () => socket.destroy());
    }
    return reply.code(status).send({ error, message });
  };

  app.addHook('onRequest', async (req, reply) => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const hostname = hostHeader.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    if (!cfg.workerToken && !isLoopbackHost(hostname)) {
      return deny(req, reply, 403, 'forbidden_host', 'Host no permitido (configura WORKER_TOKEN para acceso no-loopback)');
    }
    const origin = req.headers.origin;
    if (origin && origin !== `http://${hostHeader}` && !extraOrigins.has(origin)) {
      return deny(req, reply, 403, 'forbidden_origin', `Origen no permitido: ${origin}`);
    }
    if (cfg.workerToken && (req.url.startsWith('/api/') || req.url.startsWith('/ws'))) {
      const auth = req.headers.authorization;
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
      const query = (req.query as { token?: string } | undefined)?.token ?? null;
      if (bearer !== cfg.workerToken && query !== cfg.workerToken) {
        return deny(req, reply, 401, 'unauthorized', 'Token del worker requerido');
      }
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: 'validation', message: z.prettifyError(err), issues: err.issues });
    }
    if (err instanceof WorkerError) {
      return reply.code(err.status).send({ error: err.code, message: err.message });
    }
    const e = err as { statusCode?: number; message?: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'bad_request', message: e.message });
    req.log.error(err);
    return reply.code(500).send({ error: 'internal', message: e.message ?? 'Error interno' });
  });

  await app.register(websocket);

  // --- Salud y métricas del event loop --------------------------------------
  app.get('/api/v1/health', async () => {
    const queues: QueueConsumerStatus[] = [];
    if (worker.wsConsumer) queues.push(worker.wsConsumer.status());
    if (worker.redisConsumer) queues.push(worker.redisConsumer.status());
    return {
      worker: 'ok',
      connected_sessions: pool.connectedCount(),
      observers: observers.list().length,
      jobs: dispatcher.stats(),
      event_loop_lag_ms: {
        p50: Number((eventLoop.percentile(50) / 1e6).toFixed(2)),
        p99: Number((eventLoop.percentile(99) / 1e6).toFixed(2)),
        max: Number((eventLoop.max / 1e6).toFixed(2)),
      },
      queues,
    };
  });

  // --- Visor ligero y página de chat demo ----------------------------------
  const staticDir = path.join(import.meta.dirname, 'static');
  const indexHtml = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  const demoChatHtml = fs.readFileSync(path.join(staticDir, 'demo-chat.html'), 'utf8');
  app.get('/', async (_req, reply) => reply.type('text/html; charset=utf-8').send(indexHtml));
  app.get('/demo-chat', async (_req, reply) => reply.type('text/html; charset=utf-8').send(demoChatHtml));

  // --- Registro manual y estado de sesiones CDP -----------------------------
  app.get('/api/v1/sessions', async () => ({
    connected: pool.listConnected(),
    static: resolver.listStatic(),
    hub: await resolver.listHubSessions(),
  }));

  app.post('/api/v1/sessions', async (req, reply) => {
    const body = SessionRegisterSchema.extend({ connect: z.boolean().optional() }).parse(req.body);
    const ep = resolver.register(body.session_id, body.ws_url, body.headers);
    if (body.connect) {
      await pool.connect(body.session_id);
    }
    return reply.code(201).send(ep);
  });

  app.delete('/api/v1/sessions/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    await observers.detachForSession(id);
    await pool.evict(id, 'unregistered');
    resolver.unregister(id);
    return reply.code(204).send();
  });

  // --- Cola HTTP de escritura -----------------------------------------------
  app.post('/api/v1/jobs', async (req, reply) => {
    const q = z.object({ wait: z.coerce.boolean().optional() }).parse(req.query);
    const raw = req.body as Record<string, unknown> | unknown[];
    const items = Array.isArray(raw) ? raw : Array.isArray(raw?.jobs) ? (raw.jobs as unknown[]) : null;

    if (items) {
      const accepted = items.map((item) => {
        const job = parseTypingJob(item);
        const { queueDepth, done } = dispatcher.enqueue(job);
        return { job_id: job.id, session_id: job.session_id, queue_depth: queueDepth, done };
      });
      if (q.wait) {
        const results = await Promise.all(accepted.map((a) => a.done));
        return reply.code(200).send({ results });
      }
      return reply.code(202).send({
        accepted: accepted.map(({ job_id, session_id, queue_depth }) => ({ job_id, session_id, queue_depth })),
      });
    }

    const job = parseTypingJob(raw);
    const { queueDepth, done } = dispatcher.enqueue(job);
    if (q.wait) {
      const result = await done;
      return reply.code(result.status === 'completed' ? 200 : 502).send(result);
    }
    return reply.code(202).send({ job_id: job.id, session_id: job.session_id, status: 'queued', queue_depth: queueDepth });
  });

  app.get('/api/v1/jobs/:id', async (req) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const res = dispatcher.getResult(id);
    if (!res) throw new WorkerError(404, 'job_not_found', `Job "${id}" no encontrado o todavía en curso`);
    return res;
  });

  // --- Observers pasivos (MutationObserver) ---------------------------------
  app.get('/api/v1/observers', async () => observers.list());

  app.post('/api/v1/observers', async (req, reply) => {
    const body = ObserverCreateSchema.parse(req.body);
    const attached = await observers.attach(body);
    return reply.code(201).send(attached);
  });

  app.delete('/api/v1/observers/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const removed = await observers.detach(id);
    if (!removed) throw new WorkerError(404, 'observer_not_found', `Observer "${id}" no encontrado`);
    return reply.code(204).send();
  });

  // --- WebSocket local: suscripción a eventos + envío directo de jobs -------
  app.get('/ws', { websocket: true }, (socket: WebSocket, req: FastifyRequest) => {
    const typesParam = (req.query as { types?: string } | undefined)?.types;
    const allowed = typesParam && typesParam !== '*' ? new Set(typesParam.split(',').map((s) => s.trim())) : null;

    const off = events.on((ev) => {
      if (allowed && !allowed.has(ev.type)) return;
      if (socket.readyState === 1) {
        socket.send(JSON.stringify(ev));
      }
    });

    socket.on('message', (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        socket.send(JSON.stringify({ type: 'error', error: 'invalid_json' }));
        return;
      }
      if (msg && typeof msg === 'object' && (msg as { op?: string }).op === 'ping') {
        socket.send(JSON.stringify({ type: 'pong', ts: new Date().toISOString() }));
        return;
      }
      try {
        const job = parseTypingJob(msg);
        dispatcher.enqueue(job);
      } catch (err) {
        socket.send(JSON.stringify({ type: 'error', error: 'invalid_job', message: String(err) }));
      }
    });

    socket.on('close', off);
    socket.on('error', off);
  });

  return app;
}
