'use strict';
// César (02/01): en las reservas terminadas, cubres incluidos, se ve cuáles están pagadas y cuáles deben.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');
const R = require('../src/reservations');
const C = require('../src/choferes');
const T = require('../src/turnos');
const { fmtLocal, nowLocal, parseLocal } = require('../src/util');

const day = (n) => {
  const d = parseLocal(nowLocal());
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)).slice(0, 10);
};

test('terminadas: la lista trae lo que debe cada una, y solo en modo choferes', async () => {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', shift_board: '1', cover_rate: '30000' })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const who = (name) => id('INSERT INTO customers (full_name, doc_number) VALUES (?, ?)', name, name);
  const rent = (name) => {
    const vehicle_id = id("INSERT INTO vehicles (plate, category_id, km, fuel, status) VALUES (?, ?, 1000, 8, 'disponible')", name, cat);
    const start = `${day(-3)}T07:00`;
    const r = R.createReservation(db, { customer_id: who(name), category_id: cat, vehicle_id, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana' });
    R.checkout(db, r.id, { vehicle_id, out_at: start, out_km: 1000, out_fuel: 8 });
    return r.id;
  };
  const ana = rent('Ana');
  const beto = rent('Beto');
  const caro = rent('Caro'); // sigue en curso
  T.addCover(db, caro, { customer_id: who('Cubre viejo'), from: day(-2), to: day(-2) });
  T.addCover(db, caro, { customer_id: who('Cubre futuro'), from: day(2), to: day(2) });
  for (const x of [ana, beto]) T.dropOut(db, x, { reason: 'Se va', km: 1000, fuel: 8 });
  R.addPayment(db, beto, { kind: 'pago', method: 'efectivo', amount: R.getReservation(db, beto).balance.pending });

  ensureAdmin(db);
  const server = createApp(db).listen(0);
  await new Promise((ok) => server.once('listening', ok));
  let cookie;
  const call = async (method, p, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api${p}`, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
    if (!cookie && res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return res.json();
  };
  try {
    await call('POST', '/auth/login', { email: 'admin@rentacar.local', password: 'admin123' });
    await call('POST', '/auth/password', { current: 'admin123', password: 'ChoferesPrueba2026' });
    const list = async () => Object.fromEntries((await call('GET', '/reservations?status=finalizada')).map((r) => [r.customer_name, r]));
    const l = await list();
    assert.equal(Object.keys(l).length, 4);
    assert.ok(l.Ana.due_today > 0);
    assert.equal(l.Ana.due_today, R.getReservation(db, ana).balance.pending);
    assert.deepEqual([l.Beto.due_today, l.Beto.pending], [0, 0]);
    assert.ok(l['Cubre viejo'].due_today > 0);
    assert.equal(l['Cubre futuro'].due_today, 0);
    assert.ok(l['Cubre futuro'].pending > 0, 'todavía no se suma, pero no está pagado');
    assert.equal((await call('GET', `/reservations?status=en_curso`))[0].due_today, undefined);
    setSetting(db, 'business_mode', 'turismo');
    assert.equal((await list()).Ana.due_today, undefined, 'en turismo la lista no cambia');
  } finally {
    server.close();
  }
});
