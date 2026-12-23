'use strict';
// Pedido de César (20/12): el chofer atrasado que paga en efectivo tiene el 5% sobre todo lo que paga, lo atrasado incluido.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const { fmtLocal } = require('../src/util');

function fleet() {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  setSetting(db, 'business_mode', 'choferes');
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'pay_modes', '1');
  setSetting(db, 'late_fee_per_day', '0');
  setSetting(db, 'cash_day_discount_pct', '5');
  setSetting(db, 'week_ahead_discount_pct', '10');
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, deposit) VALUES ('APP', 'Cronos', 62000, 0)").run().lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 1000)").run(cat).lastInsertRowid);
  const customer = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry, license_class) VALUES ('Chofer Prueba', '1', '+54 9 11 5555 0000', 'c@ejemplo.com', 'Calle 1', '1990-01-01', '123', '2099-01-01', 'D1')").run().lastInsertRowid,
  );
  return { db, cat, vehicle, customer };
}
// Empezó hace `h` horas, en punto: hoy es el día que contiene ahora.
const hoursAgo = (h) => {
  const d = new Date(Date.now() - h * 3600000);
  d.setMinutes(0, 0, 0);
  return fmtLocal(d).slice(0, 16);
};
const rental = (f, h) => {
  const start = hoursAgo(h);
  const r = R.createReservation(f.db, { customer_id: f.customer, category_id: f.cat, vehicle_id: f.vehicle, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana', day_rate: 62000 });
  R.checkout(f.db, r.id, { out_at: start, out_km: 1000, out_fuel: 8 }, 1);
  return r;
};

test('atrasado en efectivo: 5% sobre todo lo que paga, lo atrasado incluido', () => {
  const f = fleet();
  const r = rental(f, 30); // ayer ya terminó y hoy va por la mitad
  R.addPayment(f.db, r.id, { amount: 20000, method: 'efectivo' }, 1); // pagó una parte de ayer
  C.addCharge(f.db, R.getReservation(f.db, r.id), { amount: 31167 }, 1); // un cargo: no entra en la cuenta
  C.renew(f.db, r.id);

  const now = R.getReservation(f.db, r.id);
  assert.deepEqual(
    now.discount_offers.map((o) => [o.key, o.arrears, o.gross, o.discount, o.net]),
    [['dia', 42000, 104000, 5200, 98800]],
    'sin semana adelantada: está atrasado',
  );
  assert.throws(() => R.addPayment(f.db, r.id, { amount: 98800, method: 'transferencia', discount: 'dia' }, 1), /efectivo/);

  // Paga una parte (70.000): el 5% es sobre los 70.000, aunque casi todo sea atrasado.
  const part = R.addPayment(f.db, r.id, { amount: 70000, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(part.charges.find((c) => c.kind === 'descuento').amount, -3500);
  assert.equal(part.balance.pending, 31167 + 104000 - 70000 - 3500);
});

test('atrasado que paga todo junto en efectivo: 5% sobre todo', () => {
  const f = fleet();
  const r = rental(f, 54); // 2 días atrasado
  C.renew(f.db, r.id);
  const o = R.getReservation(f.db, r.id).discount_offers[0];
  assert.deepEqual([o.arrears, o.gross, o.net], [124000, 186000, 176700]);
  const paid = R.addPayment(f.db, r.id, { amount: o.net, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(paid.charges.find((c) => c.kind === 'descuento').amount, -9300);
  assert.equal(paid.balance.pending, 0);
});

test('paga de más en efectivo: 5% sobre todo lo que paga, lo que sobra queda a favor', () => {
  const f = fleet();
  const r = rental(f, 2); // hoy, recién empieza
  R.addPayment(f.db, r.id, { amount: 6200, method: 'efectivo' }, 1); // ya debía menos que el día
  const o = R.getReservation(f.db, r.id).discount_offers.find((x) => x.key === 'dia');
  assert.equal(o.gross, 55800);
  const paid = R.addPayment(f.db, r.id, { amount: 62000, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(paid.charges.find((c) => c.kind === 'descuento').amount, -3100, '5% de 62.000, no del saldo');
  assert.equal(paid.balance.pending, 55800 - 62000 - 3100);
});

test('al otro día, lo que pagó de más ya cuenta: el 5% es sobre lo que falta, sin descontar dos veces', () => {
  const f = fleet();
  const r = rental(f, 26); // ayer terminó a esta hora menos 2; hoy va 2 horas
  const ayer = C.addPeriod(hoursAgo(26), '12h').slice(0, 16); // en la mitad del día de ayer
  R.addPayment(f.db, r.id, { amount: 6200, method: 'transferencia', paid_at: ayer }, 1);
  const pago = R.addPayment(f.db, r.id, { amount: 62000, method: 'efectivo', discount: 'dia', paid_at: ayer }, 1);
  assert.equal(pago.charges.find((c) => c.kind === 'descuento').amount, -3100);
  C.renew(f.db, r.id);
  const hoy = R.getReservation(f.db, r.id);
  const favor = 6200 + 62000 + 3100 - 62000; // 9.300 a favor de ayer
  const o = hoy.discount_offers.find((x) => x.key === 'dia');
  assert.deepEqual([o.gross, o.discount, o.net, o.arrears], [62000 - favor, 2635, 50065, undefined]);
  const fin = R.addPayment(f.db, r.id, { amount: o.net, method: 'efectivo', discount: 'dia' }, 1);
  assert.deepEqual(fin.charges.filter((c) => c.kind === 'descuento').map((c) => c.amount), [-3100, -2635]);
  assert.equal(fin.balance.pending, 0);
});

test('atrasado y hoy es su día libre: el 5% sale igual, sobre lo atrasado', () => {
  const f = fleet();
  const start = hoursAgo(30);
  const today = C.addPeriod(start, 'dia'); // el período de hoy arranca acá y es su día libre
  const r = R.createReservation(f.db, { customer_id: f.customer, category_id: f.cat, vehicle_id: f.vehicle, pickup_at: start, return_at: today, status: 'confirmada', shift: 'manana', day_rate: 62000, rest_weekday: new Date(today).getDay() });
  R.checkout(f.db, r.id, { out_at: start, out_km: 1000, out_fuel: 8 }, 1);
  C.renew(f.db, r.id);
  const now = R.getReservation(f.db, r.id);
  assert.deepEqual(now.periods.map((p) => p.amount), [62000, 0]);
  assert.deepEqual(now.discount_offers.map((o) => [o.key, o.arrears, o.gross, o.net]), [['dia', 62000, 62000, 58900]]);
  const paid = R.addPayment(f.db, r.id, { amount: 58900, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(paid.balance.pending, 0);
});
