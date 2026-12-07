import assert from 'node:assert/strict';
import test from 'node:test';
import { JobDispatcher } from '../src/dispatcher.ts';
import { WorkerEventBus } from '../src/events.ts';
import { SessionPool } from '../src/pool.ts';
import { SessionResolver } from '../src/resolver.ts';
import { computeKeyDelayMs, splitGraphemes } from '../src/typing.ts';
import { parseTypingJob, sleep, WorkerError } from '../src/types.ts';

test('splitGraphemes conserva acentos y emojis compuestos sin partir surrogate pairs', () => {
  const parts = splitGraphemes('¡Hola 😅👨‍👩‍👧‍👦 ñ!');
  assert.deepEqual(parts, ['¡', 'H', 'o', 'l', 'a', ' ', '😅', '👨‍👩‍👧‍👦', ' ', 'ñ', '!']);
});

test('computeKeyDelayMs respeta jitter, pausas de puntuación y velocidad 0', () => {
  assert.equal(computeKeyDelayMs(0, 0.35, 'a'), 0);

  // Con rng=0.5 → tri=0 → exactamente baseMs para letra normal.
  assert.equal(computeKeyDelayMs(100, 0.35, 'a', () => 0.5), 100);
  // Espacio (+15 %) y puntuación (+35 %).
  assert.equal(computeKeyDelayMs(100, 0.35, ' ', () => 0.5), 115);
  assert.equal(computeKeyDelayMs(100, 0.35, '.', () => 0.5), 135);

  // Media estadística de 1000 muestras cerca de baseMs.
  let seed = 42;
  const rng = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  let sum = 0;
  for (let i = 0; i < 1000; i++) {
    const d = computeKeyDelayMs(80, 0.4, 'x', rng);
    assert.ok(d >= 48 && d <= 112, `fuera de rango: ${d}`);
    sum += d;
  }
  const mean = sum / 1000;
  assert.ok(mean > 74 && mean < 86, `media esperada ~80, obtenida ${mean}`);
});

test('JobDispatcher serializa por session_id y paraleliza entre sesiones distintas', async () => {
  const events = new WorkerEventBus();
  const resolver = new SessionResolver({ hubUrl: null, hubToken: null });
  const pool = new SessionPool({ resolver, events, connectTimeoutMs: 1000, idleTtlMs: 0, maxReconnectAttempts: 1 });

  const orderBySession: Record<string, string[]> = { s1: [], s2: [] };
  let inFlightS1 = 0;
  let maxTotalInFlight = 0;
  let totalInFlight = 0;

  const dispatcher = new JobDispatcher({
    pool,
    events,
    maxConcurrentJobs: 4,
    maxQueuePerSession: 10,
    defaultActionTimeoutMs: 2000,
    executor: async (job, ctx) => {
      totalInFlight++;
      maxTotalInFlight = Math.max(maxTotalInFlight, totalInFlight);
      if (job.session_id === 's1') {
        inFlightS1++;
        assert.equal(inFlightS1, 1, 'Dos jobs de la misma sesión no deben ejecutarse a la vez');
      }
      ctx.onTypingStart();
      await sleep(35, ctx.signal);
      orderBySession[job.session_id].push(job.text);
      if (job.session_id === 's1') inFlightS1--;
      totalInFlight--;
      return { chars: job.text.length, duration_ms: 35 };
    },
  });

  const jobs = [
    dispatcher.enqueue(parseTypingJob({ session_id: 's1', target_selector: '#in', text: 'uno', typing_speed_ms: 0 })),
    dispatcher.enqueue(parseTypingJob({ session_id: 's1', target_selector: '#in', text: 'dos', typing_speed_ms: 0 })),
    dispatcher.enqueue(parseTypingJob({ session_id: 's2', target_selector: '#in', text: 'alfa', typing_speed_ms: 0 })),
    dispatcher.enqueue(parseTypingJob({ session_id: 's2', target_selector: '#in', text: 'beta', typing_speed_ms: 0 })),
  ];

  const results = await Promise.all(jobs.map((j) => j.done));
  assert.ok(results.every((r) => r.status === 'completed'));
  assert.deepEqual(orderBySession.s1, ['uno', 'dos']);
  assert.deepEqual(orderBySession.s2, ['alfa', 'beta']);
  assert.ok(maxTotalInFlight >= 2, `Se esperaba paralelismo entre s1 y s2 (max=${maxTotalInFlight})`);

  await dispatcher.shutdown();
  await pool.closeAll();
});

test('JobDispatcher reintenta solo si el error CDP ocurrió antes de empezar a teclear y aplica backpressure', async () => {
  const events = new WorkerEventBus();
  const resolver = new SessionResolver({ hubUrl: null, hubToken: null });
  const pool = new SessionPool({ resolver, events, connectTimeoutMs: 1000, idleTtlMs: 0, maxReconnectAttempts: 1 });

  let attemptsBeforeTyping = 0;
  let attemptsMidTyping = 0;

  const dispatcher = new JobDispatcher({
    pool,
    events,
    maxConcurrentJobs: 2,
    maxQueuePerSession: 1,
    defaultActionTimeoutMs: 2000,
    executor: async (job, ctx) => {
      if (job.text === 'retry-ok') {
        attemptsBeforeTyping++;
        if (attemptsBeforeTyping === 1) throw new Error('Target closed');
        ctx.onTypingStart();
        return { chars: job.text.length, duration_ms: 5 };
      }
      if (job.text === 'mid-crash') {
        attemptsMidTyping++;
        ctx.onTypingStart();
        throw new Error('Target page, context or browser has been closed');
      }
      await sleep(80, ctx.signal);
      return { chars: job.text.length, duration_ms: 80 };
    },
  });

  // 1) Fallo antes de teclear → reintenta y completa en el intento 2.
  const r1 = await dispatcher.enqueue(
    parseTypingJob({ session_id: 's-retry', target_selector: '#in', text: 'retry-ok', max_attempts: 2 }),
  ).done;
  assert.equal(r1.status, 'completed');
  assert.equal(r1.attempts, 2);

  // 2) Fallo después de onTypingStart → NO duplica el texto, falla en intento 1.
  const r2 = await dispatcher.enqueue(
    parseTypingJob({ session_id: 's-mid', target_selector: '#in', text: 'mid-crash', max_attempts: 3 }),
  ).done;
  assert.equal(r2.status, 'failed');
  assert.equal(r2.attempts, 1);
  assert.equal(attemptsMidTyping, 1);

  // 3) Backpressure: maxQueuePerSession=1 → el primero entra a correr, el segundo espera, el tercero falla con 429.
  const jA = dispatcher.enqueue(parseTypingJob({ session_id: 's-bp', target_selector: '#in', text: 'slow-1' }));
  // Damos 1 tick para que jA salga de queue y entre a ejecución; entonces 1 item llena la cola y el siguiente da 429.
  await sleep(10);
  const jB = dispatcher.enqueue(parseTypingJob({ session_id: 's-bp', target_selector: '#in', text: 'slow-2' }));
  assert.throws(
    () => dispatcher.enqueue(parseTypingJob({ session_id: 's-bp', target_selector: '#in', text: 'slow-3' })),
    (err: unknown) => err instanceof WorkerError && err.status === 429 && err.code === 'session_queue_full',
  );

  await Promise.all([jA.done, jB.done]);
  await dispatcher.shutdown();
  await pool.closeAll();
});
