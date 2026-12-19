'use strict';

/* WhatsApp de Meta: lo que no se entrega queda en el historial de la reserva, y "Revisar conexión" dice por qué el número no puede mandar. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting, getSetting, getSettings } = require('../src/db');
const { createApp } = require('../src/app');
const R = require('../src/reservations');
const whatsapp = require('../src/whatsapp');

function setup() {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ wa_phone_id: '12345', wa_token: 'tok', wa_template: 'aviso' })) setSetting(db, k, v);
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate) VALUES ('A', 'Auto', 100)").run().lastInsertRowid);
  db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 1000)").run(cat);
  const customer = Number(db.prepare("INSERT INTO customers (full_name, doc_number, phone) VALUES ('Juan Chofer', '1', '5491155550000')").run().lastInsertRowid);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, pickup_at: '2099-01-01T10:00', return_at: '2099-01-03T10:00', status: 'confirmada' });
  return { db, id: r.id };
}
const notice = (id, over = {}) => ({
  entry: [{ changes: [{ value: { statuses: [{ id: 'w1', status: 'failed', biz_opaque_callback_data: String(id), errors: [{ code: 131042, title: 'Business eligibility payment issue', error_data: { details: 'Falta el pago' } }], ...over }] } }] }],
});
const failures = (db, id) => R.getReservation(db, id).log.filter((l) => l.action === 'whatsapp_no_entregado').map((l) => l.detail);
const net = (answer) => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body && JSON.parse(opts.body) });
    const [ok, data] = answer(url);
    return { ok, status: ok ? 200 : 400, json: async () => data };
  };
  return { calls, restore: () => (global.fetch = original) };
};

test('aviso de Meta: pide la clave, anota el motivo en la reserva e ignora lo demás', async () => {
  const { db, id } = setup();
  const server = createApp(db).listen(0);
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/public/whatsapp`;
    const key = getSetting(db, 'wa_hook_key');
    assert.ok(key.length >= 32);
    const post = (clave, body) => fetch(`${url}?clave=${clave}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const ok = await fetch(`${url}?hub.mode=subscribe&hub.challenge=987&hub.verify_token=${key}`);
    assert.equal(await ok.text(), '987');
    assert.equal((await fetch(`${url}?hub.challenge=987&hub.verify_token=otra`)).status, 403);

    assert.equal((await post('otra', notice(id))).status, 403);
    assert.equal((await post('', notice(id))).status, 403);
    assert.deepEqual(failures(db, id), []);

    assert.equal((await post(key, notice(id))).status, 200);
    assert.deepEqual(failures(db, id), ['Falta el pago (131042)']);

    for (const b of [notice(id, { status: 'delivered' }), notice(999999), notice('x'), {}, { entry: [null, { changes: [{}] }] }]) assert.equal((await post(key, b)).status, 200);
    assert.equal(failures(db, id).length, 1);
  } finally {
    server.close();
  }
});

test('el mensaje lleva la reserva, para que el aviso vuelva a ella', async () => {
  const { db, id } = setup();
  const n = net(() => [true, { messages: [{ id: 'w1' }] }]);
  try {
    await whatsapp.send(db, '5491155550000', 'Hola', null, id);
    await whatsapp.send(db, '5491155550000', 'Hola');
  } finally {
    n.restore();
  }
  assert.equal(n.calls[0].body.biz_opaque_callback_data, String(id));
  assert.equal('biz_opaque_callback_data' in n.calls[1].body, false);
});

test('revisar conexión: dice los problemas de Meta y activa los avisos de la cuenta', async () => {
  const { db } = setup();
  const entities = [{ entity_type: 'WABA', id: '77', can_send_message: 'BLOCKED', errors: [{ error_code: 141006, error_description: 'Falta método de pago.', possible_solution: 'Cargalo.' }] }, { entity_type: 'APP', id: '5', can_send_message: 'AVAILABLE' }];
  let n = net((url) => (url.includes('health_status') ? [true, { health_status: { can_send_message: 'BLOCKED', entities } }] : [true, { success: true }]));
  try {
    assert.deepEqual(await whatsapp.check(db), { ok: false, problems: ['WABA: Falta método de pago. Cargalo. (141006)'] });
    assert.deepEqual(n.calls.map((c) => [c.method, c.url.split('/v21.0/')[1]]), [['GET', '12345?fields=health_status'], ['POST', '77/subscribed_apps']]);
  } finally {
    n.restore();
  }
  n = net(() => [false, { error: { message: 'Token vencido' } }]);
  try {
    assert.deepEqual(await whatsapp.check(db), { ok: false, problems: ['Token vencido'] });
  } finally {
    n.restore();
  }
  setSetting(db, 'wa_token', '');
  assert.ok(!getSettings(db).wa_token);
  await assert.rejects(whatsapp.check(db), /no está conectado/);
});
