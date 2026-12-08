/**
 * Aislamiento: los tests nunca deben hablar con tu Listen, Agents o Worker reales.
 * (Un test de lotes sincronizó personas con `replace: true` contra el Agents real y le quitó las suyas.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.ts';

test('bajo node --test el Hub no apunta a ningún servicio real por defecto', () => {
  const cfg = loadConfig();
  assert.equal(cfg.listenUrl, null);
  assert.equal(cfg.agentsUrl, null);
  assert.equal(cfg.workerUrl, null);
});

test('un test sí puede apuntar a un servicio concreto (servidor falso) pasándolo de forma explícita', () => {
  const cfg = loadConfig({ listenUrl: 'http://127.0.0.1:9', agentsUrl: 'http://127.0.0.1:9', workerUrl: 'http://127.0.0.1:9' });
  assert.equal(cfg.listenUrl, 'http://127.0.0.1:9');
  assert.equal(cfg.agentsUrl, 'http://127.0.0.1:9');
  assert.equal(cfg.workerUrl, 'http://127.0.0.1:9');
});
