/**
 * Test de punta a punta: Hub real (Fastify + SQLite) contra el simulador de Donut con navegador CDP falso.
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import type { FastifyInstance } from 'fastify';
import { buildServer, createHub, type Hub } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { startMockDonut, type MockDonut } from '../dev/mock-donut.ts';
import { sleep } from '../src/lib/util.ts';

let tmp: string;
let mock: MockDonut;
let hub: Hub;
let app: FastifyInstance;
let base: string;

async function api<T = any>(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await sleep(50);
  }
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-hub-test-'));
  mock = await startMockDonut({ port: 0, token: 't0k', dataDir: path.join(tmp, 'donut'), browser: 'fake', quiet: true });
  const cfg = loadConfig({
    dbFile: path.join(tmp, 'hub.db'),
    hubToken: null,
    donutUrlEnv: mock.url,
    donutTokenEnv: 't0k',
    webDist: path.join(tmp, 'no-web'),
    // Sin servicios externos: este Hub de prueba no debe hablar con tu Listen/Agents/Worker reales.
    listenUrl: null,
    agentsUrl: null,
    workerUrl: null,
  });
  hub = createHub(cfg);
  app = await buildServer(hub);
  await app.listen({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

after(async () => {
  hub.launcher.shutdown();
  await app.close();
  await mock.close();
  hub.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Swarm Hub E2E (mock Donut)', () => {
  const ids: Record<string, string> = {};

  test('salud del motor', async () => {
    const { body } = await api('GET', '/api/v1/health');
    assert.equal(body.engine.ok, true);
  });

  test('CRUD de perfiles con tags y persona, espejados en Donut', async () => {
    for (const [name, tags, os_] of [
      ['es-buyer-01', ['qa', 'geo:es', 'android'], 'android'],
      ['es-buyer-02', ['qa', 'geo:es', 'ios'], 'ios'],
      ['mx-browser-01', ['qa', 'geo:mx'], 'windows'],
      ['banned-01', ['qa', 'banned'], 'windows'],
    ] as const) {
      const { status, body } = await api('POST', '/api/v1/profiles', {
        name,
        tags,
        persona_format: 'json',
        persona_config: JSON.stringify({ persona: name, goal: 'checkout flow' }),
        engine: { os: os_, proxy_id: 'mock-proxy-es' },
      });
      assert.equal(status, 201, JSON.stringify(body));
      assert.equal(body.sync_state, 'synced');
      assert.ok(body.donut_id);
      assert.deepEqual(mock.profiles.get(body.donut_id)!.tags.sort(), [...tags].sort());
      ids[name] = body.id;
    }
    const dup = await api('POST', '/api/v1/profiles', { name: 'ES-BUYER-01' });
    assert.equal(dup.status, 409);

    const badJson = await api('POST', '/api/v1/profiles', { name: 'x', persona_format: 'json', persona_config: '{nope' });
    assert.equal(badJson.status, 400);

    const badTag = await api('POST', '/api/v1/profiles', { name: 'y', tags: ['con espacio'] });
    assert.equal(badTag.status, 400);
  });

  test('filtro avanzado por tags y texto', async () => {
    const q = encodeURIComponent('qa geo:* -banned "checkout"');
    const { body } = await api('GET', `/api/v1/profiles?q=${q}`);
    assert.deepEqual(body.items.map((p: any) => p.name), ['es-buyer-01', 'es-buyer-02', 'mx-browser-01']);
    const ast = await api('POST', '/api/v1/profiles/query', { filter: { and: [{ tag: 'geo:es' }, { tag: 'ios' }] } });
    assert.deepEqual(ast.body.items.map((p: any) => p.name), ['es-buyer-02']);
    const bad = await api('GET', `/api/v1/profiles?q=${encodeURIComponent('(qa')}`);
    assert.equal(bad.status, 400);
  });

  test('editar: optimistic locking, tags y SO inmutable', async () => {
    const id = ids['mx-browser-01'];
    const cur = (await api('GET', `/api/v1/profiles/${id}`)).body;
    const ok = await api('PATCH', `/api/v1/profiles/${id}`, {
      tags: ['qa', 'geo:mx', 'desktop'],
      persona_config: '{"persona":"mx"}',
      row_version: cur.row_version,
    });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual(mock.profiles.get(cur.donut_id)!.tags.sort(), ['desktop', 'geo:mx', 'qa']);
    const stale = await api('PATCH', `/api/v1/profiles/${id}`, { description: 'x', row_version: cur.row_version });
    assert.equal(stale.status, 409);
    const osChange = await api('PATCH', `/api/v1/profiles/${id}`, { engine: { os: 'macos' } });
    assert.equal(osChange.status, 400);
  });

  test('clonar: fingerprint nuevo por defecto, mismo bajo demanda, storage opcional', async () => {
    const src = (await api('GET', `/api/v1/profiles/${ids['es-buyer-01']}`)).body;
    mock.profiles.get(src.donut_id)!.storage = { cookies: [{ name: 'sid', value: '1' }], origins: [] };

    const a = await api('POST', `/api/v1/profiles/${src.id}/clone`, { name: 'es-buyer-01-clone' });
    assert.equal(a.status, 201, JSON.stringify(a.body));
    const cloneA = mock.profiles.get(a.body.profile.donut_id)!;
    assert.notEqual(cloneA.fingerprint, mock.profiles.get(src.donut_id)!.fingerprint);
    assert.equal(cloneA.proxy_id, null, 'proxy por defecto: none');
    assert.equal(cloneA.fingerprint_os, 'android');
    assert.deepEqual(a.body.profile.tags, src.tags);
    assert.equal(a.body.profile.cloned_from_id, src.id);

    const b = await api('POST', `/api/v1/profiles/${src.id}/clone`, {
      name: 'es-buyer-01-twin',
      fingerprint: 'same',
      proxy: 'same',
      copy_storage: true,
      copy_tags: false,
    });
    assert.equal(b.status, 201, JSON.stringify(b.body));
    const cloneB = mock.profiles.get(b.body.profile.donut_id)!;
    assert.equal(cloneB.fingerprint, mock.profiles.get(src.donut_id)!.fingerprint);
    assert.equal(cloneB.proxy_id, 'mock-proxy-es');
    assert.deepEqual(cloneB.storage.cookies, [{ name: 'sid', value: '1' }]);
    assert.equal(b.body.warnings.length, 2);
    ids.twin = b.body.profile.id;
  });

  test('bulk tags y renombrar tag re-espeja en Donut', async () => {
    const r = await api('POST', '/api/v1/profiles/bulk', { filter: 'geo:es', add_tags: ['wave-1'] });
    assert.equal(r.status, 200);
    const tags = (await api('GET', '/api/v1/tags')).body;
    const wave = tags.find((t: any) => t.name === 'wave-1');
    assert.equal(wave.profile_count, 3);
    await api('PATCH', `/api/v1/tags/${wave.id}`, { name: 'wave-2' });
    const donutId = (await api('GET', `/api/v1/profiles/${ids['es-buyer-02']}`)).body.donut_id;
    await waitFor(async () => mock.profiles.get(donutId)!.tags.includes('wave-2'));
  });

  test('reconciliación: adopta ediciones hechas en Donut e importa perfiles nuevos', async () => {
    const p = (await api('GET', `/api/v1/profiles/${ids['banned-01']}`)).body;
    mock.editProfile(p.donut_id, { tags: ['qa', 'banned', 'from-donut'], name: 'banned-01-renamed' });
    const created = await fetch(`${mock.url}/v1/profiles`, {
      method: 'POST',
      headers: { authorization: 'Bearer t0k', 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'made-in-donut', browser: 'wayfern', tags: ['manual'] }),
    }).then((r) => r.json() as Promise<any>);

    await api('POST', '/api/v1/engine/reconcile');
    const after = (await api('GET', `/api/v1/profiles/${p.id}`)).body;
    assert.deepEqual(after.tags, ['banned', 'from-donut', 'qa']);
    assert.equal(after.name, 'banned-01-renamed');
    const imported = (await api('GET', '/api/v1/profiles?q=manual')).body.items;
    assert.equal(imported.length, 1);
    assert.equal(imported[0].donut_id, created.profile.id);
  });

  let batchSessionIds: string[] = [];

  test('batch launcher escalonado → sesiones con endpoints CDP', async () => {
    const preview = await api('POST', '/api/v1/batches/preview', { filter: 'qa -banned' });
    // 4 = 2 es-buyer + mx + clon (el gemelo se clonó sin tags)
    assert.equal(preview.body.count, 4);

    const t0 = Date.now();
    const { status, body } = await api('POST', '/api/v1/batches', {
      name: 'smoke',
      filter: 'qa -banned',
      target_url: 'https://example.com/checkout',
      stagger_ms: 120,
      jitter_ms: 0,
      max_concurrency: 3,
      cpu_ceiling_pct: 100,
      mem_floor_mb: 0,
      est_mem_per_instance_mb: 0,
    });
    assert.equal(status, 201, JSON.stringify(body));
    assert.equal(body.total, 4);

    // max_concurrency=3 → se detiene en 3 abiertas
    const waiting = await waitFor(async () => {
      const b = (await api('GET', `/api/v1/batches/${body.id}`)).body;
      return b.counts.running === 3 && b.wait_reason?.includes('Concurrencia') ? b : undefined;
    });
    assert.ok(Date.now() - t0 >= 2 * 120, 'lanzamientos escalonados');
    assert.equal(waiting.counts.queued, 1);

    const sessions = (await api('GET', `/api/v1/sessions?batch_id=${body.id}`)).body;
    assert.equal(sessions.length, 3);
    for (const s of sessions) {
      assert.match(s.cdp.ws_url, /^ws:\/\/127\.0\.0\.1:\d+\/cdp\//);
      assert.ok(s.cdp.direct.port > 0);
    }
    const fake = [...mock.running.values()][0].fake!;
    assert.ok(fake.urls.includes('https://example.com/checkout'));

    // Cerrar una libera hueco → el lote lanza el último
    await api('POST', `/api/v1/sessions/${sessions[0].session_id}/stop`);
    const done = await waitFor(async () => {
      const b = (await api('GET', `/api/v1/batches/${body.id}`)).body;
      return b.status === 'completed' ? b : undefined;
    });
    assert.equal(done.counts.running, 3);
    assert.equal(done.counts.stopped, 1);
    batchSessionIds = (await api('GET', `/api/v1/sessions?batch_id=${body.id}`)).body.map((s: any) => s.session_id);
    assert.equal(batchSessionIds.length, 3);
  });

  test('gateway CDP: /json/version reescrito y WebSocket proxied', async () => {
    const s = (await api('GET', `/api/v1/sessions/${batchSessionIds[0]}`)).body;
    const version: any = await fetch(`${s.cdp.http_url}/json/version`).then((r) => r.json());
    assert.equal(version.webSocketDebuggerUrl, s.cdp.ws_url);
    const list: any = await fetch(`${s.cdp.http_url}/json/list`).then((r) => r.json());
    assert.match(list[0].webSocketDebuggerUrl, new RegExp(`/cdp/${s.session_id}/devtools/page/`));

    const reply = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(version.webSocketDebuggerUrl);
      ws.on('open', () => ws.send(JSON.stringify({ id: 7, method: 'Browser.getVersion' })));
      ws.on('message', (d) => {
        resolve(JSON.parse(d.toString()));
        ws.close();
      });
      ws.on('error', reject);
    });
    assert.equal(reply.id, 7);
    assert.equal(reply.result.product, 'FakeWayfern/158.0.0.0');

    const pageReply = await new Promise<any>((resolve, reject) => {
      const ws = new WebSocket(list[0].webSocketDebuggerUrl);
      ws.on('open', () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.enable' })));
      ws.on('message', (d) => {
        resolve(JSON.parse(d.toString()));
        ws.close();
      });
      ws.on('error', reject);
    });
    assert.equal(pageReply.id, 1);
  });

  test('seguridad local: Host y Origin ajenos bloqueados (también en WebSocket)', async () => {
    // fetch no permite cambiar Host: usamos http.request (simula DNS rebinding)
    const evilHost = await new Promise<number>((resolve, reject) => {
      const u = new URL(base);
      http
        .get({ host: u.hostname, port: u.port, path: '/api/v1/profiles', headers: { host: 'evil.example:8790' } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        })
        .on('error', reject);
    });
    assert.equal(evilHost, 403);
    const evilOrigin = await api('GET', '/api/v1/profiles', undefined, { origin: 'https://evil.example' });
    assert.equal(evilOrigin.status, 403);
    const sameOrigin = await api('GET', '/api/v1/profiles', undefined, { origin: base });
    assert.equal(sameOrigin.status, 200);

    const s = (await api('GET', `/api/v1/sessions/${batchSessionIds[0]}`)).body;
    const wsStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(s.cdp.ws_url, { headers: { origin: 'https://evil.example' } });
      ws.on('unexpected-response', (req, res) => {
        resolve(res.statusCode ?? 0);
        req.destroy();
      });
      ws.on('open', () => resolve(101));
      ws.on('error', () => {});
    });
    assert.equal(wsStatus, 403);
  });

  test('watcher: un navegador que muere termina la sesión y el job', async () => {
    const s = (await api('GET', `/api/v1/sessions/${batchSessionIds[0]}`)).body;
    const p = (await api('GET', `/api/v1/profiles/${s.profile_id}`)).body;
    await mock.crashBrowser(p.donut_id);
    await hub.sessions.watch();
    await hub.sessions.watch();
    const ended = (await api('GET', `/api/v1/sessions/${s.session_id}`)).body;
    assert.equal(ended.status, 'ended');
    assert.equal(ended.end_reason, 'exited');
  });

  test('lanzar perfil individual y eliminar perfil (cierra la sesión y borra en Donut)', async () => {
    const launched = await api('POST', `/api/v1/profiles/${ids.twin}/launch`, { headless: true });
    assert.equal(launched.status, 201, JSON.stringify(launched.body));
    assert.equal(launched.body.headless, true);
    const donutId = (await api('GET', `/api/v1/profiles/${ids.twin}`)).body.donut_id;
    const del = await api('DELETE', `/api/v1/profiles/${ids.twin}`);
    assert.equal(del.status, 204);
    assert.equal(mock.profiles.has(donutId), false);
    assert.equal((await api('GET', `/api/v1/profiles/${ids.twin}`)).status, 404);
    assert.equal((await api('GET', `/api/v1/sessions/${launched.body.session_id}`)).body.status, 'ended');
  });

  test('Donut caído: el perfil queda pendiente y se sincroniza al volver', async () => {
    hub.cfg.donutUrlEnv = 'http://127.0.0.1:9'; // puerto cerrado
    const { status, body } = await api('POST', '/api/v1/profiles', { name: 'offline-01', tags: ['qa'] });
    assert.equal(status, 201);
    assert.equal(body.sync_state, 'pending_create');
    assert.match(body.sync_error, /No se pudo conectar/);
    const health = (await api('GET', '/api/v1/engine/health')).body;
    assert.equal(health.ok, false);
    assert.equal(health.reason, 'unreachable');

    hub.cfg.donutUrlEnv = mock.url;
    await api('POST', '/api/v1/engine/reconcile');
    const synced = (await api('GET', `/api/v1/profiles/${body.id}`)).body;
    assert.equal(synced.sync_state, 'synced');
    assert.ok(mock.profiles.has(synced.donut_id));
    const dupes = [...mock.profiles.values()].filter((p) => p.name === 'offline-01');
    assert.equal(dupes.length, 1);
  });

  test('swarm logs_only: escucha URL en Listen, sincroniza persona_config crudo y guarda logs en el perfil', async () => {
    const listenCalls: Array<{ method: string; url: string; body?: any }> = [];
    let syncedPayload: any = null;
    let agentsWsClient: WebSocket | null = null;

    const fakeListen = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const parsed = body ? JSON.parse(body) : undefined;
        listenCalls.push({ method: req.method!, url: req.url!, body: parsed });
        if (req.url === '/api/v1/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (req.url === '/api/v1/streams' && req.method === 'POST') {
          res.writeHead(201, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ stream_id: 'st_radio1' }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });

    const fakeAgents = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/api/v1/health') {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ ok: true }));
        }
        if (req.url === '/api/v1/agents/sync' && req.method === 'PUT') {
          syncedPayload = JSON.parse(body);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify(syncedPayload.personas));
        }
        res.writeHead(404);
        res.end();
      });
    });
    const fakeAgentsWss = new WebSocketServer({ server: fakeAgents, path: '/ws' });
    fakeAgentsWss.on('connection', (ws) => {
      agentsWsClient = ws;
    });

    await new Promise<void>((r) => fakeListen.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => fakeAgents.listen(0, '127.0.0.1', r));
    const listenPort = (fakeListen.address() as AddressInfo).port;
    const agentsPort = (fakeAgents.address() as AddressInfo).port;

    const swarmCfg = loadConfig({
      dbFile: path.join(tmp, 'swarm-hub.db'),
      hubToken: null,
      donutUrlEnv: mock.url,
      donutTokenEnv: 't0k',
      listenUrl: `http://127.0.0.1:${listenPort}`,
      agentsUrl: `http://127.0.0.1:${agentsPort}`,
      workerUrl: null,
    });
    const swarmHub = createHub(swarmCfg);
    const swarmApp = await buildServer(swarmHub);
    swarmHub.swarm.start();
    const swarmUrl = await swarmApp.listen({ host: '127.0.0.1', port: 0 });

    try {
      const pRes = await fetch(`${swarmUrl}/api/v1/profiles`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'RadioOyente',
          tags: ['radio'],
          persona_config: 'Bot - Comenta las noticias de la radio con ironía corta.',
        }),
      });
      assert.equal(pRes.status, 201);
      const profile = (await pRes.json()) as { id: string };

      // Espera conexión WS de SwarmBridge a fakeAgents.
      await waitFor(async () => agentsWsClient !== null);

      const bRes = await fetch(`${swarmUrl}/api/v1/batches`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          filter: 'radio',
          target_url: 'https://radio.example.com/live.mp3',
          swarm: { enabled: true, mode: 'logs_only' },
        }),
      });
      assert.equal(bRes.status, 201);
      const batch = (await bRes.json()) as { id: string; swarm: { stream_id: string; mode: string } };
      assert.equal(batch.swarm.stream_id, 'st_radio1');
      assert.equal(batch.swarm.mode, 'logs_only');
      assert.equal(listenCalls.find((c) => c.url === '/api/v1/streams')?.body.url, 'https://radio.example.com/live.mp3');
      assert.equal(syncedPayload.personas[0].display_name, 'RadioOyente');
      assert.equal(syncedPayload.personas[0].raw_persona, true);
      assert.equal(
        syncedPayload.personas[0].system_prompt,
        'Bot - Comenta las noticias de la radio con ironía corta.',
      );

      // Emite respuesta simulada desde Agents → debe guardarse en logs del perfil.
      agentsWsClient!.send(
        JSON.stringify({
          type: 'agent.output',
          id: 'out-test-1',
          agent_id: profile.id,
          stream_id: 'st_radio1',
          text: 'Otra subida más, qué sorpresa…',
          trigger: { text: 'Suben los precios del transporte mañana.' },
          delay_ms: 2100,
          llm: { model: 'deepseek-v4-1-flash-1017' },
        }),
      );

      const logs = await waitFor(async () => {
        const list = (await fetch(`${swarmUrl}/api/v1/profiles/${profile.id}/logs`).then((r) => r.json())) as Array<{
          text: string;
          trigger_text: string;
          reason: string | null;
        }>;
        return list.length > 0 ? list : undefined;
      });
      assert.equal(logs[0].text, 'Otra subida más, qué sorpresa…');
      assert.equal(logs[0].trigger_text, 'Suben los precios del transporte mañana.');
      assert.equal(logs[0].reason, null, 'logs_only nunca intenta escribir en un chat');

      const stopRes = await fetch(`${swarmUrl}/api/v1/batches/${batch.id}/stop-all`, { method: 'POST', body: '{}' , headers: { 'content-type': 'application/json' }});
      assert.equal(stopRes.status, 200);
      assert.ok(listenCalls.some((c) => c.method === 'DELETE' && c.url === '/api/v1/streams/st_radio1'));

      const delLogs = await fetch(`${swarmUrl}/api/v1/profiles/${profile.id}/logs`, { method: 'DELETE' });
      assert.equal(delLogs.status, 204);
    } finally {
      swarmHub.swarm.stop();
      await swarmApp.close();
      swarmHub.db.close();
      fakeAgentsWss.close();
      await new Promise<void>((r) => fakeListen.close(() => r()));
      await new Promise<void>((r) => fakeAgents.close(() => r()));
    }
  });
});
