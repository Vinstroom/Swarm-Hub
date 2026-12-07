import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { buildServer, createWorker } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { sleep } from '../src/types.ts';

function findChrome(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ];
  return candidates.find((c) => c && fs.existsSync(c)) ?? null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => resolve(port));
    });
  });
}

interface TestChrome {
  port: number;
  wsUrl: string;
  child: ChildProcess;
  userDataDir: string;
  kill(): Promise<void>;
}

async function launchTestChrome(chromePath: string, url: string): Promise<TestChrome> {
  const port = await freePort();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-worker-chrome-'));
  const child = spawn(
    chromePath,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      url,
    ],
    { stdio: 'ignore', windowsHide: true },
  );

  // Espera a que CDP responda en /json/version y la pestaña cargue.
  let wsUrl = '';
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (res.ok) {
        const v = (await res.json()) as { webSocketDebuggerUrl: string };
        wsUrl = v.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // Aún arrancando
    }
    await sleep(100);
  }
  assert.ok(wsUrl, `Chrome CDP no respondió en :${port}`);

  return {
    port,
    wsUrl,
    child,
    userDataDir,
    async kill() {
      if (!child.killed) {
        child.kill();
        await new Promise<void>((r) => {
          const t = setTimeout(r, 2000);
          child.once('exit', () => {
            clearTimeout(t);
            r();
          });
        });
      }
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

const CHAT_HTML = `<!doctype html>
<html lang="es">
<head><meta charset="utf-8"><title>QA Chat Fixture</title></head>
<body>
  <ul id="messages"></ul>
  <input id="chat-input" type="text" placeholder="Escribe..." />
  <div id="ce-input" contenteditable="true" role="textbox" style="min-height:24px;border:1px solid #999;"></div>
  <script>
    window.__keyTimes = [];
    const list = document.getElementById('messages');
    const appendMsg = (text) => {
      const li = document.createElement('li');
      li.className = 'msg';
      li.textContent = text;
      list.appendChild(li);
    };
    window.__pushExternal = (text) => appendMsg(text);

    const input = document.getElementById('chat-input');
    input.addEventListener('keydown', (e) => {
      window.__keyTimes.push({ key: e.key, t: performance.now() });
      if (e.key === 'Enter') {
        e.preventDefault();
        appendMsg(input.value);
        input.value = '';
      }
    });

    const ce = document.getElementById('ce-input');
    ce.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        appendMsg(ce.textContent.trim());
        ce.textContent = '';
      }
    });
  </script>
</body>
</html>`;

const FRAME_INPUT_HTML = `<!doctype html><html><body><div id="frame-input" hidden></div><div id="frame-input" contenteditable="true" role="textbox"></div></body></html>`;
const FRAME_CHAT_HTML = `<!doctype html><html><body><iframe src="/frame-input"></iframe></body></html>`;

const CHROME = findChrome();

test(
  'E2E real CDP: escritura natural, cola WS, MutationObserver + webhook, concurrencia y reconexión',
  { skip: !CHROME && 'No se encontró Chrome/Edge instalado para pruebas CDP reales', timeout: 60_000 },
  async () => {
    // 1) Servidor HTTP con página de prueba + receptor de webhooks.
    const webhookHits: Array<Record<string, unknown>> = [];
    const fixtureServer = http.createServer((req, res) => {
      if (req.url === '/chat') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(CHAT_HTML);
      }
      if (req.url === '/frame-chat') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FRAME_CHAT_HTML);
      }
      if (req.url === '/frame-input') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(FRAME_INPUT_HTML);
      }
      if (req.url === '/webhook' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          webhookHits.push(JSON.parse(body));
          res.writeHead(204);
          res.end();
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => fixtureServer.listen(0, '127.0.0.1', r));
    const fixturePort = (fixtureServer.address() as AddressInfo).port;
    const chatUrl = `http://127.0.0.1:${fixturePort}/chat`;
    const webhookUrl = `http://127.0.0.1:${fixturePort}/webhook`;

    // 2) Cola WebSocket externa de prueba.
    const queuePort = await freePort();
    const queueClients = new Set<WebSocket>();
    const queueServer = new WebSocketServer({ host: '127.0.0.1', port: queuePort });
    queueServer.on('connection', (ws) => {
      queueClients.add(ws);
      ws.on('close', () => queueClients.delete(ws));
    });

    // 3) Dos instancias reales de Chrome headless por CDP.
    const chrome1 = await launchTestChrome(CHROME!, chatUrl);
    let chrome2 = await launchTestChrome(CHROME!, chatUrl);

    // 4) Arranca Swarm Worker apuntando a la cola WS (sin Hub externo).
    const workerPort = await freePort();
    const cfg = loadConfig({
      host: '127.0.0.1',
      port: workerPort,
      hubUrl: null,
      queueWsUrl: `ws://127.0.0.1:${queuePort}`,
      defaultActionTimeoutMs: 5_000,
    });
    const worker = createWorker(cfg);
    const app = await buildServer(worker);
    worker.start();
    await app.listen({ host: cfg.host, port: cfg.port });
    const base = `http://127.0.0.1:${workerPort}`;

    // Espera a que el consumidor WS se conecte a la cola externa.
    const waitFor = async (pred: () => boolean, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (pred()) return;
        await sleep(30);
      }
      assert.fail('Timeout esperando condición');
    };
    await waitFor(() => queueClients.size === 1);

    // Suscriptor WS local al bus del worker.
    const busEvents: Array<Record<string, unknown>> = [];
    const busWs = new WebSocket(`ws://127.0.0.1:${workerPort}/ws`);
    await new Promise<void>((r) => busWs.once('open', r));
    busWs.on('message', (raw) => busEvents.push(JSON.parse(raw.toString())));

    try {
      // Registra ambas sesiones CDP por session_id.
      for (const [sid, ch] of [
        ['sess-1', chrome1],
        ['sess-2', chrome2],
      ] as const) {
        const reg = await fetch(`${base}/api/v1/sessions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: sid, ws_url: ch.wsUrl, connect: true }),
        });
        assert.equal(reg.status, 201);
      }

      // Adjunta MutationObserver pasivo sobre sess-1 hacia el webhook local.
      const obsRes = await fetch(`${base}/api/v1/observers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'obs-chat',
          session_id: 'sess-1',
          container_selector: '#messages',
          item_selector: '.msg',
          url_match: '/chat',
          webhook_url: webhookUrl,
        }),
      });
      assert.equal(obsRes.status, 201);

      // A) Escritura natural por HTTP (?wait=true) con acentos + emoji y medición de jitter.
      const msg1 = '¡Hola QA 😅!';
      const job1 = await fetch(`${base}/api/v1/jobs?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess-1',
          target_selector: '#chat-input',
          text: msg1,
          typing_speed_ms: 25,
          jitter_ratio: 0.35,
        }),
      }).then((r) => r.json() as Promise<{ status: string; chars: number; duration_ms: number }>);

      assert.equal(job1.status, 'completed');
      assert.equal(job1.chars, 11);
      // 10 huecos * ~25 ms + pausa pre-Enter → debe tardar claramente más de 150 ms.
      assert.ok(job1.duration_ms >= 150, `duración demasiado corta: ${job1.duration_ms}ms`);

      // El MutationObserver debe haber emitido el texto al bus WS Y al webhook local.
      await waitFor(() => webhookHits.some((h) => h.text === msg1));
      await waitFor(() => busEvents.some((e) => e.type === 'dom.text' && e.text === msg1));

      // B) Escritura en [contenteditable] consumida desde la cola WebSocket externa.
      const msg2 = 'Mensaje vía cola WS';
      const [queueSock] = queueClients;
      queueSock.send(
        JSON.stringify({
          id: 'ws-job-1',
          session_id: 'sess-1',
          target_selector: '#ce-input',
          text: msg2,
          typing_speed_ms: 10,
        }),
      );
      await waitFor(() => busEvents.some((e) => e.type === 'job.completed' && e.job_id === 'ws-job-1'));
      await waitFor(() => webhookHits.some((h) => h.text === msg2));

      // C) Recarga de página: el MutationObserver se re-adjunta automáticamente.
      const page1 = await worker.pool.getPage('sess-1', '/chat');

      // El editor puede estar dentro de un iframe, como el chat en vivo de YouTube.
      const framePage = await page1.context().newPage();
      await framePage.goto(`${chatUrl.replace('/chat', '/frame-chat')}`);
      const frameJob = await fetch(`${base}/api/v1/jobs?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess-1',
          target_selector: '#frame-input',
          text: 'mensaje dentro del iframe',
          typing_speed_ms: 0,
          press_enter: false,
          url_match: '/frame-chat',
          max_attempts: 1,
        }),
      }).then((r) => r.json() as Promise<{ status: string }>);
      assert.equal(frameJob.status, 'completed');
      const editor = framePage.frameLocator('iframe').locator('#frame-input').last();
      assert.equal(await editor.textContent(), 'mensaje dentro del iframe');
      await framePage.close();

      await page1.reload({ waitUntil: 'load' });
      await sleep(150);
      await page1.evaluate(() => (window as unknown as { __pushExternal: (t: string) => void }).__pushExternal('post-reload-msg'));
      await waitFor(() => webhookHits.some((h) => h.text === 'post-reload-msg'));

      // D) Concurrencia multi-sesión + serialización estricta por sesión.
      const batchRes = await fetch(`${base}/api/v1/jobs?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jobs: [
            { session_id: 'sess-1', target_selector: '#chat-input', text: 's1-primero', typing_speed_ms: 8 },
            { session_id: 'sess-1', target_selector: '#chat-input', text: 's1-segundo', typing_speed_ms: 8 },
            { session_id: 'sess-2', target_selector: '#chat-input', text: 's2-primero', typing_speed_ms: 8 },
            { session_id: 'sess-2', target_selector: '#chat-input', text: 's2-segundo', typing_speed_ms: 8 },
          ],
        }),
      }).then((r) => r.json() as Promise<{ results: Array<{ status: string }> }>);
      assert.ok(batchRes.results.every((r) => r.status === 'completed'));

      const page2 = await worker.pool.getPage('sess-2', '/chat');
      const msgs1 = await page1.locator('#messages .msg').allTextContents();
      const msgs2 = await page2.locator('#messages .msg').allTextContents();
      assert.deepEqual(msgs1.slice(-2), ['s1-primero', 's1-segundo']);
      assert.deepEqual(msgs2, ['s2-primero', 's2-segundo']);

      // E) Timeout limpio cuando el selector no existe.
      const missingRes = await fetch(`${base}/api/v1/jobs?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess-2',
          target_selector: '#no-existe',
          text: 'hola',
          typing_speed_ms: 5,
          timeout_ms: 700,
          max_attempts: 1,
        }),
      });
      assert.equal(missingRes.status, 502);
      const missingBody = (await missingRes.json()) as { status: string; error: string };
      assert.equal(missingBody.status, 'failed');
      assert.ok(missingBody.error.includes('Timeout') || missingBody.error.includes('700ms'));

      // F) Resiliencia: cae Chrome #2 → evento session.disconnected → nuevo endpoint → reconexión limpia.
      await chrome2.kill();
      await waitFor(() => busEvents.some((e) => e.type === 'session.disconnected' && e.session_id === 'sess-2'));

      chrome2 = await launchTestChrome(CHROME!, chatUrl);
      await fetch(`${base}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ session_id: 'sess-2', ws_url: chrome2.wsUrl }),
      });
      const recovered = await fetch(`${base}/api/v1/jobs?wait=true`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          session_id: 'sess-2',
          target_selector: '#chat-input',
          text: 'reconectado',
          typing_speed_ms: 5,
        }),
      }).then((r) => r.json() as Promise<{ status: string }>);
      assert.equal(recovered.status, 'completed');

      // G) Telemetría de salud y event loop sin bloqueo.
      const health = (await fetch(`${base}/api/v1/health`).then((r) => r.json())) as {
        worker: string;
        connected_sessions: number;
        event_loop_lag_ms: { p99: number };
      };
      assert.equal(health.worker, 'ok');
      assert.equal(health.connected_sessions, 2);
      assert.ok(health.event_loop_lag_ms.p99 < 250, `Event loop lag alto: ${health.event_loop_lag_ms.p99}ms`);
    } finally {
      busWs.close();
      await worker.stop();
      await app.close();

      // Verifica que apagar el worker desconectó CDP SIN matar Chrome #1.
      const stillAlive = await fetch(`http://127.0.0.1:${chrome1.port}/json/version`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(stillAlive.status, 200, 'worker.stop() no debe cerrar los navegadores remotos');

      await chrome1.kill();
      await chrome2.kill();
      for (const c of queueClients) c.terminate();
      await new Promise<void>((r) => queueServer.close(() => r()));
      await new Promise<void>((r) => fixtureServer.close(() => r()));
    }
  },
);
