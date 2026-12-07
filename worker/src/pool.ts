import { chromium, type Browser, type Page } from 'playwright-core';
import type { WorkerEventBus } from './events.ts';
import type { SessionResolver } from './resolver.ts';
import { sleep, WorkerError, type SessionEndpoint } from './types.ts';

interface PooledSession {
  sessionId: string;
  endpoint: SessionEndpoint;
  browser: Browser;
  connectedAt: number;
  lastUsedAt: number;
  closing: boolean;
}

export interface SessionPoolOptions {
  resolver: SessionResolver;
  events: WorkerEventBus;
  connectTimeoutMs: number;
  idleTtlMs: number;
  maxReconnectAttempts: number;
  shouldKeepAlive?: (sessionId: string) => boolean;
}

function matchesUrl(url: string, pattern: string): boolean {
  if (pattern.startsWith('/') && pattern.endsWith('/') && pattern.length > 2) {
    try {
      return new RegExp(pattern.slice(1, -1)).test(url);
    } catch {
      return url.includes(pattern);
    }
  }
  return url.includes(pattern);
}

/**
 * Pool de conexiones CDP (Playwright `chromium.connectOverCDP`):
 *   - Coalesce de conexiones concurrentes por `session_id` (single-flight).
 *   - Selección segura de pestaña (por `url_match` o primera pestaña útil no-devtools).
 *   - Detección inmediata de desconexiones (`browser.on('disconnected')`) y reconexión limpia con
 *     backoff exponencial + jitter cuando la sesión mantiene observers activos.
 *   - Cierre seguro: `browser.close()` sobre `connectOverCDP` solo corta el WebSocket CDP,
 *     nunca cierra el navegador remoto del usuario.
 */
export class SessionPool {
  #resolver: SessionResolver;
  #events: WorkerEventBus;
  #connectTimeoutMs: number;
  #idleTtlMs: number;
  #maxReconnectAttempts: number;
  #shouldKeepAlive?: (sessionId: string) => boolean;

  #pool = new Map<string, PooledSession>();
  #connecting = new Map<string, Promise<PooledSession>>();
  #reconnecting = new Map<string, AbortController>();
  #reconnectListeners = new Set<(sessionId: string) => void>();
  #sweepTimer: NodeJS.Timeout | null = null;
  #stopped = false;

  constructor(opts: SessionPoolOptions) {
    this.#resolver = opts.resolver;
    this.#events = opts.events;
    this.#connectTimeoutMs = opts.connectTimeoutMs;
    this.#idleTtlMs = opts.idleTtlMs;
    this.#maxReconnectAttempts = opts.maxReconnectAttempts;
    this.#shouldKeepAlive = opts.shouldKeepAlive;

    if (this.#idleTtlMs > 0) {
      const interval = Math.min(30_000, Math.max(5_000, Math.floor(this.#idleTtlMs / 2)));
      this.#sweepTimer = setInterval(() => void this.evictIdle(), interval);
      this.#sweepTimer.unref();
    }
  }

  setKeepAlivePredicate(fn: (sessionId: string) => boolean): void {
    this.#shouldKeepAlive = fn;
  }

  onReconnected(listener: (sessionId: string) => void): () => void {
    this.#reconnectListeners.add(listener);
    return () => this.#reconnectListeners.delete(listener);
  }

  listConnected() {
    return [...this.#pool.values()].map((s) => ({
      session_id: s.sessionId,
      ws_url: s.endpoint.ws_url,
      source: s.endpoint.source,
      connected_at: new Date(s.connectedAt).toISOString(),
      last_used_at: new Date(s.lastUsedAt).toISOString(),
      pages: this.#collectPages(s.browser).length,
    }));
  }

  connectedCount(): number {
    return this.#pool.size;
  }

  async connect(sessionId: string, signal?: AbortSignal): Promise<PooledSession> {
    if (this.#stopped) throw new WorkerError(503, 'worker_stopping', 'Worker en apagado', false);

    const existing = this.#pool.get(sessionId);
    if (existing && existing.browser.isConnected()) {
      existing.lastUsedAt = Date.now();
      return existing;
    }
    if (existing) this.#pool.delete(sessionId);

    const inflight = this.#connecting.get(sessionId);
    if (inflight) return inflight;

    const promise = this.#doConnect(sessionId, signal).finally(() => {
      this.#connecting.delete(sessionId);
    });
    this.#connecting.set(sessionId, promise);
    return promise;
  }

  async #doConnect(sessionId: string, signal?: AbortSignal): Promise<PooledSession> {
    const endpoint = await this.#resolver.resolve(sessionId, signal);
    let browser: Browser;
    try {
      browser = await chromium.connectOverCDP(endpoint.ws_url, {
        headers: endpoint.headers,
        timeout: this.#connectTimeoutMs,
      });
    } catch (err) {
      throw new WorkerError(502, 'cdp_connect_failed', `Error conectando CDP (${sessionId}): ${String(err)}`, true);
    }

    const entry: PooledSession = {
      sessionId,
      endpoint,
      browser,
      connectedAt: Date.now(),
      lastUsedAt: Date.now(),
      closing: false,
    };
    this.#pool.set(sessionId, entry);

    browser.on('disconnected', () => {
      if (this.#pool.get(sessionId) === entry) {
        this.#pool.delete(sessionId);
      }
      if (entry.closing || this.#stopped) return;
      this.#events.emit({
        type: 'session.disconnected',
        session_id: sessionId,
        reason: 'cdp_disconnected',
        ts: new Date().toISOString(),
      });
      if (this.#shouldKeepAlive?.(sessionId)) {
        this.#scheduleReconnect(sessionId);
      }
    });

    this.#events.emit({
      type: 'session.connected',
      session_id: sessionId,
      ws_url: endpoint.ws_url,
      pages: this.#collectPages(browser).length,
      ts: new Date().toISOString(),
    });
    return entry;
  }

  async getPage(sessionId: string, urlMatch?: string, signal?: AbortSignal): Promise<Page> {
    const entry = await this.connect(sessionId, signal);
    entry.lastUsedAt = Date.now();

    const pages = this.#collectPages(entry.browser);
    if (pages.length === 0) {
      throw new WorkerError(409, 'no_pages', `La sesión "${sessionId}" no tiene pestañas abiertas`, true);
    }

    if (urlMatch) {
      const matched = pages.find((p) => matchesUrl(p.url(), urlMatch));
      if (!matched) {
        throw new WorkerError(
          404,
          'page_not_found',
          `Ninguna pestaña de "${sessionId}" coincide con "${urlMatch}"`,
          false,
        );
      }
      return matched;
    }

    // Prioriza pestañas reales sobre about:blank o devtools://
    const real = pages.filter((p) => {
      const u = p.url();
      return u && u !== 'about:blank' && !u.startsWith('devtools://') && !u.startsWith('chrome-extension://');
    });
    return real.at(-1) ?? pages[0];
  }

  /** Expulsa una conexión (p. ej. tras error de transporte o `session.ended` del Hub). */
  async evict(sessionId: string, reason = 'evicted'): Promise<void> {
    this.#cancelReconnect(sessionId);
    const entry = this.#pool.get(sessionId);
    if (!entry) return;
    entry.closing = true;
    this.#pool.delete(sessionId);
    await entry.browser.close().catch(() => {});
    this.#events.emit({
      type: 'session.disconnected',
      session_id: sessionId,
      reason,
      ts: new Date().toISOString(),
    });
  }

  async evictIdle(): Promise<void> {
    if (this.#idleTtlMs <= 0) return;
    const cutoff = Date.now() - this.#idleTtlMs;
    const stale: string[] = [];
    for (const [sid, entry] of this.#pool) {
      if (entry.lastUsedAt < cutoff && !this.#shouldKeepAlive?.(sid)) {
        stale.push(sid);
      }
    }
    await Promise.allSettled(stale.map((sid) => this.evict(sid, 'idle_ttl')));
  }

  async closeAll(): Promise<void> {
    this.#stopped = true;
    if (this.#sweepTimer) {
      clearInterval(this.#sweepTimer);
      this.#sweepTimer = null;
    }
    for (const ctrl of this.#reconnecting.values()) ctrl.abort();
    this.#reconnecting.clear();

    const entries = [...this.#pool.values()];
    this.#pool.clear();
    await Promise.allSettled(
      entries.map(async (e) => {
        e.closing = true;
        await e.browser.close().catch(() => {});
      }),
    );
  }

  #collectPages(browser: Browser): Page[] {
    const out: Page[] = [];
    for (const ctx of browser.contexts()) {
      for (const p of ctx.pages()) {
        if (!p.isClosed()) out.push(p);
      }
    }
    return out;
  }

  #cancelReconnect(sessionId: string): void {
    const ctrl = this.#reconnecting.get(sessionId);
    if (ctrl) {
      ctrl.abort();
      this.#reconnecting.delete(sessionId);
    }
  }

  #scheduleReconnect(sessionId: string): void {
    if (this.#reconnecting.has(sessionId) || this.#stopped) return;
    const ctrl = new AbortController();
    this.#reconnecting.set(sessionId, ctrl);

    void (async () => {
      try {
        for (let attempt = 1; attempt <= this.#maxReconnectAttempts; attempt++) {
          if (ctrl.signal.aborted || this.#stopped || !this.#shouldKeepAlive?.(sessionId)) return;
          const base = Math.min(1000 * 2 ** (attempt - 1), 30_000);
          const jitter = Math.round(base * (0.75 + Math.random() * 0.5));
          await sleep(jitter, ctrl.signal);
          try {
            await this.connect(sessionId, ctrl.signal);
            for (const fn of this.#reconnectListeners) fn(sessionId);
            return;
          } catch (err) {
            // Si la sesión ya finalizó en el Hub, dejamos de reintentar.
            if (err instanceof WorkerError && !err.retryable) return;
          }
        }
      } catch {
        // Cancelado
      } finally {
        if (this.#reconnecting.get(sessionId) === ctrl) {
          this.#reconnecting.delete(sessionId);
        }
      }
    })();
  }
}

/** Detecta errores típicos de desconexión CDP/navegador que merecen reconectar y reintentar. */
export function isTransientCdpError(err: unknown): boolean {
  if (err instanceof WorkerError) return err.retryable;
  const msg = String(err);
  return (
    msg.includes('Target page, context or browser has been closed') ||
    msg.includes('Target closed') ||
    msg.includes('Session closed') ||
    msg.includes('Browser has been closed') ||
    msg.includes('Execution context was destroyed') ||
    msg.includes('WebSocket is not open') ||
    msg.includes('ECONNRESET') ||
    msg.includes('ECONNREFUSED')
  );
}
