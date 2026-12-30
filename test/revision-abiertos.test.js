'use strict';

/* Revisión, segunda tanda: importes que no son números y devolución de choferes que cobraba aunque fallara. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const { start } = require('./etapa2-helper');

const fails = (fn, status) => assert.throws(fn, (e) => e.status === status);

test('importes que no son números de verdad se rechazan: pago, precio acordado y km de salida', async () => {
  const app = await start();
  try {
    const r = app.reserve();
    for (const amount of ['1e999', 'abc', -5]) fails(() => R.addPayment(app.db, r.id, { amount }, 1), 400);
    assert.equal(R.getReservation(app.db, r.id).balance.paid, 0);
    for (const price_override of [-100, '1e999', 'abc']) fails(() => app.reserve({ vehicle_id: 2, price_override }), 400);
    fails(() => R.updateReservation(app.db, r.id, { ...r, price_override: '1e999' }, 1), 400);
    fails(() => R.checkout(app.db, r.id, { out_km: 'abc' }, 1), 400);
    assert.equal(R.getReservation(app.db, r.id).status, 'confirmada');
  } finally {
    app.close();
  }
});

test('choferes: si la devolución falla, no quedan períodos renovados ni km cobrados', () => {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  setSetting(db, 'business_mode', 'choferes');
  setSetting(db, 'rent_period', 'semana');
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, weekly_rate, km_per_period, extra_km_rate) VALUES ('APP', 'Auto para apps', 20000, 100000, 1000, 50)").run().lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 50000)").run(cat).lastInsertRowid);
  const customer = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry) VALUES ('Chofer', '1', '+54 9 11 5555 0000', 'c@ejemplo.com', 'Calle 1', '1990-01-01', 'L1', '2035-01-01')").run().lastInsertRowid,
  );
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-02T10:00', return_at: '2026-11-09T10:00', status: 'confirmada' });
  R.checkout(db, r.id, { out_at: '2026-11-02T10:00', out_km: 50000, out_fuel: 8 }, 1);
  const state = () => ({
    periods: db.prepare('SELECT COUNT(*) AS n FROM rental_periods WHERE reservation_id = ?').get(r.id).n,
    km: db.prepare("SELECT COALESCE(SUM(amount), 0) AS a FROM rental_charges WHERE reservation_id = ? AND kind = 'km'").get(r.id).a,
    car: db.prepare('SELECT km FROM vehicles WHERE id = ?').get(vehicle).km,
  });
  const before = state();
  const back = { in_at: '2026-11-20T10:00', in_km: 55000, in_fuel: 8 };
  fails(() => R.checkin(db, r.id, { ...back, in_panapass: 'abc' }, 1), 400);
  assert.deepEqual(state(), before);
  assert.equal(R.getReservation(db, r.id).status, 'en_curso');
  // Bien cargada, cobra una sola vez: 3 semanas, 5.000 km con 1.000 por semana.
  assert.equal(R.checkin(db, r.id, back, 1).status, 'finalizada');
  assert.deepEqual(state(), { periods: 3, km: 2000 * 50, car: 55000 });
});
