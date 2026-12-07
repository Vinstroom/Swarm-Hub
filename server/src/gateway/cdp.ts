import type { FastifyInstance, FastifyRequest } from 'fastify';
import WebSocket from 'ws';
import type { SessionService, SessionRow } from '../services/sessions.ts';

/**
 * Gateway CDP: los puertos de depuración de Wayfern solo escuchan en 127.0.0.1; los clientes
 * (Playwright, Puppeteer, agentes) se conectan aquí y el Hub hace de proxy.
 *
 *   WS   /cdp/:sid                    → ws://127.0.0.1:<port>/devtools/browser/<id>
 *   WS   /cdp/:sid/devtools/<...>     → ws://127.0.0.1:<port>/devtools/<...>   (targets de página)
 *   GET  /cdp/:sid/json/version|list  → JSON con las URLs reescritas hacia el gateway
 *
 * Abrir una conexión nueva hacia 127.0.0.1 también evita el chequeo de Host de Chromium
 * (rechaza /json/* si el Host no es localhost o una IP, p. ej. host.docker.internal).
 */

const MAX_PAYLOAD = 512 * 1024 * 1024; // capturas de pantalla / PDFs grandes

export function gatewayUrls(req: FastifyRequest, sessionId: string, tokenRequired: boolean) {
  const host = req.headers.host ?? '127.0.0.1';
  const q = tokenRequired ? '?token=<HUB_TOKEN>' : '';
  return {
    ws_url: `ws://${host}/cdp/${sessionId}${q}`,
    http_url: `http://${host}/cdp/${sessionId}${q}`,
  };
}

function activeSession(sessions: SessionService, sid: string): SessionRow | null {
  const s = sessions.row(sid);
  return s && s.status !== 'ended' ? s : null;
}

function rewriteTargets(body: unknown, s: SessionRow, req: FastifyRequest): unknown {
  const host = req.headers.host ?? '127.0.0.1';
  const token = (req.query as { token?: string } | undefined)?.token;
  const upstreamHosts = [`127.0.0.1:${s.cdp_port}`, `localhost:${s.cdp_port}`, `[::1]:${s.cdp_port}`];
  const gatewayBase = `${host}/cdp/${s.id}`;

  const fix = (obj: Record<string, unknown>) => {
    if (typeof obj.webSocketDebuggerUrl === 'string') {
      const u = new URL(obj.webSocketDebuggerUrl);
      const isBrowser = u.pathname === s.ws_path;
      const out = new URL(`ws://${gatewayBase}${isBrowser ? '' : u.pathname}`);
      if (token) out.searchParams.set('token', token);
      obj.webSocketDebuggerUrl = out.toString();
    }
    if (typeof obj.devtoolsFrontendUrl === 'string') {
      let v = obj.devtoolsFrontendUrl;
      for (const h of upstreamHosts) v = v.split(`${h}/`).join(`${gatewayBase}/`);
      obj.devtoolsFrontendUrl = v;
    }
    return obj;
  };
  if (Array.isArray(body)) return body.map((x) => fix(x as Record<string, unknown>));
  if (body && typeof body === 'object') return fix(body as Record<string, unknown>);
  return body;
}

function safeCloseCode(code: number): number {
  // 1005/1006/1015 están reservados y no se pueden enviar.
  return code === 1005 || code === 1006 || code === 1015 || code < 1000 || code >= 5000 ? 1011 : code;
}

function pipe(client: WebSocket, upstreamUrl: string, onClose: () => void) {
  const upstream = new WebSocket(upstreamUrl, { perMessageDeflate: false, maxPayload: MAX_PAYLOAD });
  const pending: [WebSocket.RawData, boolean][] = [];
  let closed = false;

  const closeBoth = (code: number, reason: string) => {
    if (closed) return;
    closed = true;
    onClose();
    const c = safeCloseCode(code);
    if (client.readyState === WebSocket.OPEN || client.readyState === WebSocket.CONNECTING) client.close(c, reason);
    if (upstream.readyState === WebSocket.OPEN) upstream.close(c, reason);
    else if (upstream.readyState === WebSocket.CONNECTING) upstream.terminate();
  };

  client.on('message', (data, isBinary) => {
    if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
    else pending.push([data, isBinary]);
  });
  upstream.on('open', () => {
    for (const [data, isBinary] of pending.splice(0)) upstream.send(data, { binary: isBinary });
  });
  upstream.on('message', (data, isBinary) => {
    if (client.readyState === WebSocket.OPEN) client.send(data, { binary: isBinary });
  });
  client.on('close', (code, reason) => closeBoth(code, reason.toString()));
  upstream.on('close', (code, reason) => closeBoth(code, reason.toString()));
  client.on('error', () => closeBoth(1011, 'client error'));
  upstream.on('error', (err) => closeBoth(1011, `upstream: ${err.message}`.slice(0, 120)));
}

export function registerCdpGateway(app: FastifyInstance, sessions: SessionService) {
  for (const path of ['/cdp/:sid/json/version', '/cdp/:sid/json/list', '/cdp/:sid/json']) {
    app.get(path, async (req, reply) => {
      const { sid } = req.params as { sid: string };
      const s = activeSession(sessions, sid);
      if (!s) return reply.code(404).send({ error: 'session_not_found', message: 'Sesión no encontrada o terminada' });
      const suffix = req.url.split('?')[0].slice(`/cdp/${sid}`.length);
      try {
        const res = await fetch(`http://127.0.0.1:${s.cdp_port}${suffix}`, { signal: AbortSignal.timeout(5000) });
        const body = await res.json();
        return reply.code(res.status).send(rewriteTargets(body, s, req));
      } catch (err) {
        return reply.code(502).send({ error: 'cdp_unreachable', message: String(err) });
      }
    });
  }

  const wsHandler = (socket: WebSocket, req: FastifyRequest) => {
    const { sid } = req.params as { sid: string; '*': string };
    const s = activeSession(sessions, sid);
    if (!s) {
      socket.close(4404, 'session not found');
      return;
    }
    const rest = (req.params as { '*'?: string })['*'];
    const upstreamPath = rest !== undefined ? `/devtools/${rest}` : s.ws_path;
    const untrack = sessions.trackConnection(s.id, socket);
    pipe(socket, `ws://127.0.0.1:${s.cdp_port}${upstreamPath}`, untrack);
  };

  app.get('/cdp/:sid', { websocket: true }, wsHandler);
  app.get('/cdp/:sid/devtools/*', { websocket: true }, wsHandler);
}

export const GATEWAY_MAX_PAYLOAD = MAX_PAYLOAD;
