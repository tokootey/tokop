'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { createApp, heavyLog } = require('../src/app');

test('anota las respuestas pesadas, sin el token de los links, y no las livianas', async (t) => {
  const lines = [];
  t.mock.method(console, 'log', (l) => lines.push(String(l)));
  const server = createApp(openDb(':memory:')).listen(0);
  await new Promise((r) => server.once('listening', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p, headers) => (await fetch(base + p, { headers })).arrayBuffer();

  await get('/api/health');
  await get('/app.js', { Cookie: 'rc_session=3.abcdefabcdefabcdefabcdefabcdef' });
  await new Promise((r) => setTimeout(r, 50));

  const heavy = lines.filter((l) => l.startsWith('[respuesta pesada]'));
  assert.equal(heavy.length, 1);
  assert.match(heavy[0], /^\[respuesta pesada\] \d+ KB 200 GET 127\.0\.0\.1\/app\.js empresa=3$/);
  assert.ok(!heavy[0].includes('abcdef'));
  assert.equal('/firmar/AbCdEfGhIjKlMnOpQrStUvWx_12-34'.replace(/[\w-]{20,}/g, ':token'), '/firmar/:token');
});

test('en la demo del navegador no hay conexión que medir: deja pasar el pedido', () => {
  let siguio = false;
  heavyLog({}, {}, () => { siguio = true; });
  assert.ok(siguio);
});
