import { sleep, WorkerError, type SessionEndpoint } from './types.ts';

interface HubSessionDto {
  session_id: string;
  status: 'running' | 'stopping' | 'ended';
  cdp?: {
    ws_url?: string;
    http_url?: string;
    direct?: { port: number; ws_url: string };
  };
}

export interface ResolverOptions {
  hubUrl: string | null;
  hubToken: string | null;
  onSessionEnded?: (sessionId: string, reason: string) => void;
}

/**
 * Resuelve `session_id` → endpoint CDP WebSocket.
 * Prioridad:
 *   1) Mapa estático (registrado vía API `POST /api/v1/sessions` o en tests).
 *   2) API REST de Swarm Hub (`GET /api/v1/sessions/:id`), con soporte opcional de SSE para
 *      expulsar conexiones inmediatamente cuando el Hub cierra una sesión.
 */
export class SessionResolver {
  #static = new Map<string, SessionEndpoint>();
  #hubUrl: string | null;
  #hubToken: string | null;
  #onSessionEnded?: (sessionId: string, reason: string) => void;
  #sseAbort: AbortController | null = null;

  constructor(opts: ResolverOptions) {
    this.#hubUrl = opts.hubUrl ? opts.hubUrl.replace(/\/+$/, '') : null;
    this.#hubToken = opts.hubToken;
    this.#onSessionEnded = opts.onSessionEnded;
  }

  register(sessionId: string, wsUrl: string, headers?: Record<string, string>): SessionEndpoint {
    const ep: SessionEndpoint = { session_id: sessionId, ws_url: wsUrl, headers, source: 'static' };
    this.#static.set(sessionId, ep);
    return ep;
  }

  unregister(sessionId: string): boolean {
    return this.#static.delete(sessionId);
  }

  listStatic(): SessionEndpoint[] {
    return [...this.#static.values()];
  }

  async listHubSessions(): Promise<Array<{ session_id: string; profile_name?: string; tags?: string[]; status: string }>> {
    if (!this.#hubUrl) return [];
    const headers: Record<string, string> = {};
    if (this.#hubToken) headers.authorization = `Bearer ${this.#hubToken}`;
    try {
      const res = await fetch(`${this.#hubUrl}/api/v1/sessions`, { headers, signal: AbortSignal.timeout(2500) });
      if (!res.ok) return [];
      return (await res.json()) as Array<{ session_id: string; profile_name?: string; tags?: string[]; status: string }>;
    } catch {
      return [];
    }
  }

  async resolve(sessionId: string, signal?: AbortSignal): Promise<SessionEndpoint> {
    const manual = this.#static.get(sessionId);
    if (manual) return manual;

    if (!this.#hubUrl) {
      throw new WorkerError(404, 'session_unknown', `Sesión "${sessionId}" no registrada y sin WORKER_HUB_URL`, false);
    }

    const headers: Record<string, string> = {};
    if (this.#hubToken) headers.authorization = `Bearer ${this.#hubToken}`;

    let res: Response;
    try {
      res = await fetch(`${this.#hubUrl}/api/v1/sessions/${encodeURIComponent(sessionId)}`, {
        headers,
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
      });
    } catch (err) {
      throw new WorkerError(503, 'hub_unreachable', `No se pudo consultar Swarm Hub: ${String(err)}`, true);
    }

    if (res.status === 404) {
      throw new WorkerError(404, 'session_not_found', `Sesión "${sessionId}" no existe en Swarm Hub`, false);
    }
    if (!res.ok) {
      throw new WorkerError(502, 'hub_error', `Swarm Hub respondió ${res.status}`, res.status >= 500);
    }

    const dto = (await res.json()) as HubSessionDto;
    if (dto.status === 'ended') {
      throw new WorkerError(410, 'session_ended', `Sesión "${sessionId}" ya finalizó`, false);
    }
    const rawWs = dto.cdp?.ws_url;
    if (!rawWs) {
      throw new WorkerError(502, 'missing_cdp_url', `Swarm Hub no devolvió cdp.ws_url para "${sessionId}"`, false);
    }

    // Reemplaza el placeholder <HUB_TOKEN> si el Hub lo incluyó y pasa el token real en header.
    const cleanedUrl = rawWs.replace(/\?token=<HUB_TOKEN>$/, '');
    return {
      session_id: sessionId,
      ws_url: cleanedUrl,
      headers: this.#hubToken ? { authorization: `Bearer ${this.#hubToken}` } : undefined,
      source: 'hub',
    };
  }

  /** Escucha GET /api/v1/events (SSE) del Hub para invalidar sesiones cerradas en tiempo real. */
  startHubWatcher(): void {
    if (!this.#hubUrl || this.#sseAbort) return;
    this.#sseAbort = new AbortController();
    void this.#watchLoop(this.#sseAbort.signal);
  }

  stopHubWatcher(): void {
    this.#sseAbort?.abort();
    this.#sseAbort = null;
  }

  async #watchLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 1000;
    while (!signal.aborted) {
      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' };
        if (this.#hubToken) headers.authorization = `Bearer ${this.#hubToken}`;
        const res = await fetch(`${this.#hubUrl}/api/v1/events`, { headers, signal });
        if (!res.ok || !res.body) throw new Error(`SSE HTTP ${res.status}`);
        backoffMs = 1000;

        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        while (!signal.aborted) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          const frames = buf.split('\n\n');
          buf = frames.pop() ?? '';
          for (const frame of frames) this.#handleSseFrame(frame);
        }
      } catch {
        if (signal.aborted) break;
      }
      try {
        await sleep(backoffMs, signal);
        backoffMs = Math.min(backoffMs * 2, 15_000);
      } catch {
        break;
      }
    }
  }

  #handleSseFrame(frame: string): void {
    let dataLine = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('data:')) dataLine += line.slice(5).trim();
    }
    if (!dataLine) return;
    try {
      const ev = JSON.parse(dataLine) as { type?: string; sessionId?: string; reason?: string };
      if (ev.type === 'session.ended' && ev.sessionId) {
        this.#onSessionEnded?.(ev.sessionId, ev.reason ?? 'hub_ended');
      }
    } catch {
      // Ignora frames no JSON (p. ej. comentarios keep-alive)
    }
  }
}
