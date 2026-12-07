/**
 * UI estática: un build nuevo se sirve sin reiniciar el Hub y las rutas de la SPA caen en index.html.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildServer, createHub, type Hub } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';

let tmp: string;
let dist: string;
let hub: Hub;
let app: FastifyInstance;
let base: string;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'swarm-hub-static-'));
  dist = path.join(tmp, 'dist');
  hub = createHub(
    loadConfig({
      dbFile: path.join(tmp, 'hub.db'),
      hubToken: null,
      donutUrlEnv: 'http://127.0.0.1:9',
      donutTokenEnv: 'x',
      webDist: dist,
      listenUrl: null,
      agentsUrl: null,
    }),
  );
  app = await buildServer(hub);
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});

after(async () => {
  await app.close();
  hub.db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('sin compilar: aviso claro; tras compilar (sin reiniciar): assets nuevos e index.html para la SPA', async () => {
  const before = await fetch(`${base}/canales`);
  assert.equal(before.status, 503);
  assert.match(await before.text(), /pnpm build/);

  // "pnpm build" con el Hub ya arrancado
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><title>v1</title>');
  fs.writeFileSync(path.join(dist, 'assets', 'index-aaa.js'), 'console.log(1)');

  const page = await fetch(`${base}/canales/123/transmisiones/456`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /v1/);
  assert.equal(page.headers.get('cache-control'), 'no-cache');

  // segundo build: nombre de asset distinto
  fs.writeFileSync(path.join(dist, 'assets', 'index-bbb.js'), 'console.log(2)');
  const asset = await fetch(`${base}/assets/index-bbb.js`);
  assert.equal(asset.status, 200);
  assert.equal(await asset.text(), 'console.log(2)');
  assert.match(asset.headers.get('cache-control') ?? '', /immutable/);

  const api = await fetch(`${base}/api/v1/no-existe`);
  assert.equal(api.status, 404);
  assert.equal(((await api.json()) as { error: string }).error, 'not_found');
});
