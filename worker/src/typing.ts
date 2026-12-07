import type { Locator, Page } from 'playwright-core';
import { abortError, sleep, type TypingJob } from './types.ts';

const segmenter = new Intl.Segmenter('es', { granularity: 'grapheme' });
const PUNCTUATION = new Set(['.', ',', '!', '?', ';', ':']);

/** Divide el texto respetando emojis y secuencias Unicode compuestas (sin romper surrogate pairs). */
export function splitGraphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

/**
 * Calcula la espera entre pulsaciones con distribución triangular centrada en `baseMs`:
 *   - Más natural que un uniforme plano (la mayoría de teclas caen cerca del ritmo medio).
 *   - Pequeña pausa extra tras puntuación (+35 %) y espacio (+15 %).
 *   - Siempre >= 0 y acotado para evitar pausas extremas.
 */
export function computeKeyDelayMs(
  baseMs: number,
  jitterRatio: number,
  char: string,
  rng: () => number = Math.random,
): number {
  if (baseMs <= 0) return 0;
  // (u1 + u2 - 1) sigue una distribución triangular en [-1, 1] con media 0.
  const tri = rng() + rng() - 1;
  let delay = baseMs * (1 + tri * jitterRatio);
  if (PUNCTUATION.has(char)) delay *= 1.35;
  else if (char === ' ') delay *= 1.15;
  return Math.max(0, Math.round(delay));
}

export interface TypingOutcome {
  chars: number;
  duration_ms: number;
}

/** Busca el editor también en iframes (YouTube Live Chat) y espera a que la SPA lo haya montado. */
async function findVisibleLocator(page: Page, selector: string, timeoutMs: number, signal?: AbortSignal): Promise<Locator> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (signal?.aborted) throw abortError();
    for (const frame of page.frames()) {
      try {
        const matches = frame.locator(selector);
        for (let i = 0; i < (await matches.count()); i++) {
          const locator = matches.nth(i);
          if (await locator.isVisible()) return locator;
        }
      } catch {
        // El frame puede desaparecer durante una navegación; se vuelve a enumerar en el siguiente ciclo.
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timeout ${timeoutMs}ms esperando el selector ${selector}`);
    await sleep(Math.min(100, remaining), signal);
  }
}

/**
 * Localiza el input/chat (`<input>`, `<textarea>` o `[contenteditable]`), lo enfoca y simula
 * pulsaciones naturales de teclado con jitter asíncrono (sin bloquear el event loop) antes de Enter.
 */
export async function executeNaturalTyping(
  page: Page,
  job: TypingJob,
  opts: { timeoutMs: number; signal?: AbortSignal; rng?: () => number; onTypingStart?: () => void },
): Promise<TypingOutcome> {
  const { timeoutMs, signal, rng = Math.random, onTypingStart } = opts;
  const started = performance.now();

  if (signal?.aborted) throw abortError();

  const locator = await findVisibleLocator(page, job.target_selector, timeoutMs, signal);
  if (signal?.aborted) throw abortError();

  await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
  await locator.click({ timeout: timeoutMs });

  if (job.clear_first) {
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.press('Backspace');
  }

  onTypingStart?.();
  const graphemes = splitGraphemes(job.text);
  for (let i = 0; i < graphemes.length; i++) {
    if (signal?.aborted) throw abortError();
    const g = graphemes[i];

    if (g === '\n') {
      // Shift+Enter evita enviar el formulario a mitad de un mensaje multilínea.
      await page.keyboard.press('Shift+Enter');
    } else if (g === '\r') {
      continue;
    } else {
      await page.keyboard.type(g);
    }

    if (i < graphemes.length - 1) {
      const waitMs = computeKeyDelayMs(job.typing_speed_ms, job.jitter_ratio, g, rng);
      if (waitMs > 0) await sleep(waitMs, signal);
    }
  }

  if (job.press_enter) {
    if (job.typing_speed_ms > 0) {
      const preEnter = Math.min(350, Math.max(20, Math.round(job.typing_speed_ms * (1.1 + rng() * 0.6))));
      await sleep(preEnter, signal);
    }
    if (signal?.aborted) throw abortError();
    await page.keyboard.press('Enter');
  }

  return {
    chars: graphemes.length,
    duration_ms: Math.round(performance.now() - started),
  };
}
