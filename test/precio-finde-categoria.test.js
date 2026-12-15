'use strict';

/* Cobro por día con modalidad de pago: precio de fin de semana en la categoría, desde el viernes o desde el sábado. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const C = require('../src/choferes');
const R = require('../src/reservations');

function agency(weekendFrom) {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1' })) setSetting(db, k, v);
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, weekend_rate, weekend_from) VALUES ('CN', 'Confort noche', 50000, 60000, ?)").run(weekendFrom).lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 50000)").run(cat).lastInsertRowid);
  const customer = Number(db.prepare("INSERT INTO customers (full_name, doc_number, phone, address, birth_date, license_expiry) VALUES ('Chofer', '1', '+54 9 11 5555 0000', 'Calle 1', '1990-01-01', '2099-01-01')").run().lastInsertRowid);
  // Jueves 12/11/2026 a martes 17/11.
  const week = (extra = {}) => ({ customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-12T19:00', return_at: '2026-11-17T19:00', status: 'confirmada', shift: 'noche', ...extra });
  return { db, cat, vehicle, week };
}
const out = (db, r) => R.checkout(db, r.id, { out_at: '2026-11-12T19:00', out_km: 50000, out_fuel: 8 }, 1);
const amounts = (db, r) => R.getReservation(db, r.id).periods.map((p) => p.amount);

test('la categoría cobra su precio de fin de semana desde el viernes o desde el sábado, también al renovar', () => {
  for (const [from, friday] of [[5, 60000], [6, 50000]]) {
    const { db, week } = agency(from);
    const r = R.createReservation(db, week());
    assert.equal(r.total, 50000 + friday + 60000 + 60000 + 50000);
    out(db, r);
    C.renew(db, r.id, '2026-11-21T20:00'); // hasta el sábado siguiente
    assert.deepEqual(amounts(db, r), [50000, friday, 60000, 60000, 50000, 50000, 50000, 50000, friday, 60000]);
  }
});

test('el precio del chofer o del auto manda sobre el de la categoría', () => {
  const a = agency(5);
  assert.equal(R.createReservation(a.db, a.week({ day_rate: 45000 })).total, 45000 * 5);
  const b = agency(5);
  b.db.prepare('UPDATE vehicles SET period_rate = 40000 WHERE id = ?').run(b.vehicle);
  assert.equal(R.createReservation(b.db, b.week()).total, 40000 * 5);
  // El del chofer también puede empezar el sábado, y se conserva al editar la reserva.
  const c = agency(5);
  const r = R.createReservation(c.db, c.week({ day_rate: 45000, weekend_rate: 55000, weekend_from: '6' }));
  assert.equal(r.total, 45000 * 3 + 55000 * 2);
  assert.equal(R.updateReservation(c.db, r.id, { notes: 'x' }).total, r.total);
  // Sin decir desde cuándo, sigue siendo de viernes a domingo, como las reservas ya cargadas.
  const d = agency(6);
  assert.equal(R.createReservation(d.db, d.week({ day_rate: 45000, weekend_rate: 55000 })).total, 45000 * 2 + 55000 * 3);
});

test('domingos y feriados con tarifa propia, y agencias sin modalidad de pago, siguen igual', () => {
  const a = agency(5);
  a.db.prepare('UPDATE categories SET rest_day_rate = 70000 WHERE id = ?').run(a.cat);
  assert.equal(R.createReservation(a.db, a.week({ shift: '' })).total, 50000 + 60000 + 70000 + 60000 + 50000); // el período del sábado a las 19 ya cuenta como domingo
  const b = agency(5);
  setSetting(b.db, 'pay_modes', '0');
  assert.equal(R.createReservation(b.db, b.week({ shift: '' })).total, 50000 * 5);
});
