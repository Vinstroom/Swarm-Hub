import http from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

/**
 * Navegador CDP falso: imita /json/version, /json/list y los WebSockets de DevTools de Chromium
 * (incluido el rechazo de Host que no sea localhost/IP). Responde a cualquier comando CDP.
 */
export interface FakeBrowser {
  port: number;
  urls: string[];
  close(): Promise<void>;
}

const isIpOrLocalhost = (host: string) => {
  const h = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':');
};

export async function startFakeBrowser(opts: { url?: string; port?: number } = {}): Promise<FakeBrowser> {
  const browserId = randomUUID();
  const pageId = randomUUID().replace(/-/g, '').toUpperCase().slice(0, 32);
  const urls = [opts.url ?? 'about:blank'];
  let port = 0;

  const server = http.createServer((req, res) => {
    if (!isIpOrLocalhost(req.headers.host ?? '')) {
      res.writeHead(500, { 'content-type': 'text/plain' });
      return res.end('Host header is specified and is not an IP address or localhost.');
    }
    const json = (body: unknown) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? '').split('?')[0];
    if (path === '/json/version') {
      return json({
        Browser: 'FakeWayfern/158.0.0.0',
        'Protocol-Version': '1.3',
        'User-Agent': 'Mozilla/5.0 (fake)',
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/${browserId}`,
      });
    }
    if (path === '/json/list' || path === '/json') {
      return json(
        urls.map((url, i) => ({
          id: i === 0 ? pageId : `${pageId}${i}`,
          type: 'page',
          title: url,
          url,
          webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${i === 0 ? pageId : `${pageId}${i}`}`,
          devtoolsFrontendUrl: `/devtools/inspector.html?ws=127.0.0.1:${port}/devtools/page/${pageId}`,
        })),
      );
    }
    if (path === '/json/new' && req.method === 'PUT') {
      urls.push(decodeURIComponent((req.url ?? '').split('?')[1] ?? 'about:blank'));
      return json({ id: `${pageId}${urls.length - 1}`, type: 'page', url: urls.at(-1) });
    }
    res.writeHead(404);
    res.end();
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (!(req.url ?? '').startsWith('/devtools/')) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (raw) => {
        let msg: { id?: number; method?: string; sessionId?: string };
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          return;
        }
        const result =
          msg.method === 'Browser.getVersion'
            ? { protocolVersion: '1.3', product: 'FakeWayfern/158.0.0.0', userAgent: 'fake', jsVersion: '13.0' }
            : msg.method === 'Target.getTargets'
              ? { targetInfos: urls.map((url) => ({ targetId: pageId, type: 'page', url, title: url, attached: false })) }
              : {};
        ws.send(JSON.stringify({ id: msg.id, result, ...(msg.sessionId ? { sessionId: msg.sessionId } : {}) }));
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;

  return {
    port,
    urls,
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
