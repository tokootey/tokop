'use strict';

/* Modo choferes: el link de pagos sale solo a la hora del turno, con lo que debe hasta hoy, y después de cada pago llega el saldo. */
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

/** Alquiler de una semana a 50.000 por día que arrancó ayer: debe 2 días hasta hoy y 7 en total. */
function setup(shift = 'manana') {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', callbell_token: 'tok', paylink_auto: '1', company_name: 'Rental Prueba' })) setSetting(db, k, v);
  const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate, weekly_rate, deposit) VALUES ('APP', 'Auto para apps', 50000, 300000, 0)").run().lastInsertRowid);
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km) VALUES ('AB123CD', ?, 50000)").run(cat).lastInsertRowid);
  const customer = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry, license_class) VALUES ('Juan Chofer', '1', '+54 9 11 5555 0000', 'c@ejemplo.com', 'Calle 1', '1990-01-01', '123', '2099-01-01', 'D1')").run().lastInsertRowid,
  );
  const start = dayStart(1);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: C.addPeriod(C.addPeriod(start, 'semana'), 'dia').slice(0, 10) + start.slice(10), status: 'confirmada', day_rate: 50000, shift });
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  return { db, id: r.id };
}
const fakeCallbell = () => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return { ok: true, status: 200, json: async () => ({ message: { uuid: 'm1' } }) };
  };
  return { calls, restore: () => (global.fetch = original) };
};
const agency = { address: 'https://rental.flotyapp.com.ar', slug: 'rental' };

test('link de pagos: muestra lo que debe hasta hoy aparte del total de la semana', () => {
  const { db, id } = setup();
  const r = R.getReservation(db, id);
  assert.ok(r.balance.pending > 100000, 'la semana se carga por adelantado');
  assert.equal(P.dueToday(r, `${today}T19:40`), 100000, 'ayer y hoy');
  assert.equal(P.view(db, P.link(db, id).pay_token).due_today, 100000);
  // La agencia cobra lo mismo: en Cobrar y en "Choferes que deben" va lo adeudado hasta hoy, no la semana (César, 30/12).
  assert.equal(r.balance.due_today, 100000);
  assert.equal(C.dashboardChoferes(db, R.getReservation, today).owing[0].pending, 100000);
  // El resumen en PDF (pedido de César, 24/12) lista las jornadas que ya se deben: con los pagos, da ese mismo saldo.
  R.addPayment(db, id, { amount: 30000, method: 'efectivo' }, 1);
  const v = P.view(db, P.link(db, id).pay_token);
  const g = R.getReservation(db, id);
  const owed = g.periods.filter((p) => v.due_periods.includes(p.n)).reduce((n, p) => n + p.amount, 0) + g.charges.filter((c) => !C.isCredit(c)).reduce((n, c) => n + c.amount, 0);
  const paid = g.balance.paid - g.charges.filter(C.isCredit).reduce((n, c) => n + c.amount, 0);
  assert.deepEqual([v.due_periods, owed - paid, v.due_today], [[1, 2], 70000, 70000]);
});

test('resumen en PDF: con el alquiler terminado la agencia sigue viendo la cuenta, y el link del chofer se apaga', () => {
  const { db, id } = setup();
  const token = P.link(db, id).pay_token;
  R.checkin(db, id, { in_km: 50100, in_fuel: 8 }, 1);
  assert.equal(R.getReservation(db, id).status, 'finalizada');
  const v = P.status(db, id);
  assert.ok(v.due_periods.length > 0 && v.pending === R.getReservation(db, id).balance.pending);
  assert.throws(() => P.view(db, token), /ya no está disponible/);
});

test('link automático: sale a la hora del turno, una vez por día, con el saldo y el link', async () => {
  const { db, id } = setup();
  const wa = fakeCallbell();
  try {
    assert.equal(await L.sendDue(db, agency, `${today}T12:00`), 0, 'antes de las 19:30 no sale');
    assert.equal(await L.sendDue(db, agency, `${today}T19:40`), 1);
    assert.equal(await L.sendDue(db, agency, `${today}T19:50`), 0, 'una sola vez por día');
    const text = wa.calls[0].content.text;
    assert.match(text, /^Hola Juan!/);
    assert.match(text, /Debés hasta hoy: .*100\.000/);
    assert.match(text, /Con lo que falta de la semana: /);
    assert.ok(text.includes(`https://rental.flotyapp.com.ar/pagos/${P.link(db, id).pay_token}?empresa=rental`));
    assert.equal(wa.calls[0].to, '+5491155550000');
  } finally {
    wa.restore();
  }
});

test('link automático: el turno noche tiene su hora, y apagado o sin WhatsApp no sale', async () => {
  const wa = fakeCallbell();
  try {
    const noche = setup('noche');
    assert.equal(await L.sendDue(noche.db, agency, `${today}T19:40`), 0);
    assert.equal(await L.sendDue(noche.db, agency, `${today}T10:05`), 1);
    const off = setup();
    setSetting(off.db, 'paylink_auto', '0');
    assert.equal(await L.sendDue(off.db, agency, `${today}T19:40`), 0);
    const sinWa = setup();
    setSetting(sinWa.db, 'callbell_token', '');
    assert.equal(await L.sendDue(sinWa.db, agency, `${today}T19:40`), 0);
  } finally {
    wa.restore();
  }
});

test('después de un pago le llega el saldo que le queda', async () => {
  const { db, id } = setup();
  const wa = fakeCallbell();
  try {
    R.addPayment(db, id, { kind: 'pago', amount: 50000, method: 'efectivo' }, 1);
    assert.equal(await L.afterPayment(db, id, 50000, `${today}T19:40`), true);
    assert.match(wa.calls[0].content.text, /Recibimos tu pago de .*50\.000.*\nDebés hasta hoy: .*50\.000/);
  } finally {
    wa.restore();
  }
});

test('WhatsApp de Meta: con plantilla de cobro manda nombre y estado de cuenta en dos variables', async () => {
  const { db, id } = setup();
  for (const [k, v] of Object.entries({ callbell_token: '', wa_phone_id: '123456', wa_token: 't', wa_template: 'aviso', wa_template_cobro: 'estado_cuenta', wa_template_lang: 'es_AR' })) setSetting(db, k, v);
  const wa = fakeCallbell();
  try {
    assert.equal(await L.sendDue(db, agency, `${today}T19:40`), 1);
    const t = wa.calls[0].template;
    assert.equal(t.name, 'estado_cuenta');
    assert.equal(t.language.code, 'es_AR');
    const [name, account] = t.components[0].parameters.map((p) => p.text);
    assert.equal(name, 'Juan');
    assert.match(account, /^Debés hasta hoy: .*100\.000.* · Pagá y subí el comprobante acá: https:\/\/rental\.flotyapp\.com\.ar\/pagos\//);
    assert.ok(!/\n/.test(account), 'Meta no acepta saltos de línea en variables');
    assert.equal(await L.afterPayment(db, id, 50000, `${today}T20:00`), true);
    assert.match(wa.calls[1].template.components[0].parameters[1].text, /^Recibimos tu pago de .*50\.000/);
    // Sin plantilla de cobro, sigue saliendo por la de siempre con una sola variable.
    setSetting(db, 'wa_template_cobro', '');
    await L.afterPayment(db, id, 1000, `${today}T20:05`);
    assert.equal(wa.calls[2].template.name, 'aviso');
    assert.equal(wa.calls[2].template.components[0].parameters.length, 1);
  } finally {
    wa.restore();
  }
});
