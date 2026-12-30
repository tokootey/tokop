'use strict';
// Revisión de precios y turnos: casos de borde que cobraban de más o de menos.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const T = require('../src/turnos');
const { fmtLocal, nowLocal, parseLocal } = require('../src/util');
test.mock.timers.enable({ apis: ['Date'], now: new Date(2026, 11, 16, 12, 0) }); // miércoles

const day = (n) => {
  const d = parseLocal(nowLocal());
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)).slice(0, 10);
};
function fleet(extra = {}) {
  const db = openDb(':memory:');
  const all = { business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', shift_board: '1', cover_rate: '30000', cover_weekend_rate: '30000', ...extra };
  for (const [k, v] of Object.entries(all)) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate, monthly_rate) VALUES ('C', 'CONFORT', 58000, 900000)");
  const car = (plate, rate = 0) => id('INSERT INTO vehicles (plate, category_id, km, fuel, period_rate) VALUES (?, ?, 1000, 8, ?)', plate, cat, rate);
  const who = (name) => id('INSERT INTO customers (full_name, doc_number) VALUES (?, ?)', name, name);
  const book = (vehicle_id, name, input) => R.createReservation(db, { customer_id: who(name), category_id: cat, vehicle_id, status: 'confirmada', ...input });
  const out = (r) => R.checkout(db, r.id, { vehicle_id: r.vehicle_id, out_at: r.pickup_at, out_km: 1000, out_fuel: 8 });
  const rent = (vehicle_id, name, shift, from) => {
    const start = `${from}T${shift === 'noche' ? '19:00' : '07:00'}`;
    const r = book(vehicle_id, name, { pickup_at: start, return_at: C.addPeriod(start, 'dia'), shift });
    out(r);
    return r.id;
  };
  return { db, cat, car, who, book, out, rent, get: (x) => R.getReservation(db, x) };
}

test('descontar un día que manejó un cubre no le descuenta dos veces al titular', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana', day(-2));
  C.renewDue(f.db);
  T.addCover(f.db, ana, { customer_id: f.who('Beto'), from: day(-1), to: day(-1) });
  assert.equal(f.get(ana).balance.pending, 3 * 58000 - 30000);
  C.freeDays(f.db, f.get(ana), { from: day(-1), reason: 'Taller' }, 1);
  assert.equal(f.get(ana).balance.pending, 2 * 58000, 'debe los otros dos días enteros');
});

test('corregir el inicio a después de un cubre: no queda el descuento de un día que ya no se cobra', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana', day(-4));
  C.renewDue(f.db);
  T.addCover(f.db, ana, { customer_id: f.who('Beto'), from: day(-4), to: day(-1) });
  assert.equal(f.get(ana).balance.pending, 5 * 58000 - 4 * 30000);
  C.restart(f.db, ana, `${day(-1)}T07:00`, 1);
  assert.equal(f.get(ana).balance.pending, 2 * 58000 - 30000);
});

test('alquiler mensual desde el 31: dos meses son dos meses, y las renovaciones vuelven al 31', () => {
  assert.equal(C.periodsBetween('2027-01-31T10:00', '2027-03-31T10:00', 'mes'), 2);
  assert.equal(C.periodsBetween('2027-12-30T10:00', '2028-03-30T10:00', 'mes'), 3);
  assert.equal(C.periodsBetween('2027-02-28T10:00', '2027-04-28T10:00', 'mes'), 2);
  assert.equal(C.periodsBetween('2027-01-31T10:00', '2027-03-31T10:01', 'mes'), 3);
  const f = fleet({ rent_period: 'mes', pay_modes: '0', shift_board: '0' });
  const r = f.book(f.car('AA 1'), 'Ana', { pickup_at: '2026-08-31T10:00', return_at: '2026-10-31T10:00' });
  assert.equal(r.total, 2 * 900000);
  f.out(r);
  C.renew(f.db, r.id, '2026-12-16T12:00');
  assert.deepEqual(f.get(r.id).periods.map((p) => p.end_at.slice(0, 10)), ['2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31']);
});

test('auto con precio propio: el descuento de la reserva se mantiene al entregarlo', () => {
  const f = fleet({ rent_period: 'semana', pay_modes: '0', shift_board: '0' });
  const input = { pickup_at: `${day(-1)}T10:00`, return_at: `${day(13)}T10:00` };
  const r = f.book(f.car('AA 1', 300000), 'Ana', { ...input, discount_pct: 10 });
  assert.equal(r.total, 540000);
  f.out(r);
  assert.equal(f.get(r.id).total, 540000);
  const agreed = f.book(f.car('AA 2', 300000), 'Beto', { ...input, price_override: 500000 });
  f.out(agreed);
  assert.equal(f.get(agreed.id).total, 500000, 'el precio acordado también');
});

test('el que ya cubre un turno libre no puede cubrir a otro titular en el mismo turno', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana', day(-1));
  const beto = f.who('Beto');
  T.addFreeCover(f.db, { vehicle_id: f.car('AA 2'), shift: 'manana', customer_id: beto, from: day(1), to: day(2) });
  assert.throws(() => T.addCover(f.db, ana, { customer_id: beto, from: day(2), to: day(3) }), /ya maneja AA 2/);
  T.addCover(f.db, ana, { customer_id: beto, from: day(3), to: day(3) });
});
