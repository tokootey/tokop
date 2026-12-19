'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');

// El formulario rápido manda el turno de noche con su horario: 19:00 a 7:00 del último día.
test('turno noche de 19:00 a 7:00: entra en el auto con chofer de día y cobra un día entero por noche', () => {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1' })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT DIA', 58000)");
  const car = id("INSERT INTO vehicles (plate, brand, model, category_id, km, fuel) VALUES ('AA 101 AA', 'Fiat', 'Cronos', ?, 1000, 8)", cat);
  const who = (n) => id("INSERT INTO customers (full_name, doc_number) VALUES (?, ?)", `Chofer ${n}`, `3000000${n}`);
  const base = { category_id: cat, vehicle_id: car, status: 'confirmada' };
  R.createReservation(db, { ...base, customer_id: who(1), pickup_at: '2026-11-02T07:00', return_at: '2026-11-08T19:00', shift: 'manana' });
  const noche = { ...base, pickup_at: '2026-11-02T19:00', return_at: '2026-11-09T07:00' };
  assert.throws(() => R.createReservation(db, { ...noche, customer_id: who(2) }), /no está disponible|Sin disponibilidad/, 'sin turno, el auto figura ocupado');
  const r = R.createReservation(db, { ...noche, customer_id: who(3), shift: 'noche', day_rate: 50000, weekend_rate: 60000, weekend_from: 5 });
  assert.equal(r.days, 7);
  assert.equal(r.total, 4 * 50000 + 3 * 60000);
  R.checkout(db, r.id, { vehicle_id: car, out_at: '2026-11-02T19:00', out_km: 1000, out_fuel: 8 });
  const p = R.getReservation(db, r.id).periods;
  assert.equal(p[0].start_at, '2026-11-02T19:00');
  assert.equal(p[0].end_at, '2026-11-03T19:00');
  assert.equal(p[0].amount, 50000);
});
