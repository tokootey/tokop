'use strict';

/* Decisiones de Mateo (30/12): los avisos a otros sistemas no salen hacia adentro del servidor; la plantilla de cobro respeta el español neutro. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { emit, internal } = require('../src/webhooks');

test('avisos a otros sistemas: una dirección interna no recibe nada y queda anotado; una de afuera sale', async () => {
  for (const u of ['http://127.0.0.1:3000/x', 'http://localhost/x', 'http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/']) {
    assert.equal(await internal(u), true, u);
  }
  assert.equal(await internal('https://8.8.8.8/x'), false);

  const db = openDb(':memory:');
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (u, o) => (calls.push([u, o.redirect]), { status: 200, text: async () => 'ok' });
  try {
    setSetting(db, 'webhook_url', 'http://127.0.0.1:9/secreto');
    assert.equal(await emit(db, 'prueba', {}), 0);
    assert.equal(calls.length, 0, 'no se llama a la dirección interna');
    assert.match(db.prepare('SELECT response FROM webhook_log ORDER BY id DESC').get().response, /hacia adentro/);

    setSetting(db, 'webhook_url', 'https://8.8.8.8/avisos');
    assert.equal(await emit(db, 'prueba', {}), 200);
    assert.deepEqual(calls, [['https://8.8.8.8/avisos', 'manual']], 'y no sigue redirecciones');
  } finally {
    global.fetch = realFetch;
  }
});

test('plantilla de cobro: con español neutro, el estado de cuenta también sale en neutro', async () => {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ wa_phone_id: '123456', wa_token: 't', wa_template: 'aviso', wa_template_cobro: 'estado_cuenta' })) setSetting(db, k, v);
  const realFetch = global.fetch;
  const sent = [];
  global.fetch = async (_u, o) => (sent.push(JSON.parse(o.body).template.components[0].parameters.map((p) => p.text)), { ok: true, json: async () => ({}) });
  try {
    const { send } = require('../src/whatsapp');
    await send(db, '+50760000000', 'x', ['Ana', 'Tenés un saldo de 100. Pagá acá']);
    setSetting(db, 'neutral_spanish', '1');
    await send(db, '+50760000000', 'x', ['Ana', 'Tenés un saldo de 100. Pagá acá']);
    assert.deepEqual(sent, [['Ana', 'Tenés un saldo de 100. Pagá acá'], ['Ana', 'Tienes un saldo de 100. Paga acá']]);
  } finally {
    global.fetch = realFetch;
  }
});
