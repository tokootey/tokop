'use strict';

/* Pedidos de César (Rental Driver, 25/12): anular pagos de días anteriores, que sólo el administrador borre, y ver los días de una reserva sin entregar. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const { fmtLocal } = require('../src/util');

const dayStart = (n) => {
  const d = new Date();
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n));
};

/** Reserva de una semana a 50.000 por día, sin entregar. */
function setup() {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1' })) setSetting(db, k, v);
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, weekly_rate, deposit) VALUES ('APP', 'Auto para apps', 50000, 300000, 0)").run().lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 50000)").run(cat).lastInsertRowid);
  const customer = Number(db.prepare("INSERT INTO customers (full_name, doc_number, phone) VALUES ('Juan Chofer', '1', '+54 9 11 5555 0000')").run().lastInsertRowid);
  const start = dayStart(2);
  let end = start;
  for (let i = 0; i < 7; i++) end = C.addPeriod(end, 'dia');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: end, status: 'confirmada', day_rate: 50000, shift: 'manana' });
  return { db, id: r.id, start };
}

test('reserva sin entregar: muestra los días que abarca, y al entregar pasan a ser los que se cobran', () => {
  const { db, id, start } = setup();
  const planned = R.getReservation(db, id).planned_periods;
  assert.deepEqual([planned.length, planned[0].start_at, planned[0].amount], [7, start, 50000]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM rental_periods').get().n, 0, 'mirar la reserva no carga nada');
  R.checkout(db, id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  const r = R.getReservation(db, id);
  assert.deepEqual(r.planned_periods, []);
  assert.deepEqual(r.periods.slice(0, 7).map((p) => [p.start_at, p.amount]), planned.map((p) => [p.start_at, p.amount]));
});

test('anular un pago de otro día: sólo con el permiso de cualquier día', () => {
  const { db, id, start } = setup();
  R.checkout(db, id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  R.addPayment(db, id, { amount: 30000, method: 'efectivo' }, 1);
  db.prepare("UPDATE payments SET created_at = datetime('now', '-3 days'), loaded_at = NULL").run();
  const pay = db.prepare('SELECT id FROM payments').get().id;
  const before = R.getReservation(db, id).balance.pending;
  assert.throws(() => R.voidPayment(db, id, pay, { reason: 'mal cargado' }, 1), /no tiene activado/);
  setSetting(db, 'payment_tools', '1');
  assert.throws(() => R.voidPayment(db, id, pay, { reason: 'mal cargado' }, 1), /de hoy/);
  assert.throws(() => R.voidPayment(db, id, pay, {}, 1, true), /motivo/);
  const r = R.voidPayment(db, id, pay, { reason: 'mal cargado' }, 1, true);
  assert.deepEqual([r.payments.length, r.voided_payments.length, r.balance.pending], [0, 1, before + 30000]);
});

test('con "sólo el administrador borra", el operador no borra archivos', async () => {
  const express = require('express');
  const { fileRoutes } = require('../src/routes/files');
  const { db } = setup();
  let role = 'operador';
  const app = express();
  app.use((req, _res, next) => ((req.user = { id: 1, role }), next()));
  app.use(fileRoutes(db, require('node:os').tmpdir()));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  await new Promise((ok) => server.once('listening', ok));
  const del = async (p) => (await fetch(`http://127.0.0.1:${server.address().port}${p}`, { method: 'DELETE' })).status;
  try {
    assert.equal(await del('/files/999'), 404, 'apagado, cualquiera llega al archivo');
    setSetting(db, 'admin_deletes', '1');
    assert.deepEqual([await del('/files/999'), await del('/documents/999'), await del('/vehicles/1/photo')], [403, 403, 403]);
    role = 'admin';
    assert.equal(await del('/files/999'), 404);
  } finally {
    server.close();
  }
});
