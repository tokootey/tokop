'use strict';

/* Revisión 3: fallos de cálculo en estadísticas, devoluciones al cancelar y la libreta del dueño. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { start } = require('./etapa2-helper');
const { fmtLocal, nowLocal } = require('../src/util');
const { refundFor } = require('../src/refunds');
const { ownerBook, addMonths } = require('../src/owner-book');

test('estadísticas: lo cobrado por fecha de pago corta el día con el reloj de la agencia, como la caja', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    const r = app.reserve({ status: 'pendiente' });
    assert.equal((await call('PUT', '/api/settings', { timezone: 'Asia/Tokyo' })).status, 200);
    // Un cobro a las 16:00 de hora universal: en Tokio ya es la 01:00 del día 11.
    app.db.prepare("INSERT INTO payments (reservation_id, kind, method, amount, created_at) VALUES (?, 'pago', 'efectivo', 40, '2026-01-10 16:00:00')").run(r.id);
    const income = async (day) => (await call('GET', `/api/stats?from=${day}&to=${day}`)).data.cash.income;
    assert.equal((await call('GET', '/api/cash?date=2026-01-11')).data.total, 40, 'la caja lo tiene el 11');
    assert.equal(await income('2026-01-11'), 40);
    assert.equal(await income('2026-01-10'), 0);
  } finally {
    app.close();
  }
});

test('estadísticas: el seguro del mes ya está restado aunque nadie haya abierto Gastos ni el Panel', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    app.db.prepare('UPDATE vehicles SET insurance_cost = 100 WHERE id = 1').run();
    const month = nowLocal().slice(0, 7);
    const first = (await call('GET', '/api/stats')).data;
    assert.equal(first.from.slice(0, 7), month);
    assert.equal(first.totals.expenses, 100);
    assert.equal(first.cash.expenses, 100);
    // Y no cambia después de bajar la planilla de movimientos.
    await call('GET', '/api/stats/movements');
    assert.equal((await call('GET', '/api/stats')).data.totals.expenses, 100);
  } finally {
    app.close();
  }
});

test('devolución al cancelar: 71 h 58 min antes no llega a las 72 h, y el medio centavo redondea para arriba', () => {
  const S = { refund_full_hours: '72', refund_partial_hours: '24', refund_partial_pct: '50' };
  const NOW = new Date(2027, 0, 10, 12, 0);
  const pickupIn = (minutes, paid = 1000) => ({ pickup_at: fmtLocal(new Date(NOW.getTime() + minutes * 60000)), balance: { paid }, total: 300, days: 3 });
  assert.equal(refundFor(pickupIn(72 * 60 - 2), S, NOW).percent, 50);
  assert.equal(refundFor(pickupIn(72 * 60), S, NOW).percent, 100);
  assert.equal(refundFor(pickupIn(24 * 60 - 2), S, NOW).percent, 0);
  // Con cargo de 1 día: 2 minutos menos que las 48 h ya cobra el día.
  assert.equal(refundFor(pickupIn(48 * 60 - 2), { ...S, cancel_day_fee_hours: '48' }, NOW).amount, 900);
  // 50 % de 1,15 = 0,575 → 0,58.
  assert.equal(refundFor(pickupIn(48 * 60, 1.15), S, NOW).amount, 0.58);
});

const registry = () => {
  const reg = new DatabaseSync(':memory:');
  reg.exec("CREATE TABLE companies (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1); INSERT INTO companies (id, name) VALUES (1, 'Andes Rent')");
  return ownerBook(reg);
};

test('libreta del dueño: una fecha que no existe (31 de febrero) no se guarda', () => {
  const book = registry();
  assert.throws(() => book.addExpense({ paid_on: '2026-02-31', concept: 'Servidor', amount: 10, currency: 'USD' }), /fecha no es válida/);
  assert.throws(() => book.addReminder({ title: 'Dominio', due_date: '2026-04-31' }), /fecha no es válida/);
  assert.throws(() => book.updateCompany(1, { next_charge: '2026-02-30' }), /fecha no es válida/);
  assert.equal(book.addReminder({ title: 'Bisiesto', due_date: '2028-02-29' }).due_date, '2028-02-29');
});

test('libreta del dueño: cobrar un abono sin fecha cargada parte del día de hoy del servidor, no del de hora universal', (t) => {
  const book = registry();
  // Una hora en que la fecha de acá y la universal no coinciden (si el servidor está en hora universal, no hay diferencia que probar).
  const d = new Date();
  const west = d.getTimezoneOffset() > 0;
  const moment = new Date(d.getFullYear(), d.getMonth(), d.getDate(), west ? 23 : 0, 30);
  t.mock.timers.enable({ apis: ['Date'], now: moment });
  assert.equal(book.payCompany(1).next_charge, addMonths(fmtLocal(moment).slice(0, 10), 1));
});
