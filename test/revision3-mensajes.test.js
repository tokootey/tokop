'use strict';

/* Tercera revisión, mensajes: recordatorios que no salen dos veces ni a una reserva cancelada, y respuestas raras de WhatsApp. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { ensureAdmin } = require('../src/app');
const { seed } = require('../src/seed');
const R = require('../src/reservations');
const M = require('../src/reminders');
const whatsapp = require('../src/whatsapp');
const { fmtLocal } = require('../src/util');

function setup() {
  const db = openDb(':memory:');
  ensureAdmin(db);
  seed(db);
  db.prepare("UPDATE reservations SET status = 'cancelada'").run(); // solo cuentan las de esta prueba
  const car = db.prepare("SELECT id, category_id FROM vehicles WHERE plate = 'AF123BC'").get();
  const customer = db.prepare("SELECT id FROM customers WHERE phone <> '' ORDER BY id").get().id;
  const inHours = (h) => fmtLocal(new Date(Date.now() + h * 3600000));
  const book = (h) => R.createReservation(db, { customer_id: customer, category_id: car.category_id, pickup_at: inHours(h), return_at: inHours(h + 48), status: 'confirmada', allow_overbooking: true });
  for (const [k, v] of Object.entries({ wa_phone_id: '12345', wa_token: 'tok', wa_template: 'floty_aviso', reminder_auto: '1' })) setSetting(db, k, v);
  return { db, book };
}
/** Meta simulado: nunca sale un mensaje real. `reply` arma la respuesta de cada llamada. */
const fakeMeta = (reply = () => ({ ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1' }] }) })) => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return reply(calls.length);
  };
  return { calls, restore: () => (global.fetch = original) };
};

test('recordatorio desde Hoy: dos toques seguidos mandan un solo mensaje', async () => {
  const { db, book } = setup();
  const r = book(5);
  const meta = fakeMeta();
  try {
    const both = await Promise.allSettled([M.sendOne(db, r.id, 1), M.sendOne(db, r.id, 1)]);
    assert.equal(meta.calls.length, 1, 'el cliente recibe uno solo');
    assert.deepEqual(both.map((x) => x.status).sort(), ['fulfilled', 'rejected']);
    assert.equal(both.find((x) => x.status === 'rejected').reason.status, 409);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reservation_log WHERE reservation_id = ? AND action = 'recordatorio_enviado'").get(r.id).n, 1);
  } finally {
    meta.restore();
  }
});

test('recordatorio desde Hoy: si WhatsApp falla, sigue en Hoy para volver a mandarlo', async () => {
  const { db, book } = setup();
  const r = book(5);
  const meta = fakeMeta(() => ({ ok: false, status: 400, json: async () => ({ error: { message: 'plantilla rechazada' } }) }));
  try {
    await assert.rejects(M.sendOne(db, r.id, 1), /plantilla rechazada/);
    assert.deepEqual(M.pending(db).map((x) => x.id), [r.id]);
  } finally {
    meta.restore();
  }
});

test('recordatorio automático: no le llega a una reserva que se canceló mientras salían los anteriores', async () => {
  const { db, book } = setup();
  book(4);
  const later = book(6);
  const meta = fakeMeta((n) => {
    if (n === 1) db.prepare("UPDATE reservations SET status = 'cancelada' WHERE id = ?").run(later.id);
    return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'm1' }] }) };
  });
  try {
    assert.equal(await M.sendDue(db), 1);
    assert.equal(meta.calls.length, 1, 'la cancelada no recibe nada');
  } finally {
    meta.restore();
  }
});

test('WhatsApp: una respuesta vacía (null) del servicio caído da el error de siempre, no uno interno', async () => {
  const { db } = setup();
  const meta = fakeMeta(() => ({ ok: false, status: 503, json: async () => null }));
  try {
    await assert.rejects(whatsapp.send(db, '+507 6000 0000', 'Hola'), (e) => e.status === 502 && /WhatsApp no lo mandó: 503/.test(e.message));
  } finally {
    meta.restore();
  }
});
