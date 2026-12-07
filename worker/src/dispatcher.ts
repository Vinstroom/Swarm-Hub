import type { WorkerEventBus } from './events.ts';
import { isTransientCdpError, type SessionPool } from './pool.ts';
import { executeNaturalTyping, type TypingOutcome } from './typing.ts';
import { sleep, WorkerError, type JobResult, type TypingJob } from './types.ts';

interface QueuedEntry {
  job: TypingJob;
  resolve: (result: JobResult) => void;
}

interface SessionLane {
  queue: QueuedEntry[];
  running: boolean;
}

export type JobExecutor = (
  job: TypingJob,
  ctx: { timeoutMs: number; signal: AbortSignal; onTypingStart: () => void },
) => Promise<TypingOutcome>;

export interface DispatcherOptions {
  pool: SessionPool;
  events: WorkerEventBus;
  maxConcurrentJobs: number;
  maxQueuePerSession: number;
  defaultActionTimeoutMs: number;
  executor?: JobExecutor;
}

/**
 * Planificador de acciones sobre sesiones CDP:
 *   - Serialización estricta por `session_id` (FIFO lane): dos eventos para la misma sesión jamás
 *     entrelazan pulsaciones de teclado ni pelean por el foco del DOM.
 *   - Paralelismo entre sesiones distintas acotado por semáforo global (`maxConcurrentJobs`).
 *   - Backpressure por sesión (`maxQueuePerSession`) para no desbordar memoria.
 *   - Reintento seguro: si CDP falla antes del primer carácter, expulsa la conexión, reconecta y
 *     reintenta; si falla a mitad de escritura, falla limpio sin duplicar texto.
 */
export class JobDispatcher {
  #pool: SessionPool;
  #events: WorkerEventBus;
  #maxConcurrent: number;
  #maxQueuePerSession: number;
  #defaultActionTimeoutMs: number;
  #executor: JobExecutor;

  #lanes = new Map<string, SessionLane>();
  #activeJobs = 0;
  #activeControllers = new Set<AbortController>();
  #waiters: Array<() => void> = [];
  #results = new Map<string, JobResult>();
  #stats = { queued: 0, completed: 0, failed: 0 };
  #draining = false;

  constructor(opts: DispatcherOptions) {
    this.#pool = opts.pool;
    this.#events = opts.events;
    this.#maxConcurrent = Math.max(1, opts.maxConcurrentJobs);
    this.#maxQueuePerSession = Math.max(1, opts.maxQueuePerSession);
    this.#defaultActionTimeoutMs = opts.defaultActionTimeoutMs;
    this.#executor = opts.executor ?? ((job, ctx) => this.#defaultExecute(job, ctx));
  }

  hasPendingFor(sessionId: string): boolean {
    const lane = this.#lanes.get(sessionId);
    return !!lane && (lane.running || lane.queue.length > 0);
  }

  enqueue(job: TypingJob): { queueDepth: number; done: Promise<JobResult> } {
    if (this.#draining) {
      throw new WorkerError(503, 'worker_draining', 'El worker se está deteniendo', false);
    }
    let lane = this.#lanes.get(job.session_id);
    if (!lane) {
      lane = { queue: [], running: false };
      this.#lanes.set(job.session_id, lane);
    }
    if (lane.queue.length >= this.#maxQueuePerSession) {
      throw new WorkerError(
        429,
        'session_queue_full',
        `Cola llena para sesión "${job.session_id}" (máximo ${this.#maxQueuePerSession})`,
        true,
      );
    }

    let resolve!: (result: JobResult) => void;
    const done = new Promise<JobResult>((res) => {
      resolve = res;
    });

    lane.queue.push({ job, resolve });
    this.#stats.queued++;
    const queueDepth = lane.queue.length;

    this.#events.emit({
      type: 'job.queued',
      job_id: job.id,
      session_id: job.session_id,
      queue_depth: queueDepth,
      ts: new Date().toISOString(),
    });

    if (!lane.running) {
      void this.#pumpLane(job.session_id, lane);
    }
    return { queueDepth, done };
  }

  getResult(jobId: string): JobResult | undefined {
    return this.#results.get(jobId);
  }

  stats() {
    let pending = 0;
    for (const lane of this.#lanes.values()) pending += lane.queue.length;
    return {
      active_jobs: this.#activeJobs,
      pending_jobs: pending,
      active_lanes: this.#lanes.size,
      max_concurrent: this.#maxConcurrent,
      completed: this.#stats.completed,
      failed: this.#stats.failed,
    };
  }

  async shutdown(): Promise<void> {
    this.#draining = true;
    for (const ctrl of this.#activeControllers) ctrl.abort();
    // Falla cualquier job pendiente en colas para liberar promesas.
    for (const [sid, lane] of this.#lanes) {
      for (const item of lane.queue.splice(0)) {
        const res: JobResult = {
          job_id: item.job.id,
          session_id: sid,
          status: 'failed',
          attempts: 0,
          duration_ms: 0,
          error: 'worker_shutdown',
        };
        this.#recordResult(res);
        item.resolve(res);
      }
    }
    // Espera brevemente a que terminen los handlers abortados.
    const deadline = Date.now() + 3000;
    while (this.#activeJobs > 0 && Date.now() < deadline) {
      await sleep(25);
    }
  }

  async #pumpLane(sessionId: string, lane: SessionLane): Promise<void> {
    lane.running = true;
    try {
      while (lane.queue.length > 0 && !this.#draining) {
        const entry = lane.queue.shift()!;
        await this.#acquirePermit();
        try {
          const result = await this.#runJob(entry.job);
          this.#recordResult(result);
          entry.resolve(result);
        } finally {
          this.#releasePermit();
        }
      }
    } finally {
      lane.running = false;
      if (lane.queue.length === 0) {
        this.#lanes.delete(sessionId);
      }
    }
  }

  async #runJob(job: TypingJob): Promise<JobResult> {
    const started = performance.now();
    const actionTimeoutMs = job.timeout_ms ?? this.#defaultActionTimeoutMs;
    const totalTimeoutMs = actionTimeoutMs + Math.ceil(job.text.length * Math.max(job.typing_speed_ms, 5) * 2.5) + 5_000;

    let attempts = 0;
    let lastError = 'unknown_error';

    for (let attempt = 1; attempt <= job.max_attempts; attempt++) {
      attempts = attempt;
      this.#events.emit({
        type: 'job.started',
        job_id: job.id,
        session_id: job.session_id,
        attempt,
        ts: new Date().toISOString(),
      });

      let typingStarted = false;
      const ctrl = new AbortController();
      this.#activeControllers.add(ctrl);
      const timer = setTimeout(() => ctrl.abort(), totalTimeoutMs);
      timer.unref?.();

      try {
        const outcome = await this.#executor(job, {
          timeoutMs: actionTimeoutMs,
          signal: ctrl.signal,
          onTypingStart: () => {
            typingStarted = true;
          },
        });
        const duration_ms = Math.round(performance.now() - started);
        this.#stats.completed++;
        const result: JobResult = {
          job_id: job.id,
          session_id: job.session_id,
          status: 'completed',
          attempts,
          chars: outcome.chars,
          duration_ms,
        };
        this.#events.emit({
          type: 'job.completed',
          job_id: job.id,
          session_id: job.session_id,
          attempts,
          chars: outcome.chars,
          duration_ms,
          ts: new Date().toISOString(),
        });
        return result;
      } catch (err) {
        lastError = ctrl.signal.aborted && !this.#draining ? `job_timeout (${totalTimeoutMs}ms)` : String(err);
        const transient = isTransientCdpError(err) || (ctrl.signal.aborted && !this.#draining);
        if (transient) {
          await this.#pool.evict(job.session_id, 'job_error');
        }
        // Solo reintentamos si la conexión cayó ANTES de empezar a teclear (evita mensajes duplicados).
        if (!typingStarted && transient && attempt < job.max_attempts && !this.#draining) {
          await sleep(250 * attempt);
          continue;
        }
        break;
      } finally {
        clearTimeout(timer);
        this.#activeControllers.delete(ctrl);
      }
    }

    const duration_ms = Math.round(performance.now() - started);
    this.#stats.failed++;
    const result: JobResult = {
      job_id: job.id,
      session_id: job.session_id,
      status: 'failed',
      attempts,
      duration_ms,
      error: lastError,
    };
    this.#events.emit({
      type: 'job.failed',
      job_id: job.id,
      session_id: job.session_id,
      attempts,
      duration_ms,
      error: lastError,
      ts: new Date().toISOString(),
    });
    return result;
  }

  async #defaultExecute(
    job: TypingJob,
    ctx: { timeoutMs: number; signal: AbortSignal; onTypingStart: () => void },
  ): Promise<TypingOutcome> {
    const page = await this.#pool.getPage(job.session_id, job.url_match, ctx.signal);
    return executeNaturalTyping(page, job, {
      timeoutMs: ctx.timeoutMs,
      signal: ctx.signal,
      onTypingStart: ctx.onTypingStart,
    });
  }

  async #acquirePermit(): Promise<void> {
    if (this.#activeJobs < this.#maxConcurrent) {
      this.#activeJobs++;
      return;
    }
    await new Promise<void>((resolve) => this.#waiters.push(resolve));
    this.#activeJobs++;
  }

  #releasePermit(): void {
    this.#activeJobs--;
    const next = this.#waiters.shift();
    if (next) next();
  }

  #recordResult(res: JobResult): void {
    this.#results.set(res.job_id, res);
    if (this.#results.size > 1000) {
      const oldest = this.#results.keys().next().value;
      if (oldest) this.#results.delete(oldest);
    }
  }
}
