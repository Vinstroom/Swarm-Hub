import WebSocket from 'ws';
import { Redis } from 'ioredis';
import type { JobDispatcher } from './dispatcher.ts';
import { parseTypingJob, sleep } from './types.ts';

export interface QueueConsumerStatus {
  kind: 'ws' | 'redis';
  connected: boolean;
  received: number;
  rejected: number;
  lastError: string | null;
}

function extractPayloads(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.jobs)) return obj.jobs;
    if (obj.data && typeof obj.data === 'object' && !('session_id' in obj)) return [obj.data];
    if ('session_id' in obj && 'target_selector' in obj && 'text' in obj) return [obj];
  }
  return [];
}

/**
 * Suscriptor a cola WebSocket externa con reconexión exponencial + jitter.
 * Acepta mensajes con `{ session_id, target_selector, text, typing_speed_ms }` (o envueltos en `{ data }`).
 */
export class WsQueueConsumer {
  #url: string;
  #token: string | null;
  #dispatcher: JobDispatcher;
  #abort = new AbortController();
  #ws: WebSocket | null = null;
  #status: QueueConsumerStatus = { kind: 'ws', connected: false, received: 0, rejected: 0, lastError: null };

  constructor(url: string, token: string | null, dispatcher: JobDispatcher) {
    this.#url = url;
    this.#token = token;
    this.#dispatcher = dispatcher;
  }

  status(): QueueConsumerStatus {
    return { ...this.#status };
  }

  start(): void {
    void this.#loop();
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    if (this.#ws) {
      this.#ws.close(1000, 'worker shutdown');
      this.#ws = null;
    }
  }

  async #loop(): Promise<void> {
    let backoffMs = 1000;
    while (!this.#abort.signal.aborted) {
      try {
        await this.#connectOnce();
        backoffMs = 1000;
      } catch (err) {
        this.#status.connected = false;
        this.#status.lastError = String(err);
      }
      if (this.#abort.signal.aborted) break;
      const jitter = Math.round(backoffMs * (0.75 + Math.random() * 0.5));
      try {
        await sleep(jitter, this.#abort.signal);
      } catch {
        break;
      }
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }

  #connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (this.#token) headers.authorization = `Bearer ${this.#token}`;
      const ws = new WebSocket(this.#url, { headers });
      this.#ws = ws;
      let opened = false;

      ws.on('open', () => {
        opened = true;
        this.#status.connected = true;
        this.#status.lastError = null;
      });

      ws.on('message', (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          this.#status.rejected++;
          return;
        }
        for (const item of extractPayloads(parsed)) {
          try {
            const job = parseTypingJob(item);
            this.#dispatcher.enqueue(job);
            this.#status.received++;
          } catch (err) {
            this.#status.rejected++;
            this.#status.lastError = String(err);
          }
        }
      });

      ws.on('close', () => {
        this.#status.connected = false;
        if (this.#ws === ws) this.#ws = null;
        resolve();
      });

      ws.on('error', (err) => {
        this.#status.connected = false;
        if (this.#ws === ws) this.#ws = null;
        if (!opened) reject(err);
        else resolve();
      });
    });
  }
}

/**
 * Suscriptor opcional a Redis Stream (`XREADGROUP` + `XACK`).
 * Soporta registros con campo `data` (JSON, igual que `agents:out`) o campos planos.
 */
export class RedisStreamConsumer {
  #url: string;
  #stream: string;
  #group: string;
  #consumer: string;
  #dispatcher: JobDispatcher;
  #abort = new AbortController();
  #redis: Redis | null = null;
  #status: QueueConsumerStatus = { kind: 'redis', connected: false, received: 0, rejected: 0, lastError: null };

  constructor(opts: { url: string; stream: string; group: string; consumer: string; dispatcher: JobDispatcher }) {
    this.#url = opts.url;
    this.#stream = opts.stream;
    this.#group = opts.group;
    this.#consumer = opts.consumer;
    this.#dispatcher = opts.dispatcher;
  }

  status(): QueueConsumerStatus {
    return { ...this.#status };
  }

  start(): void {
    void this.#loop();
  }

  async stop(): Promise<void> {
    this.#abort.abort();
    if (this.#redis) {
      await this.#redis.quit().catch(() => this.#redis?.disconnect());
      this.#redis = null;
    }
  }

  async #loop(): Promise<void> {
    let backoffMs = 1000;
    while (!this.#abort.signal.aborted) {
      const redis = new Redis(this.#url, { lazyConnect: true, maxRetriesPerRequest: 1 });
      this.#redis = redis;
      try {
        await redis.connect();
        try {
          await redis.xgroup('CREATE', this.#stream, this.#group, '$', 'MKSTREAM');
        } catch (err) {
          if (!String(err).includes('BUSYGROUP')) throw err;
        }
        this.#status.connected = true;
        this.#status.lastError = null;
        backoffMs = 1000;

        while (!this.#abort.signal.aborted) {
          const reply = (await redis.xreadgroup(
            'GROUP',
            this.#group,
            this.#consumer,
            'COUNT',
            10,
            'BLOCK',
            2000,
            'STREAMS',
            this.#stream,
            '>',
          )) as Array<[string, Array<[string, string[]]>]> | null;

          if (!reply) continue;
          for (const [, entries] of reply) {
            for (const [entryId, fields] of entries) {
              const obj: Record<string, string> = {};
              for (let i = 0; i < fields.length; i += 2) obj[fields[i]] = fields[i + 1];
              let payload: unknown = obj;
              if (obj.data) {
                try {
                  payload = JSON.parse(obj.data);
                } catch {
                  this.#status.rejected++;
                  await redis.xack(this.#stream, this.#group, entryId);
                  continue;
                }
              } else if (obj.typing_speed_ms !== undefined) {
                payload = { ...obj, typing_speed_ms: Number(obj.typing_speed_ms) };
              }

              try {
                const job = parseTypingJob(payload);
                this.#dispatcher.enqueue(job);
                this.#status.received++;
                await redis.xack(this.#stream, this.#group, entryId);
              } catch (err) {
                this.#status.rejected++;
                this.#status.lastError = String(err);
                // Si la cola de la sesión está llena (429), no hacemos ACK para reprocesar después.
                if (!(err instanceof Error && 'code' in err && (err as { code: string }).code === 'session_queue_full')) {
                  await redis.xack(this.#stream, this.#group, entryId);
                }
              }
            }
          }
        }
      } catch (err) {
        this.#status.connected = false;
        this.#status.lastError = String(err);
      } finally {
        await redis.quit().catch(() => redis.disconnect());
        if (this.#redis === redis) this.#redis = null;
      }

      if (this.#abort.signal.aborted) break;
      try {
        await sleep(backoffMs, this.#abort.signal);
      } catch {
        break;
      }
      backoffMs = Math.min(backoffMs * 2, 30_000);
    }
  }
}
