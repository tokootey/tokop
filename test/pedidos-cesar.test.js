'use strict';

/* Pedidos de César (Rental Driver, 15/12): descuento parcial en efectivo, plan de pagos en cuotas, desglose de la deuda y saldo a favor. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const P = require('../src/payproofs');
const L = require('../src/paylinks');
const { fmtLocal } = require('../src/util');

const dayStart = (n) => {
  const d = new Date();
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n));
};
const today = dayStart(0).slice(0, 10);

/** Alquiler a 50.000 por día que arranca hace `daysAgo` días, por `days` días. */
function setup({ daysAgo = 0, days = 1 } = {}) {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', cash_day_discount_pct: '5', callbell_token: 'tok', paylink_auto: '1' })) setSetting(db, k, v);
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, weekly_rate, deposit, km_per_period, extra_km_rate) VALUES ('APP', 'Auto para apps', 50000, 300000, 0, 250, 250)").run().lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 50000)").run(cat).lastInsertRowid);
  const customer = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry, license_class) VALUES ('Juan Chofer', '1', '+54 9 11 5555 0000', 'c@ejemplo.com', 'Calle 1', '1990-01-01', '123', '2099-01-01', 'D1')").run().lastInsertRowid,
  );
  const start = dayStart(daysAgo);
  let end = start;
  for (let i = 0; i < days; i++) end = C.addPeriod(end, 'dia');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: end, status: 'confirmada', day_rate: 50000, shift: 'manana' });
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  return { db, id: r.id };
}
const fakeWa = () => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body).content.text);
    return { ok: true, status: 200, json: async () => ({ message: { uuid: 'm1' } }) };
  };
  return { calls, restore: () => (global.fetch = original) };
};

test('descuento en efectivo parcial: debe 50.000, paga 20.000 y el 5% es sobre esos 20.000', () => {
  const { db, id } = setup();
  const after = R.addPayment(db, id, { kind: 'pago', amount: 20000, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(after.charges.find((c) => c.kind === 'descuento').amount, -1000);
  assert.equal(after.balance.pending, 29000);
  // Pagando el día entero sigue igual: 47.500 y queda al día.
  const full = setup();
  assert.equal(R.addPayment(full.db, full.id, { kind: 'pago', amount: 47500, method: 'efectivo', discount: 'dia' }, 1).balance.pending, 0);
  // El descuento del día sigue siendo solo en efectivo.
  const other = setup();
  assert.throws(() => R.addPayment(other.db, other.id, { kind: 'pago', amount: 20000, method: 'transferencia', discount: 'dia' }, 1), /efectivo/);
});

test('plan de pagos: 200.000 en 20 cuotas, se suma una por día y se puede cortar', () => {
  const { db, id } = setup({ daysAgo: 2, days: 7 });
  const r0 = R.getReservation(db, id);
  C.addPlan(db, r0, { description: 'Siniestro', total: 200000, installments: 20, from: dayStart(2).slice(0, 10) }, 1);
  let r = R.getReservation(db, id);
  const cuotas = r.charges.filter((c) => c.kind === 'cuota');
  assert.equal(cuotas.length, 3, 'anteayer, ayer y hoy');
  assert.deepEqual(cuotas.map((c) => c.amount), [10000, 10000, 10000]);
  assert.equal(cuotas[2].description, 'Siniestro: cuota 3 de 20');
  assert.equal(R.getReservation(db, id).charges.filter((c) => c.kind === 'cuota').length, 3, 'no se duplica al volver a abrir');
  // Una cuota borrada a mano no vuelve.
  db.prepare('DELETE FROM rental_charges WHERE id = ?').run(cuotas[2].id);
  assert.equal(R.getReservation(db, id).charges.filter((c) => c.kind === 'cuota').length, 2);
  // Cortado: no se suman más, aunque pasen los días.
  C.cancelPlan(db, r, r.plans[0].id, 1);
  C.syncPlans(db, id, dayStart(-5).slice(0, 10));
  assert.equal(R.getReservation(db, id).charges.filter((c) => c.kind === 'cuota').length, 2);
  assert.throws(() => C.addPlan(db, r, { description: 'x', total: 100, installments: 0 }, 1), /cuotas/);
});

test('plan de pagos: la última cuota redondea y no pasa del total', () => {
  const { db, id } = setup({ daysAgo: 3, days: 7 });
  C.addPlan(db, R.getReservation(db, id), { description: 'Choque', total: 1000, installments: 3, from: dayStart(3).slice(0, 10) }, 1);
  const cuotas = R.getReservation(db, id).charges.filter((c) => c.kind === 'cuota');
  assert.deepEqual(cuotas.map((c) => c.amount), [333.33, 333.33, 333.34]);
});

test('desglose: con km de más, el link y el mensaje dicen de qué es la deuda', async () => {
  const { db, id } = setup({ daysAgo: 1, days: 7 });
  db.prepare("INSERT INTO rental_charges (reservation_id, kind, date, description, km, amount) VALUES (?, 'km', ?, 'Km de más', 200, 50000)").run(id, today);
  C.addPlan(db, R.getReservation(db, id), { description: 'Siniestro', total: 200000, installments: 20, from: today }, 1);
  const r = R.getReservation(db, id);
  const parts = P.breakdown(r, `${today}T19:40`);
  assert.deepEqual(parts.map((g) => [g.key, g.amount, g.km]), [['alquiler', 100000, 0], ['km', 50000, 200], ['cuota', 10000, 0]]);
  const v = P.view(db, P.link(db, id).pay_token);
  assert.equal(v.plans[0].charged, 1);
  const wa = fakeWa();
  try {
    await L.sendDue(db, { address: 'https://x.test', slug: null }, `${today}T20:05`);
    assert.match(wa.calls[0], /Debés hasta hoy: .*160\.000,00\.\n• Alquiler: .*100\.000,00\n• Km de más \(200 km\): .*50\.000,00\n• Cuota del plan de pagos: .*10\.000,00/);
    assert.match(wa.calls[0], /Plan de pagos \(Siniestro\): vas 1 de 20 cuotas/);
  } finally {
    wa.restore();
  }
  // Lo pagado cubre primero lo más viejo: pagando 60.000 queda el día de hoy, los km y la cuota.
  R.addPayment(db, id, { kind: 'pago', amount: 60000, method: 'transferencia' }, 1);
  const left = P.breakdown(R.getReservation(db, id), `${today}T19:40`);
  assert.equal(left.reduce((a, g) => a + g.amount, 0), P.dueToday(R.getReservation(db, id), `${today}T19:40`));

});

test('mensaje después del pago: con saldo a favor lo dice', async () => {
  const { db, id } = setup();
  R.addPayment(db, id, { kind: 'pago', amount: 70000, method: 'transferencia' }, 1);
  const wa = fakeWa();
  try {
    await L.afterPayment(db, id, 70000);
    assert.match(wa.calls[0], /saldo a favor: .*20\.000/);
  } finally {
    wa.restore();
  }
});

test('plan de pagos: entregarle el auto al otro turno no falla si al primero le toca una cuota', () => {
  const { db, id } = setup({ daysAgo: 1, days: 7 });
  const first = R.getReservation(db, id);
  const other = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry, license_class) VALUES ('Otro Chofer', '2', '+54 9 11 5555 0001', 'o@ejemplo.com', 'Calle 2', '1990-01-01', '124', '2099-01-01', 'D1')").run().lastInsertRowid,
  );
  const r = R.createReservation(db, { customer_id: other, category_id: first.category_id, vehicle_id: first.vehicle_id, pickup_at: dayStart(0), return_at: dayStart(-7), status: 'confirmada', day_rate: 50000, shift: 'noche' });
  // Directo en la base: la cuota de hoy queda sin sumar hasta que alguien abra el alquiler.
  db.prepare("INSERT INTO payment_plans (reservation_id, description, total, installments, start_date) VALUES (?, 'Siniestro', 200000, 20, ?)").run(id, today);
  R.checkout(db, r.id, { out_at: dayStart(0), out_km: 50100, out_fuel: 8 }, 1);
  assert.equal(R.getReservation(db, r.id).status, 'en_curso');
  assert.equal(R.getReservation(db, id).charges.filter((c) => c.kind === 'cuota').length, 1);
});

test('la agencia sube el comprobante por el chofer: queda en Hoy para confirmar y en el historial con quién lo subió', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const express = require('express');
  const { fileRoutes } = require('../src/routes/files');
  const { db, id } = setup();
  const userId = Number(db.prepare("INSERT INTO users (name, email, password_hash, role) VALUES ('Nahuel', 'n@ejemplo.com', 'x', 'operador')").run().lastInsertRowid);
  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'floty-'));
  const app = express();
  app.use((req, _res, next) => ((req.user = { id: userId, role: 'operador' }), next()));
  app.use(fileRoutes(db, uploads));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0);
  await new Promise((ok) => server.once('listening', ok));
  const send = (q, type, body) => fetch(`http://127.0.0.1:${server.address().port}/reservations/${id}/pay-proofs?${q}`, { method: 'POST', headers: { 'Content-Type': type }, body });
  try {
    const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert.equal((await send('amount=20000&method=transferencia', 'image/jpeg', jpg)).status, 201);
    assert.equal((await send('amount=0&method=transferencia', 'image/jpeg', jpg)).status, 400);
    assert.equal((await send('amount=20000&method=transferencia', 'text/plain', 'hola')).status, 415);
  } finally {
    server.close();
    fs.rmSync(uploads, { recursive: true, force: true });
  }
  const [p, ...rest] = P.pending(db);
  assert.deepEqual([p.amount, p.method, rest.length], [20000, 'transferencia', 0]);
  assert.ok(p.file_id);
  assert.equal(R.getReservation(db, id).balance.pending, 50000, 'no cuenta hasta que se confirma');
  assert.equal(db.prepare("SELECT user_id FROM reservation_log WHERE action = 'comprobante_subido'").get().user_id, userId);
  assert.equal(P.confirm(db, p.id, {}, userId).balance.pending, 30000);
});
