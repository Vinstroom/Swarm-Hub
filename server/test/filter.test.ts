import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SQLInputValue } from 'node:sqlite';
import { openDb } from '../src/db/db.ts';
import { compileFilter, parseFilter, type Filter } from '../src/filter/filter.ts';

test('parser: AND implícito, OR, NOT, paréntesis, namespaces, texto y estado', () => {
  assert.deepEqual(parseFilter('qa geo:es'), { and: [{ tag: 'qa' }, { tag: 'geo:es' }] });
  assert.deepEqual(parseFilter('qa AND (android OR ios) -banned'), {
    and: [{ tag: 'qa' }, { or: [{ tag: 'android' }, { tag: 'ios' }] }, { not: { tag: 'banned' } }],
  });
  assert.deepEqual(parseFilter('a or b and c'), { or: [{ tag: 'a' }, { and: [{ tag: 'b' }, { tag: 'c' }] }] });
  assert.deepEqual(parseFilter('NOT geo:*'), { not: { tagNs: 'geo' } });
  assert.deepEqual(parseFilter('"checkout flow" is:running'), {
    and: [{ text: 'checkout flow' }, { state: 'running' }],
  });
  assert.deepEqual(parseFilter('   '), { and: [] });
});

test('parser: errores legibles', () => {
  assert.throws(() => parseFilter('(qa'), /falta "\)"/);
  assert.throws(() => parseFilter('"abierta'), /comilla sin cerrar/);
  assert.throws(() => parseFilter('qa AND'), /se esperaba un término/);
  assert.throws(() => parseFilter('is:flying'), /estado desconocido/);
});

test('compilador: resultados correctos sobre SQLite', () => {
  const db = openDb(':memory:');
  db.exec(`
    INSERT INTO profiles(id, name, persona_config, sync_state) VALUES
      ('p1','alpha','compradora frecuente, checkout flow','synced'),
      ('p2','beta','solo navega','synced'),
      ('p3','gamma','checkout flow móvil','error');
    INSERT INTO tags(name) VALUES ('qa'),('android'),('ios'),('banned'),('geo:es'),('geo:mx');
    INSERT INTO profile_tags(profile_id, tag_id) SELECT 'p1', id FROM tags WHERE name IN ('qa','android','geo:es');
    INSERT INTO profile_tags(profile_id, tag_id) SELECT 'p2', id FROM tags WHERE name IN ('qa','ios','geo:mx');
    INSERT INTO profile_tags(profile_id, tag_id) SELECT 'p3', id FROM tags WHERE name IN ('qa','android','banned');
    INSERT INTO browser_sessions(id, profile_id, donut_id, cdp_port, ws_path) VALUES ('s1','p2','d2',9222,'/x');
  `);
  const run = (f: Filter | string) => {
    const params: SQLInputValue[] = [];
    const ast = typeof f === 'string' ? parseFilter(f) : f;
    const sql = `SELECT id FROM profiles p WHERE ${compileFilter(ast, params)} ORDER BY id`;
    return (db.prepare(sql).all(...params) as { id: string }[]).map((r) => r.id);
  };
  assert.deepEqual(run('qa'), ['p1', 'p2', 'p3']);
  assert.deepEqual(run('QA android'), ['p1', 'p3']);
  assert.deepEqual(run('qa (android OR ios) -banned'), ['p1', 'p2']);
  assert.deepEqual(run('geo:*'), ['p1', 'p2']);
  assert.deepEqual(run('NOT geo:*'), ['p3']);
  assert.deepEqual(run('"checkout"'), ['p1', 'p3']);
  assert.deepEqual(run('"movil"'), ['p3'], 'búsqueda sin acentos');
  assert.deepEqual(run('is:running'), ['p2']);
  assert.deepEqual(run('is:stopped qa'), ['p1', 'p3']);
  assert.deepEqual(run('is:error'), ['p3']);
  assert.deepEqual(run({ ids: ['p3', 'p1'] }), ['p1', 'p3']);
  assert.deepEqual(run(''), ['p1', 'p2', 'p3']);
  db.close();
});
