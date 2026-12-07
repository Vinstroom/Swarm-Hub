import { randomUUID } from 'node:crypto';
import { z } from 'zod';

export const TypingJobSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  session_id: z.string().trim().min(1).max(200),
  target_selector: z.string().trim().min(1).max(500),
  text: z.string().min(1).max(4000),
  typing_speed_ms: z.number().min(0).max(2000).default(65),
  jitter_ratio: z.number().min(0).max(1).default(0.35),
  press_enter: z.boolean().default(true),
  clear_first: z.boolean().default(false),
  url_match: z.string().min(1).max(500).optional(),
  timeout_ms: z.number().int().min(500).max(120_000).optional(),
  max_attempts: z.number().int().min(1).max(5).default(2),
});

export type TypingJobInput = z.input<typeof TypingJobSchema>;

export interface TypingJob extends z.output<typeof TypingJobSchema> {
  id: string;
  enqueued_at: string;
}

export function parseTypingJob(raw: unknown): TypingJob {
  const parsed = TypingJobSchema.parse(raw);
  return {
    ...parsed,
    id: parsed.id ?? randomUUID(),
    enqueued_at: new Date().toISOString(),
  };
}

export const SessionRegisterSchema = z.object({
  session_id: z.string().trim().min(1).max(200),
  ws_url: z.string().url().refine((u) => u.startsWith('ws://') || u.startsWith('wss://') || u.startsWith('http://') || u.startsWith('https://'), {
    message: 'ws_url debe usar ws://, wss://, http:// o https://',
  }),
  headers: z.record(z.string(), z.string()).optional(),
});

export type SessionEndpoint = {
  session_id: string;
  ws_url: string;
  headers?: Record<string, string>;
  source: 'static' | 'hub';
};

export const ObserverCreateSchema = z.object({
  id: z.string().min(1).max(120).optional(),
  session_id: z.string().trim().min(1).max(200),
  container_selector: z.string().trim().min(1).max(500),
  item_selector: z.string().trim().min(1).max(500).optional(),
  url_match: z.string().min(1).max(500).optional(),
  webhook_url: z.string().url().optional(),
  webhook_headers: z.record(z.string(), z.string()).optional(),
});

export interface ObserverSpec extends z.output<typeof ObserverCreateSchema> {
  id: string;
}

export interface JobResult {
  job_id: string;
  session_id: string;
  status: 'completed' | 'failed';
  attempts: number;
  chars?: number;
  duration_ms: number;
  error?: string;
}

export type WorkerEvent =
  | { type: 'job.queued'; job_id: string; session_id: string; queue_depth: number; ts: string }
  | { type: 'job.started'; job_id: string; session_id: string; attempt: number; ts: string }
  | { type: 'job.completed'; job_id: string; session_id: string; attempts: number; chars: number; duration_ms: number; ts: string }
  | { type: 'job.failed'; job_id: string; session_id: string; attempts: number; duration_ms: number; error: string; ts: string }
  | { type: 'session.connected'; session_id: string; ws_url: string; pages: number; ts: string }
  | { type: 'session.disconnected'; session_id: string; reason: string; ts: string }
  | { type: 'observer.attached'; observer_id: string; session_id: string; container_selector: string; ts: string }
  | { type: 'observer.error'; observer_id: string; session_id: string; error: string; ts: string }
  | { type: 'dom.text'; observer_id: string; session_id: string; selector: string; text: string; url: string; ts: string };

export class WorkerError extends Error {
  status: number;
  code: string;
  retryable: boolean;

  constructor(status: number, code: string, message: string, retryable = false) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

export function isLoopbackHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return signal?.aborted ? Promise.reject(abortError()) : Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(): Error {
  const err = new Error('Operación cancelada');
  err.name = 'AbortError';
  return err;
}
