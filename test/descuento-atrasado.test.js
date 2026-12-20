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
