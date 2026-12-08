/**
 * Canales: normalización de URLs, agrupación en transmisiones y flujo completo contra Listen/Agents falsos.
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
import { openDb } from '../src/db/db.ts';
import { EventBus } from '../src/lib/events.ts';
import { sleep } from '../src/lib/util.ts';
import { BROADCAST_GAP_MS, ChannelService, defaultChannelName, normalizeUrl, platformFor } from '../src/services/channels.ts';
import { startMockDonut, type MockDonut } from '../dev/mock-donut.ts';

async function waitFor<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await sleep(50);
  }
}

describe('ChannelService (unidad)', () => {
  test('URLs: normalización, plataforma y nombre por defecto', () => {
    assert.equal(normalizeUrl('HTTPS://Www.Twitch.tv/Pepe/?utm_source=x#chat'), 'https://www.twitch.tv/Pepe');
    assert.equal(normalizeUrl('https://radio.example.com/live.mp3?a=1&utm_medium=y'), 'https://radio.example.com/live.mp3?a=1');
    assert.equal(platformFor('https://www.twitch.tv/pepe'), 'twitch');
    assert.equal(platformFor('https://youtu.be/abc'), 'youtube');
    assert.equal(platformFor('https://radio.example.com/live.mp3'), 'stream');
    assert.equal(platformFor('rtmp://host/app/key'), 'stream');
    assert.equal(platformFor('https://example.com/en-vivo'), 'web');
    assert.equal(defaultChannelName('https://www.twitch.tv/pepe'), 'pepe');
    assert.equal(defaultChannelName('https://www.youtube.com/@canal/live'), 'canal');
    assert.equal(defaultChannelName('https://radio.example.com/live.mp3'), 'radio.example.com');
  });

  test('transmisiones: se agrupan por actividad y se cortan tras 15 min sin actividad', () => {
    const db = openDb(':memory:');
    const ch = new ChannelService(db, new EventBus());
    const c = ch.create({ url: 'https://www.twitch.tv/pepe' });
    const t0 = Date.parse('2026-12-06T20:00:00.000Z');
    const at = (min: number) => new Date(t0 + min * 60_000).toISOString();

    const b1 = ch.touch(c.id, at(0));
    assert.equal(ch.touch(c.id, at(10)), b1);
    assert.equal(ch.touch(c.id, at(24)), b1, 'dentro de 15 min de la última actividad');
    const b2 = ch.touch(c.id, at(24 + 16));
    assert.notEqual(b2, b1);
    // actividad atrasada (backfill) cae en la transmisión que la contiene
    assert.equal(ch.touch(c.id, at(5)), b1);

    const list = ch.listBroadcasts(c.id, {});
    assert.equal(list.length, 2);
    assert.equal(list[0].id, b2);
    assert.equal(list[1].started_at, at(0));
    assert.equal(list[1].ended_at, at(24));
    assert.equal(list[1].live, false, 'datos antiguos y canal sin escuchar: no está en vivo');

    // canal escuchando: la actividad reciente abre una transmisión en vivo, y sweep la cierra
    ch.setListenState(c.id, 'listening', null, 'st_x');
    const live = ch.touch(c.id, new Date().toISOString());
    assert.equal(ch.listBroadcasts(c.id, {})[0].live, true);
    assert.deepEqual(ch.sweep(Date.now() + BROADCAST_GAP_MS + 1000), [c.id]);
    assert.equal(ch.listBroadcasts(c.id, {}).find((b) => b.id === live)?.live, false);
    db.close();
  });
});

describe('Canales E2E (Listen y Agents falsos)', () => {
  let tmp: string;
  let mock: MockDonut;
  let hub: Hub;
  let app: FastifyInstance;
  let base: string;
  let listenSrv: http.Server;
  let agentsSrv: http.Server;
  let workerSrv: http.Server;
  let listenWss: WebSocketServer;
  let agentsWss: WebSocketServer;
  let listenWs: WebSocket | null = null;
  let agentsWs: WebSocket | null = null;
  const listenCalls: Array<{ method: string; url: string; body?: any }> = [];
  const workerCalls: Array<{ url: string; body: any }> = [];
  let synced: any = null;
  const listenTranscripts: any[] = [];
  const lostStreams = new Set<string>(); // streams que Listen "ha perdido" (responde 404)
  let listenDown = false; // Listen rechaza crear streams
  let workerFails = false;

  const api = async <T = any>(method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, {
      method,
      headers: body !== undefined ? { 'content-type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
  };

  const json = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-hub-channels-'));
    mock = await startMockDonut({ port: 0, token: 't0k', dataDir: path.join(tmp, 'donut'), browser: 'fake', quiet: true });

    listenSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        listenCalls.push({ method: req.method!, url: req.url!, body: body ? JSON.parse(body) : undefined });
        if (req.url === '/api/v1/streams' && req.method === 'POST') {
          if (listenDown) return json(res, 500, { error: 'listen caído (prueba)' });
          // Un id por URL, como hace Listen: .../pepe → st_pepe, .../otro → st_otro
          return json(res, 201, { stream_id: 'st_' + String(listenCalls.at(-1)?.body?.url ?? 'x').split('/').pop() });
        }
        if (req.method === 'GET' && /^\/api\/v1\/streams\/st_[^/]+$/.test(req.url ?? '') && lostStreams.has(req.url!.split('/').pop()!)) {
          return json(res, 404, { error: 'stream desconocido' });
        }
        if (req.url?.startsWith('/api/v1/streams/st_pepe/transcript')) return json(res, 200, listenTranscripts);
        if (req.url === '/api/v1/streams/st_pepe') return json(res, 200, { state: 'live', finals: 3, metrics: { bytes: 2048 } });
        json(res, 200, { ok: true });
      });
    });
    listenWss = new WebSocketServer({ server: listenSrv, path: '/ws' });
    listenWss.on('connection', (ws) => (listenWs = ws));

    agentsSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url === '/api/v1/agents/sync' && req.method === 'PUT') {
          synced = JSON.parse(body);
          return json(res, 200, synced.personas);
        }
        json(res, 200, { ok: true });
      });
    });
    agentsWss = new WebSocketServer({ server: agentsSrv, path: '/ws' });
    agentsWss.on('connection', (ws) => (agentsWs = ws));

    workerSrv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.url?.startsWith('/api/v1/jobs')) {
          const parsed = JSON.parse(body);
          workerCalls.push({ url: req.url, body: parsed });
          if (workerFails) return json(res, 200, { job_id: parsed.id, status: 'failed', error: 'chat cerrado (prueba)' });
          return json(res, 200, { job_id: parsed.id, session_id: parsed.session_id, status: 'completed', attempts: 1, duration_ms: 1 });
        }
        json(res, 200, { ok: true });
      });
    });

    await new Promise<void>((r) => listenSrv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => agentsSrv.listen(0, '127.0.0.1', r));
    await new Promise<void>((r) => workerSrv.listen(0, '127.0.0.1', r));

    hub = createHub(
      loadConfig({
        dbFile: path.join(tmp, 'hub.db'),
        hubToken: null,
        donutUrlEnv: mock.url,
        donutTokenEnv: 't0k',
        webDist: path.join(tmp, 'no-web'),
        listenUrl: `http://127.0.0.1:${(listenSrv.address() as AddressInfo).port}`,
        agentsUrl: `http://127.0.0.1:${(agentsSrv.address() as AddressInfo).port}`,
        workerUrl: `http://127.0.0.1:${(workerSrv.address() as AddressInfo).port}`,
      }),
    );
    app = await buildServer(hub);
    hub.swarm.start();
    base = await app.listen({ host: '127.0.0.1', port: 0 });
    await waitFor(() => listenWs !== null && agentsWs !== null);
  });

  after(async () => {
    hub.swarm.stop();
    hub.launcher.shutdown();
    await app.close();
    hub.db.close();
    listenWss.close();
    agentsWss.close();
    await new Promise<void>((r) => listenSrv.close(() => r()));
    await new Promise<void>((r) => agentsSrv.close(() => r()));
    await new Promise<void>((r) => workerSrv.close(() => r()));
    await mock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('crear, escuchar, transcribir, registrar mensajes de la IA y detener', async () => {
    const lucia = (await api('POST', '/api/v1/profiles', { name: 'Lucía', persona_config: 'Bot - Lucía, curiosa.' })).body;
    const ramon = (await api('POST', '/api/v1/profiles', { name: 'Ramón', persona_config: 'Bot - Ramón, escéptico.' })).body;

    // crear (nombre deducido de la URL) y evitar duplicados por URL normalizada
    const created = await api('POST', '/api/v1/channels', { url: 'https://www.twitch.tv/pepe' });
    assert.equal(created.status, 201);
    const ch = created.body;
    assert.equal(ch.name, 'pepe');
    assert.equal(ch.platform, 'twitch');
    assert.equal(ch.listen_state, 'idle');
    assert.equal((await api('POST', '/api/v1/channels', { url: 'https://www.twitch.tv/pepe/' })).status, 409);
    assert.equal((await api('POST', '/api/v1/channels', { url: 'no-es-una-url' })).status, 400);

    // escuchar con dos perfiles
    const listening = await api('POST', `/api/v1/channels/${ch.id}/listen`, { profile_ids: [lucia.id, ramon.id] });
    assert.equal(listening.status, 200, JSON.stringify(listening.body));
    assert.equal(listening.body.listen_state, 'listening');
    assert.equal(listening.body.stream_id, 'st_pepe');
    assert.deepEqual([...listening.body.profile_ids].sort(), [lucia.id, ramon.id].sort());
    assert.equal(listenCalls.find((c) => c.method === 'POST' && c.url === '/api/v1/streams')?.body.url, 'https://www.twitch.tv/pepe');
    await waitFor(() => synced?.personas?.length === 2);
    assert.deepEqual(synced.personas[0].streams, ['st_pepe']);

    // transcripción en vivo por WebSocket de Listen
    const now = Date.now();
    const iso = (ms: number) => new Date(now + ms).toISOString();
    for (const [i, text] of ['hola chicos', 'hoy probamos el parche'].entries()) {
      listenWs!.send(
        JSON.stringify({
          v: 1,
          type: 'transcript.final',
          stream_id: 'st_pepe',
          seq: i + 1,
          data: { id: `tr_${i}`, text, lang: 'es', wall: { start: iso(i * 5000), end: iso(i * 5000 + 3000) }, confidence: 0.9 },
        }),
      );
    }
    // mensaje emitido y uno descartado por duplicado
    agentsWs!.send(
      JSON.stringify({
        type: 'agent.output',
        id: 'out_1',
        agent_id: lucia.id,
        stream_id: 'st_pepe',
        text: '¿El parche ya está en EU?',
        created_at: iso(6000),
        trigger: { text: 'hoy probamos el parche' },
        llm: { model: 'mistral-test', prompt_tokens: 100, completion_tokens: 20 },
      }),
    );
    agentsWs!.send(
      JSON.stringify({
        type: 'agent.decision',
        agent_id: ramon.id,
        stream_id: 'st_pepe',
        reason: 'duplicate',
        text: '¿Ya está en EU el parche?',
        similar_to: '¿El parche ya está en EU?',
        by: 'Lucía',
        at: iso(7000),
        trigger: 'hoy probamos el parche',
        llm: { model: 'mistral-test', prompt_tokens: 80, completion_tokens: 15 },
      }),
    );

    const broadcasts = await waitFor(async () => {
      const r = await api<any[]>('GET', `/api/v1/channels/${ch.id}/broadcasts`);
      const b = r.body[0];
      return b && b.transcript_count === 2 && b.message_count === 1 && b.discarded_count === 1 ? r.body : undefined;
    });
    assert.equal(broadcasts.length, 1);
    assert.equal(broadcasts[0].live, true);
    // gasto de la emisión: dos perfiles participaron (uno solo con un descarte) y 215 tokens en total
    assert.equal(broadcasts[0].profile_count, 2);
    assert.equal(broadcasts[0].total_tokens, 215);

    const tl = (await api('GET', `/api/v1/channels/${ch.id}/broadcasts/${broadcasts[0].id}`)).body;
    assert.deepEqual(
      tl.items.map((i: any) => [i.kind, i.text]),
      [
        ['transcript', 'hola chicos'],
        ['transcript', 'hoy probamos el parche'],
        ['message', '¿El parche ya está en EU?'],
        ['message', '¿Ya está en EU el parche?'],
      ],
    );
    assert.equal(tl.items[2].profile_name, 'Lucía');
    assert.equal(tl.items[3].status, 'discarded');
    assert.match(tl.items[3].detail, /Parecido a/);
    // desglose por perfil: Lucía gastó más, Ramón solo tiene el descarte
    assert.deepEqual(
      tl.usage.map((u: any) => [u.profile_name, u.messages, u.discarded, u.prompt_tokens + u.completion_tokens]),
      [
        ['Lucía', 1, 0, 120],
        ['Ramón', 0, 1, 95],
      ],
    );

    // logs del perfil: filtrables por canal, descartados solo bajo demanda
    const lLogs = (await api<any[]>('GET', `/api/v1/profiles/${lucia.id}/logs?channel_id=${ch.id}`)).body;
    assert.equal(lLogs.length, 1);
    assert.equal(lLogs[0].channel_name, 'pepe');
    assert.equal(lLogs[0].broadcast_id, broadcasts[0].id);
    assert.equal(lLogs[0].prompt_tokens, 100);
    assert.equal(lLogs[0].completion_tokens, 20);
    // gasto agregado del perfil: total del periodo y por transmisión, con los descartes incluidos en el gasto
    const lUsage = (await api<any>('GET', `/api/v1/profiles/${lucia.id}/usage?channel_id=${ch.id}`)).body;
    assert.deepEqual(
      { ...lUsage.total },
      { messages: 1, discarded: 0, prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    );
    assert.equal(lUsage.broadcasts.length, 1);
    assert.equal(lUsage.broadcasts[0].broadcast_id, broadcasts[0].id);
    assert.equal(lUsage.broadcasts[0].channel_name, 'pepe');
    assert.equal(lUsage.broadcasts[0].total_tokens, 120);
    const rUsage = (await api<any>('GET', `/api/v1/profiles/${ramon.id}/usage`)).body;
    assert.deepEqual(
      { ...rUsage.total },
      { messages: 0, discarded: 1, prompt_tokens: 80, completion_tokens: 15, total_tokens: 95 },
    );
    assert.equal((await api<any[]>('GET', `/api/v1/profiles/${ramon.id}/logs`)).body.length, 0);
    assert.equal((await api<any[]>('GET', `/api/v1/profiles/${ramon.id}/logs?include_discarded=1`)).body.length, 1);
    const profiles = (await api('GET', '/api/v1/profiles')).body.items as any[];
    assert.equal(profiles.find((p) => p.id === ramon.id).log_count, 0, 'log_count solo cuenta lo emitido');

    // estado en vivo de Listen en el detalle
    const detail = (await api('GET', `/api/v1/channels/${ch.id}`)).body;
    assert.equal(detail.listen.state, 'live');
    assert.equal(detail.last_broadcast.id, broadcasts[0].id);

    // detener: libera el stream, cierra la transmisión y quita las personas de Agents
    const stopped = await api('POST', `/api/v1/channels/${ch.id}/stop`);
    assert.equal(stopped.body.listen_state, 'idle');
    assert.ok(listenCalls.some((c) => c.method === 'DELETE' && c.url === '/api/v1/streams/st_pepe'));
    await waitFor(() => synced?.personas?.length === 0);
    assert.equal((await api<any[]>('GET', `/api/v1/channels/${ch.id}/broadcasts`)).body[0].live, false);

    // no se puede borrar mientras escucha; detenido sí (los logs se conservan sin canal)
    assert.equal((await api('DELETE', `/api/v1/channels/${ch.id}`)).status, 204);
    assert.equal((await api<any[]>('GET', `/api/v1/profiles/${lucia.id}/logs`)).body.length, 1);
  });

  test('backfill: al escuchar recupera de Listen las frases que faltan', async () => {
    const ch = (await api('POST', '/api/v1/channels', { url: 'https://www.twitch.tv/pepe', name: 'Pepe' })).body;
    const t = Date.now() - 60_000;
    listenTranscripts.push(
      { id: 'bf_1', seq: 10, text: 'frase perdida uno', lang: 'es', wall_start: new Date(t).toISOString(), wall_end: new Date(t + 2000).toISOString(), confidence: 0.8 },
      { id: 'bf_2', seq: 11, text: 'frase perdida dos', lang: 'es', wall_start: new Date(t + 3000).toISOString(), wall_end: new Date(t + 5000).toISOString(), confidence: 0.8 },
    );
    await api('POST', `/api/v1/channels/${ch.id}/listen`, {});
    const list = await waitFor(async () => {
      const r = await api<any[]>('GET', `/api/v1/channels/${ch.id}/broadcasts`);
      return r.body[0]?.transcript_count === 2 ? r.body : undefined;
    });
    assert.equal(list.length, 1);
    assert.equal((await api('DELETE', `/api/v1/channels/${ch.id}`)).status, 409);
    await api('POST', `/api/v1/channels/${ch.id}/stop`);
  });

  test('escuchar, abrir navegadores y enviar las salidas de Agents al chat; detener los cierra', async () => {
    const p = (await api('POST', '/api/v1/profiles', { name: 'Navegante', persona_config: 'Bot - Navegante' })).body;
    await waitFor(async () => (await api('GET', `/api/v1/profiles/${p.id}`)).body.donut_id);
    const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/canal', profile_ids: [p.id] })).body;

    const res = await api('POST', `/api/v1/channels/${ch.id}/listen`, { open_browsers: true });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.browsers_error, null);
    const batchId = res.body.browsers.batch_id;
    const batch = (await api('GET', `/api/v1/batches/${batchId}`)).body;
    assert.equal(batch.target_url, 'https://kick.com/canal');
    assert.match(batch.name, /^canal · \d{2}\/\d{2}\/\d{4} · [0-9A-F]{4,}$/, 'el lote lleva el nombre del canal');
    assert.equal(batch.swarm, null, 'la escucha la lleva el canal, no el lote');
    await waitFor(async () => (await api('GET', `/api/v1/channels/${ch.id}`)).body.browsers?.open === 1, 15_000);

    agentsWs!.send(
      JSON.stringify({
        type: 'agent.output',
        id: 'out_chat_kick',
        agent_id: p.id,
        stream_id: 'st_canal',
        text: 'este mensaje va al chat',
        delay_ms: 0,
        llm: { model: 'mistral-test' },
      }),
    );
    const call = await waitFor(() => workerCalls.find((c) => c.body.id === 'chat:out_chat_kick'));
    const session = (await api<any[]>('GET', '/api/v1/sessions?status=active')).body.find((s) => s.profile_id === p.id);
    assert.equal(call.body.session_id, session.session_id);
    assert.equal(call.body.text, 'este mensaje va al chat');
    assert.equal(call.body.target_selector, 'div.editor-input[contenteditable="true"], [data-testid="chat-input"], #message-input');
    assert.equal(call.body.url_match, 'kick.com/canal');
    assert.equal(call.body.press_enter, true);
    await waitFor(async () => {
      const logs = (await api<any[]>('GET', `/api/v1/profiles/${p.id}/logs`)).body;
      return logs.find((l) => l.id === 'out_chat_kick')?.reason === 'chat_sent';
    });

    workerFails = true;
    agentsWs!.send(
      JSON.stringify({ type: 'agent.output', id: 'out_chat_failed', agent_id: p.id, stream_id: 'st_canal', text: 'fallo visible', delay_ms: 0 }),
    );
    await waitFor(async () => {
      const logs = (await api<any[]>('GET', `/api/v1/profiles/${p.id}/logs`)).body;
      const log = logs.find((l) => l.id === 'out_chat_failed');
      return log?.reason === 'chat_failed' && /chat cerrado/.test(log.detail);
    });
    workerFails = false;

    // Un retraso pendiente se cancela al detener: nunca debe escribirse después en el chat.
    agentsWs!.send(
      JSON.stringify({ type: 'agent.output', id: 'out_chat_cancelled', agent_id: p.id, stream_id: 'st_canal', text: 'no enviar tras detener', delay_ms: 60_000 }),
    );
    await waitFor(async () => {
      const logs = (await api<any[]>('GET', `/api/v1/profiles/${p.id}/logs`)).body;
      return logs.find((l) => l.id === 'out_chat_cancelled')?.reason === 'chat_pending';
    });

    const stopped = (await api('POST', `/api/v1/channels/${ch.id}/stop`, {})).body;
    assert.equal(stopped.listen_state, 'idle');
    assert.equal(stopped.browsers, null);
    const logsAfterStop = (await api<any[]>('GET', `/api/v1/profiles/${p.id}/logs`)).body;
    assert.equal(logsAfterStop.find((l) => l.id === 'out_chat_cancelled')?.reason, 'chat_failed');
    assert.equal(workerCalls.some((c) => c.body.id === 'chat:out_chat_cancelled'), false);
    await waitFor(async () => (await api<any[]>('GET', '/api/v1/sessions?status=active')).body.every((s) => s.profile_id !== p.id));

    // sin perfiles asignados: la escucha arranca igual, con aviso sobre los navegadores
    const ch2 = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/otro' })).body;
    const res2 = await api('POST', `/api/v1/channels/${ch2.id}/listen`, { open_browsers: true });
    assert.equal(res2.body.listen_state, 'listening');
    assert.match(res2.body.browsers_error, /Asigna perfiles/);
    await api('POST', `/api/v1/channels/${ch2.id}/stop`, {});
  });

  test('un navegador ya abierto en el canal envía aunque no sea el lote asociado al canal', async () => {
    const p = (await api('POST', '/api/v1/profiles', { name: 'Tomi prueba', persona_config: 'Bot - Tomi' })).body;
    await waitFor(async () => (await api('GET', `/api/v1/profiles/${p.id}`)).body.donut_id);
    const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/0800taco', profile_ids: [p.id] })).body;

    const launched = await api('POST', `/api/v1/profiles/${p.id}/launch`, { url: ch.url });
    assert.equal(launched.status, 201);
    await hub.guard.tick();
    const listening = (await api('GET', `/api/v1/channels/${ch.id}`)).body;
    assert.equal(listening.listen_state, 'listening');
    assert.equal(listening.browser_batch_id, null, 'reproduce una apertura manual recogida por ListenGuard');

    agentsWs!.send(
      JSON.stringify({
        type: 'agent.output',
        id: 'out_chat_manual',
        agent_id: p.id,
        stream_id: listening.stream_id,
        text: 'mensaje desde el navegador ya abierto',
        delay_ms: 0,
      }),
    );
    const call = await waitFor(() => workerCalls.find((c) => c.body.id === 'chat:out_chat_manual'));
    assert.equal(call.body.session_id, launched.body.session_id);
    assert.equal(call.body.url_match, 'kick.com/0800taco');
    await waitFor(async () => {
      const logs = (await api<any[]>('GET', `/api/v1/profiles/${p.id}/logs`)).body;
      return logs.find((l) => l.id === 'out_chat_manual')?.reason === 'chat_sent';
    });

    await api('POST', `/api/v1/channels/${ch.id}/stop`, {});
    await api('POST', `/api/v1/profiles/${p.id}/stop`, {});
  });

  test('los lotes se nombran «canal · fecha · código» y el canal aporta la URL', async () => {
    const p = (await api('POST', '/api/v1/profiles', { name: 'Lotero', persona_config: 'Bot - Lotero' })).body;
    await waitFor(async () => (await api('GET', `/api/v1/profiles/${p.id}`)).body.donut_id);
    const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/mi-canal', name: 'Mi Canal' })).body;
    const create = (extra: object) => api('POST', '/api/v1/batches', { filter: { ids: [p.id] }, start: false, ...extra });
    const NAME = /^(.+) · (\d{2}\/\d{2}\/\d{4}) · ([0-9A-F]{4,})$/;
    const today = new Date();
    const dd = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;

    // por id de canal: nombre del canal + fecha de hoy + código, y la URL del canal
    const a = (await create({ channel_id: ch.id })).body;
    const m = NAME.exec(a.name);
    assert.ok(m, a.name);
    assert.equal(m![1], 'Mi Canal');
    assert.equal(m![2], dd);
    assert.equal(a.target_url, 'https://kick.com/mi-canal');

    // otro lote del mismo canal: distinto código
    const b = (await create({ channel_id: ch.id })).body;
    assert.notEqual(b.name, a.name);
    assert.equal(NAME.exec(b.name)![1], 'Mi Canal');

    // solo con la URL de un canal guardado (incluso con otra forma de escribirla) también lo reconoce
    const c = (await create({ target_url: 'https://KICK.com/mi-canal/' })).body;
    assert.equal(NAME.exec(c.name)![1], 'Mi Canal');

    // URL que no es de ningún canal: se guarda como canal nuevo (y lleva su nombre); sin URL no hay canal: «Lote · …»
    const d = (await create({ target_url: 'https://example.com/otra' })).body;
    assert.equal(NAME.exec(d.name)![1], 'example.com');
    assert.equal(d.listen_channel.name, 'example.com');
    assert.equal(NAME.exec((await create({})).body.name)![1], 'Lote');

    // un nombre explícito (API) se respeta; un canal que no existe da 404
    assert.equal((await create({ channel_id: ch.id, name: 'A mano' })).body.name, 'A mano');
    assert.equal((await create({ channel_id: 'no-existe' })).status, 404);

    // limpieza: estos lotes dejaron canales escuchando
    for (const c of (await api<any[]>('GET', '/api/v1/channels')).body) await api('POST', `/api/v1/channels/${c.id}/stop`, {});
  });

  test('todo lote con URL escucha: abre los navegadores y el canal escucha con esos perfiles', async () => {
    const p = (await api('POST', '/api/v1/profiles', { name: 'Escucha', persona_config: 'Bot - Escucha, comenta poco.' })).body;
    await waitFor(async () => (await api('GET', `/api/v1/profiles/${p.id}`)).body.donut_id);
    const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/coscu', name: 'Coscu' })).body;
    assert.equal(ch.profile_ids.length, 0, 'antes: nadie asignado y sin escuchar');

    // la escucha ya no es opcional: no existe la opción de desactivarla
    const optOut = await api('POST', '/api/v1/batches', { filter: { ids: [p.id] }, channel_id: ch.id, listen: false, start: false });
    assert.equal(optOut.status, 400);

    const res = await api('POST', '/api/v1/batches', { filter: { ids: [p.id] }, channel_id: ch.id, start: false });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.listen_error, null);
    assert.deepEqual(res.body.listen_channel, { id: ch.id, name: 'Coscu' });
    const after = (await api('GET', `/api/v1/channels/${ch.id}`)).body;
    assert.equal(after.listen_state, 'listening');
    assert.deepEqual(after.profile_ids, [p.id]);
    assert.equal(listenCalls.filter((c) => c.method === 'POST' && c.url === '/api/v1/streams').at(-1)?.body.url, 'https://kick.com/coscu');
    await waitFor(() => synced?.personas?.some((x: any) => x.id === p.id && x.streams.includes('st_coscu')));

    await api('POST', `/api/v1/channels/${ch.id}/stop`, {});
  });

  describe('vigilante de escucha (ListenGuard)', () => {
    const streamPosts = () => listenCalls.filter((c) => c.method === 'POST' && c.url === '/api/v1/streams');
    const openProfile = async (name: string, startUrls: string[] = []) => {
      const p = (await api('POST', '/api/v1/profiles', { name, persona_config: `Bot - ${name}`, engine: { start_urls: startUrls } })).body;
      await waitFor(async () => (await api('GET', `/api/v1/profiles/${p.id}`)).body.donut_id);
      return p;
    };
    const cleanup = async (...profiles: any[]) => {
      for (const p of profiles) await api('POST', `/api/v1/profiles/${p.id}/stop`);
      for (const c of (await api<any[]>('GET', '/api/v1/channels')).body) await api('POST', `/api/v1/channels/${c.id}/stop`, {});
      lostStreams.clear();
      listenDown = false;
    };

    test('sin navegadores abiertos no hace nada', async () => {
      await cleanup();
      assert.deepEqual(await hub.guard.tick(), []);
    });

    test('navegador abierto sin URL pero con un canal guardado como URL de inicio: lanza la escucha', async () => {
      const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/vigilado', name: 'Vigilado' })).body;
      const p = await openProfile('Vigilante1', ['https://kick.com/vigilado']);
      assert.equal(ch.listen_state, 'idle');
      assert.equal((await api('POST', `/api/v1/profiles/${p.id}/launch`, {})).status, 201);

      const actions = await hub.guard.tick();
      assert.equal(actions.length, 1);
      assert.equal(actions[0].ok, true);
      assert.match(actions[0].reasons.join(' '), /no estaba escuchando/);

      const c = (await api('GET', `/api/v1/channels/${ch.id}`)).body;
      assert.equal(c.listen_state, 'listening');
      assert.deepEqual(c.profile_ids, [p.id]);
      assert.match(c.guard_note, /^Reparado automáticamente: el canal no estaba escuchando/);
      assert.ok(c.guard_at);
      await waitFor(() => synced?.personas?.some((x: any) => x.id === p.id));

      // ya está todo bien: la siguiente pasada no toca nada ni crea otra escucha
      const posts = streamPosts().length;
      assert.deepEqual(await hub.guard.tick(), []);
      assert.equal(streamPosts().length, posts);
      await cleanup(p);
    });

    test('abrir con una URL explícita que no es de ningún canal: se guarda como canal y se escucha', async () => {
      const p = await openProfile('Vigilante2');
      assert.equal((await api('POST', `/api/v1/profiles/${p.id}/launch`, { url: 'https://www.twitch.tv/nuevo' })).status, 201);
      const actions = await hub.guard.tick();
      assert.equal(actions.length, 1);
      const nuevo = (await api<any[]>('GET', '/api/v1/channels')).body.find((c) => c.url === 'https://www.twitch.tv/nuevo');
      assert.ok(nuevo, 'el canal se creó');
      assert.equal(nuevo.listen_state, 'listening');
      assert.deepEqual(nuevo.profile_ids, [p.id]);
      await cleanup(p);
    });

    test('si Listen pierde el stream o el canal se detiene con el navegador abierto, lo restablece', async () => {
      const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/perdido', name: 'Perdido' })).body;
      const p = await openProfile('Vigilante3');
      await api('POST', `/api/v1/profiles/${p.id}/launch`, { url: 'https://kick.com/perdido' });
      await hub.guard.tick();
      const id = (await api('GET', `/api/v1/channels/${ch.id}`)).body.stream_id;
      assert.equal(id, 'st_perdido');

      // Listen "olvida" el stream (p. ej. se reinició): 404 al consultarlo
      lostStreams.add('st_perdido');
      const before = streamPosts().length;
      const actions = await hub.guard.tick();
      assert.equal(actions.length, 1);
      assert.match(actions[0].reasons.join(' '), /Listen no tenía el stream activo/);
      assert.equal(streamPosts().length, before + 1, 'una sola escucha nueva');
      lostStreams.clear();

      // alguien detiene el canal pero el navegador sigue abierto
      await api('POST', `/api/v1/channels/${ch.id}/stop`, {});
      assert.equal((await api('GET', `/api/v1/channels/${ch.id}`)).body.listen_state, 'idle');
      assert.equal((await hub.guard.tick()).length, 1);
      assert.equal((await api('GET', `/api/v1/channels/${ch.id}`)).body.listen_state, 'listening');

      // un segundo perfil abre el mismo canal: se une a la misma escucha (sin crear otra)
      const p2 = await openProfile('Vigilante4');
      await api('POST', `/api/v1/profiles/${p2.id}/launch`, { url: 'https://kick.com/perdido' });
      const posts = streamPosts().length;
      const joined = await hub.guard.tick();
      assert.equal(joined.length, 1);
      assert.match(joined[0].reasons.join(' '), /no participaba/);
      assert.deepEqual((await api('GET', `/api/v1/channels/${ch.id}`)).body.profile_ids.sort(), [p.id, p2.id].sort());
      assert.equal(streamPosts().length, posts + 1);
      await cleanup(p, p2);
    });

    test('si no puede reparar lo anota y espera antes de reintentar', async () => {
      const ch = (await api('POST', '/api/v1/channels', { url: 'https://kick.com/caido', name: 'Caido' })).body;
      const p = await openProfile('Vigilante5');
      await api('POST', `/api/v1/profiles/${p.id}/launch`, { url: 'https://kick.com/caido' });
      listenDown = true;
      const t0 = Date.now();
      const first = await hub.guard.tick(t0);
      assert.equal(first.length, 1);
      assert.equal(first[0].ok, false);
      const c = (await api('GET', `/api/v1/channels/${ch.id}`)).body;
      assert.match(c.guard_note, /No se pudo reparar la escucha/);
      assert.match(c.guard_note, /Se reintentará/);

      const posts = streamPosts().length;
      assert.deepEqual(await hub.guard.tick(t0 + 30_000), [], 'dentro de la espera no reintenta');
      assert.equal(streamPosts().length, posts);

      listenDown = false; // Listen vuelve: pasada la espera lo arregla solo
      const again = await hub.guard.tick(t0 + 3 * 60_000);
      assert.equal(again.length, 1);
      assert.equal(again[0].ok, true);
      assert.equal((await api('GET', `/api/v1/channels/${ch.id}`)).body.listen_state, 'listening');
      await cleanup(p);
    });
  });

  test('contexto y frecuencia del canal llegan a Agents y se actualizan en caliente', async () => {
    const p1 = (await api('POST', '/api/v1/profiles', { name: 'Ana', persona_config: 'Bot - Ana, comenta con calma.' })).body;
    const p2 = (await api('POST', '/api/v1/profiles', { name: 'Beto', persona_config: 'Bot - Beto, bromea.' })).body;

    // validaciones
    assert.equal((await api('POST', '/api/v1/channels', { url: 'https://twitch.tv/uno', context: 'x'.repeat(4001) })).status, 400);
    assert.equal((await api('POST', '/api/v1/channels', { url: 'https://twitch.tv/uno', frequency: 'siempre' })).status, 400);

    const uno = (await api('POST', '/api/v1/channels', { url: 'https://twitch.tv/uno', context: '  Lo lleva Pepe, habla de fútbol.  ' })).body;
    assert.equal(uno.context, 'Lo lleva Pepe, habla de fútbol.', 'se recorta');
    assert.equal(uno.frequency, 'normal', 'por defecto, normal');
    const dos = (await api('POST', '/api/v1/channels', { url: 'https://twitch.tv/dos', frequency: 'alta' })).body;
    assert.equal(dos.context, '');

    await api('POST', `/api/v1/channels/${uno.id}/listen`, { profile_ids: [p1.id, p2.id] });
    await waitFor(() => synced?.channels?.st_uno);
    assert.deepEqual(synced.channels.st_uno, { name: 'uno', context: 'Lo lleva Pepe, habla de fútbol.' });
    const normal = synced.personas.find((p: any) => p.id === p1.id);
    assert.deepEqual([normal.participation_rate, normal.cooldown_min_s, normal.cooldown_max_s], [8, 360, 900]);

    // Ana escucha además un canal "alta": manda el más tranquilo (normal); Beto, solo en uno, igual
    await api('POST', `/api/v1/channels/${dos.id}/listen`, { profile_ids: [p1.id] });
    await waitFor(() => synced?.channels?.st_dos);
    assert.deepEqual(synced.personas.find((p: any) => p.id === p1.id).streams.sort(), ['st_dos', 'st_uno']);
    assert.equal(synced.personas.find((p: any) => p.id === p1.id).cooldown_min_s, 360, 'varios canales: gana el más tranquilo');

    // editar contexto y frecuencia mientras escucha → se reenvía a Agents sin reiniciar nada
    synced = null;
    const patched = await api('PATCH', `/api/v1/channels/${uno.id}`, { context: 'Ahora lo lleva Lola.', frequency: 'baja' });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.frequency, 'baja');
    await waitFor(() => synced?.channels?.st_uno?.context === 'Ahora lo lleva Lola.');
    assert.equal(synced.personas.find((p: any) => p.id === p2.id).cooldown_min_s, 900, 'Beto pasa a frecuencia baja');
    assert.equal(synced.personas.find((p: any) => p.id === p1.id).cooldown_min_s, 900, 'y Ana sigue la más tranquila de sus canales');

    // vaciar el contexto también se propaga
    await api('PATCH', `/api/v1/channels/${uno.id}`, { context: '' });
    await waitFor(() => synced?.channels?.st_uno?.context === '');

    for (const c of [uno, dos]) await api('POST', `/api/v1/channels/${c.id}/stop`, {});
    await waitFor(() => synced?.personas?.length === 0);
    assert.deepEqual(synced.channels, {});
  });

  test('lotes con escucha quedan registrados como canal', async () => {
    await api('POST', '/api/v1/profiles', { name: 'Oyente', tags: ['radio'], persona_config: 'Bot - Oyente' });
    const batch = await api('POST', '/api/v1/batches', {
      filter: 'radio',
      target_url: 'https://radio.example.com/live.mp3',
      swarm: { enabled: true, mode: 'logs_only' },
    });
    assert.equal(batch.status, 201, JSON.stringify(batch.body));
    const chans = (await api<any[]>('GET', '/api/v1/channels')).body;
    const radio = chans.find((c) => c.url === 'https://radio.example.com/live.mp3');
    assert.ok(radio);
    assert.equal(radio.platform, 'stream');

    // "Detener escucha" en el canal también para la escucha del lote antiguo: si no, el stream seguiría transcribiéndose
    const before = (await api('GET', `/api/v1/batches/${batch.body.id}`)).body;
    assert.equal(before.swarm.status, 'active');
    const deletesBefore = listenCalls.filter((c) => c.method === 'DELETE').length;
    await api('POST', `/api/v1/channels/${radio.id}/stop`, {});
    const after = (await api('GET', `/api/v1/batches/${batch.body.id}`)).body;
    assert.equal(after.swarm.status, 'stopped');
    assert.ok(listenCalls.filter((c) => c.method === 'DELETE').length > deletesBefore, 'Listen recibe la orden de parar el stream');
    await api('POST', `/api/v1/batches/${batch.body.id}/stop-all`, {});
  });
});
