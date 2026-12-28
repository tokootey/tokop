'use strict';
// Pedido de César (20/12): cargar los pagos de días anteriores con la fecha en que el chofer pagó.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const { cashDay } = require('../src/cash');
const { fmtLocal, nowLocal, parseLocal } = require('../src/util');

const ago = (days, time) => {
  const d = parseLocal(nowLocal());
  return `${fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() - days)).slice(0, 10)}T${time}`;
};
function rental(mode = 'choferes') {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: mode, rent_period: 'dia', pay_modes: '1', quick_delivery: '1', cash_day_discount_pct: '5', payment_tools: '1' })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const car = id("INSERT INTO vehicles (plate, category_id, km, fuel) VALUES ('AA 101 AA', ?, 1000, 8)", cat);
  const customer = id("INSERT INTO customers (full_name, doc_number) VALUES ('Chofer', '1')");
  const start = ago(3, '07:00');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: car, pickup_at: start, return_at: ago(2, '07:00'), status: 'confirmada' });
  R.checkout(db, r.id, { vehicle_id: car, out_at: start, out_km: 1000, out_fuel: 8 });
  C.renewDue(db);
  return { db, id: r.id };
}

test('el pago queda en la caja del día en que pagó y se puede anular el día en que se cargó', () => {
  const { db, id } = rental();
  const r = R.addPayment(db, id, { amount: 58000, method: 'transferencia', paid_at: ago(3, '20:00') });
  assert.equal(r.balance.paid, 58000);
  assert.match(r.log.at(-1).detail, /pagado el \d\d\/\d\d\/\d{4} 20:00/);
  assert.equal(cashDay(db, ago(3, '00:00').slice(0, 10)).total, 58000);
  assert.equal(cashDay(db, nowLocal().slice(0, 10)).total, 0);
  assert.equal(R.voidPayment(db, id, r.payments[0].id, { reason: 'error' }).balance.paid, 0);
});

test('el 5% en efectivo es el que le correspondía ese día, no el de hoy', () => {
  const { db, id } = rental();
  const at = ago(3, '20:00');
  assert.ok(R.discountOffersAt(db, id).find((o) => o.key === 'dia').arrears > 0);
  const o = R.discountOffersAt(db, id, at).find((x) => x.key === 'dia');
  assert.deepEqual([o.net, o.arrears], [55100, undefined]);
  const r = R.addPayment(db, id, { amount: 55100, method: 'efectivo', discount: 'dia', paid_at: at });
  const d = r.charges.find((c) => c.kind === 'descuento');
  assert.deepEqual([d.amount, d.date, d.created_at], [-2900, at.slice(0, 10), r.payments[0].created_at]);
});

test('el 5% también sale si antes se cargaron pagos de días posteriores (César, 28/12)', () => {
  const { db, id } = rental();
  R.addPayment(db, id, { amount: 58000, method: 'transferencia', paid_at: ago(1, '20:00') });
  R.addPayment(db, id, { amount: 58000, method: 'transferencia', paid_at: ago(0, '00:01') });
  const at = ago(3, '20:00');
  assert.equal(R.discountOffersAt(db, id, at).find((o) => o.key === 'dia').net, 55100);
  const r = R.addPayment(db, id, { amount: 55100, method: 'efectivo', discount: 'dia', paid_at: at });
  assert.equal(r.charges.find((c) => c.kind === 'descuento').amount, -2900);
});

test('sin fecha sigue igual; futura, inválida o fuera del modo choferes, no', () => {
  const { db, id } = rental();
  assert.equal(R.addPayment(db, id, { amount: 1000 }).payments[0].loaded_at, null);
  assert.throws(() => R.addPayment(db, id, { amount: 1000, paid_at: ago(-1, '10:00') }), /futura/);
  assert.throws(() => R.addPayment(db, id, { amount: 1000, paid_at: 'ayer' }), /inválida/);
  assert.throws(() => R.addPayment(db, id, { amount: 1000, paid_at: ago(400, '10:00') }), /más de un año/);
  setSetting(db, 'business_mode', 'turismo');
  assert.throws(() => R.addPayment(db, id, { amount: 1000, paid_at: ago(1, '10:00') }), /no carga pagos con fecha/);
});
