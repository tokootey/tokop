'use strict';
// Pedido de César (18/12): la jornada se suma a las 10:00 (turno mañana) y a las 22:00 (turno noche), 3 horas después de empezar.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting, getSettings } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const P = require('../src/payproofs');

function rental(shift, start, delay = '3', days = 1) {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', cash_day_discount_pct: '5', charge_delay_hours: delay })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const car = id("INSERT INTO vehicles (plate, category_id, km, fuel) VALUES ('AA 101 AA', ?, 1000, 8)", cat);
  const customer = id("INSERT INTO customers (full_name, doc_number) VALUES ('Chofer', '1')");
  let end = start;
  for (let i = 0; i < days; i++) end = C.addPeriod(end, 'dia');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: car, pickup_at: start, return_at: end, status: 'confirmada', shift });
  R.checkout(db, r.id, { vehicle_id: car, out_at: start, out_km: 1000, out_fuel: 8 });
  return { db, id: r.id, get: () => R.getReservation(db, r.id) };
}
const pendingAt = (x, now) => {
  C.renewDue(x.db, now);
  return x.get().balance.pending;
};

test('turno mañana: la jornada nueva se suma a las 10:00', () => {
  const x = rental('manana', '2026-11-02T07:00');
  assert.equal(pendingAt(x, '2026-11-03T07:30'), 58000);
  assert.equal(pendingAt(x, '2026-11-03T09:59'), 58000);
  assert.equal(pendingAt(x, '2026-11-03T10:01'), 116000);
  assert.equal(x.get().periods[1].start_at, '2026-11-03T07:00', 'el período sigue empezando a las 7:00');
});

test('turno noche: pasadas las 22:00; sin el ajuste, apenas empieza', () => {
  const x = rental('noche', '2026-11-02T19:00');
  assert.equal(pendingAt(x, '2026-11-03T21:59'), 58000);
  assert.equal(pendingAt(x, '2026-11-03T22:01'), 116000);
  assert.equal(pendingAt(rental('noche', '2026-11-02T19:00', '0'), '2026-11-03T19:01'), 116000);
});

test('semana ya cargada: "hasta hoy" suma cada día a su hora, también el primero (César, 31/12)', () => {
  const x = rental('manana', '2026-11-02T07:00', '3', 7);
  const due = (now) => P.dueToday(x.get(), now, C.chargeClock(getSettings(x.db), now));
  assert.equal(due('2026-11-02T09:59'), 0);
  assert.equal(due('2026-11-02T10:00'), 58000);
  assert.equal(due('2026-11-03T09:00'), 58000);
  assert.equal(due('2026-11-03T10:00'), 116000);
});

test('entre las 7:00 y las 10:00 el 5% en efectivo es sobre la jornada que debe, sin la nueva', () => {
  const x = rental('manana', '2026-11-02T07:00');
  const day = (now) => C.discountOffers(x.db, x.get(), now).find((o) => o.key === 'dia');
  assert.deepEqual([day('2026-11-03T08:00').net, day('2026-11-03T08:00').arrears], [55100, undefined]);
  C.renewDue(x.db, '2026-11-03T11:00');
  assert.deepEqual([day('2026-11-03T11:00').gross, day('2026-11-03T11:00').arrears], [116000, 58000]);
});

test('auto entregado tarde: la jornada se suma a la hora del turno, no a la de la entrega (César, 30/12: 18:00 y 06:00)', () => {
  for (const days of [1, 7]) {
    const x = rental('manana', '2026-11-02T10:54', '11', days);
    const due = (now) => {
      C.renewDue(x.db, now);
      return P.dueToday(x.get(), now, C.chargeClock(getSettings(x.db), now, x.get()));
    };
    assert.equal(due('2026-11-02T17:59'), 0, 'la primera también espera a las 18:00');
    assert.equal(due('2026-11-02T18:00'), 58000);
    assert.equal(due('2026-11-03T17:59'), 58000);
    assert.equal(due('2026-11-03T18:00'), 116000);
    assert.equal(due('2026-11-04T17:59'), 116000);
    assert.equal(due('2026-11-04T18:00'), 174000);
  }
  const n = rental('noche', '2026-11-02T21:30', '11', 7);
  const due = (now) => P.dueToday(n.get(), now, C.chargeClock(getSettings(n.db), now, n.get()));
  assert.equal(due('2026-11-04T05:59'), 58000);
  assert.equal(due('2026-11-04T06:00'), 116000);
});

test('los km de la semana se cobran el lunes al mediodía aunque la jornada se sume 11 horas después', () => {
  const x = rental('manana', '2026-11-02T07:00', '11', 14);
  x.db.exec('UPDATE categories SET km_per_period = 250, extra_km_rate = 250');
  setSetting(x.db, 'km_charged_until', '2026-11-02');
  C.kmReading(x.db, x.get(), 1300, null, '2026-11-02T19:00');
  const km = (now) => {
    C.renewDue(x.db, now);
    return x.get().charges.filter((c) => c.kind === 'km').reduce((a, c) => a + c.amount, 0);
  };
  assert.equal(km('2026-11-09T11:59'), 0);
  assert.equal(km('2026-11-09T12:01'), 12500);
});
