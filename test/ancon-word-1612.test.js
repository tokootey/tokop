'use strict';

/* Ancon, 16/12 (lista de Fernando en FLOTTY.docx). Cada ajuste viene apagado: las demás agencias siguen igual. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');
const R = require('../src/reservations');
const delivery = require('../src/delivery');
const { setSetting } = require('../src/db');
const { cashDay } = require('../src/cash');
const { nowLocal } = require('../src/util');

const withApp = (name, fn) =>
  test(name, async () => {
    const app = await start();
    try {
      await fn(app);
    } finally {
      await app.close();
    }
  });

withApp('el buscador de la reserva nueva no encuentra por teléfono', async (app) => {
  const op = await app.as('operador');
  const ana = (await op('POST', '/api/customers', { full_name: 'Ana Prueba', doc_number: '8-999-7777', phone: '+507 6000 1111' })).data;
  const ids = async (q, by = '&by=full_name,doc_number') => (await op('GET', `/api/customers?q=${encodeURIComponent(q)}${by}`)).data.map((c) => c.id);
  assert.deepEqual(await ids('ana'), [ana.id]);
  assert.deepEqual(await ids('89997777'), [ana.id], 'el documento, también sin guiones');
  assert.deepEqual(await ids('6000 1111'), []);
  assert.deepEqual(await ids('6000 1111', ''), [ana.id], 'la pantalla Clientes sigue buscando por teléfono');
  assert.deepEqual(await ids('6000 1111', '&by=otra'), [ana.id], 'un campo que no existe se ignora');
});

withApp('staff_void: el operador anula un pago del día con motivo', async (app) => {
  const [op, cont] = [await app.as('operador'), await app.as('contable')];
  setSetting(app.db, 'payment_tools', '1');
  const r = app.reserve();
  const pay = (await op('POST', `/api/reservations/${r.id}/payments`, { kind: 'pago', method: 'efectivo', amount: 20 })).data.payments[0];
  const url = `/api/reservations/${r.id}/payments/${pay.id}/void`;
  assert.equal((await op('POST', url, { reason: 'mal cargado' })).status, 403, 'apagado: sólo el administrador');
  setSetting(app.db, 'staff_void', '1');
  assert.equal((await cont('POST', url, { reason: 'mal cargado' })).status, 403, 'contabilidad sigue siendo de consulta');
  assert.equal((await op('POST', url, {})).status, 400, 'pide el motivo');
  const v = await op('POST', url, { reason: 'mal cargado' });
  assert.equal(v.status, 200);
  assert.equal(v.data.payments.length, 0);
  assert.equal(v.data.voided_payments[0].reason, 'mal cargado');
  assert.equal(v.data.voided_payments[0].voided_by_name, 'operador');
});

withApp('billing_admin: las facturas del mes las ve sólo el administrador', async (app) => {
  const [admin, op] = [await app.as('admin'), await app.as('operador')];
  assert.equal((await op('GET', '/api/closed-contracts')).status, 200);
  setSetting(app.db, 'billing_admin', '1');
  assert.equal((await op('GET', '/api/closed-contracts')).status, 403);
  assert.equal((await admin('GET', '/api/closed-contracts')).status, 200);
});

withApp('return_now: la devolución queda con la fecha en que entra el auto', async (app) => {
  const close = (r) => R.checkin(app.db, r.id, { in_at: at(-1), in_km: 1100, in_fuel: 8 }, 1).contract.in_at;
  const old = app.rent({ pickup_at: at(-2), out_at: at(-2) });
  assert.equal(close(old), at(-1), 'apagado: vale la fecha escrita');
  setSetting(app.db, 'return_now', '1');
  const r = app.rent({ vehicle_id: 2, pickup_at: at(-2), out_at: at(-2) });
  const before = nowLocal();
  const inAt = R.checkin(app.db, r.id, { in_at: at(-1), in_km: 2100, in_fuel: 8 }, 1).contract.in_at;
  assert.ok(inAt >= before && inAt <= nowLocal(), `quedó ${inAt}`);
});

withApp('si el cliente no maneja, el link de datos no le pide la licencia', async (app) => {
  const r = app.reserve();
  app.db.prepare('UPDATE customers SET license_number = NULL, license_expiry = NULL WHERE id = ?').run(r.customer_id);
  const token = delivery.docsLink(app.db, r.id).docs_token;
  assert.deepEqual(delivery.viewDocs(app.db, token).missing, ['license_number', 'license_expiry']);
  R.setParties(app.db, r.id, { customer_no_drive: 1, drivers: [{ full_name: 'Otro Conductor', license_expiry: '2035-01-01' }] }, 1);
  const d = delivery.viewDocs(app.db, token);
  assert.equal(d.no_drive, true);
  assert.deepEqual(d.missing, []);
  app.db.prepare("INSERT INTO customer_files (customer_id, kind, mime, size, path) VALUES (?, 'dni_frente', 'image/jpeg', 1, 'x')").run(r.customer_id);
  assert.deepEqual(delivery.saveDocs(app.db, token, {}), { ok: true });
});

const kinds = (r) => r.payments.map((p) => [p.kind, p.method, p.amount, p.checkin]);
const cash = (app) => cashDay(app.db, nowLocal().slice(0, 10)).rows.map((p) => [p.kind, p.method, p.amount]);

withApp('split_payments: primero el alquiler, lo que sobra es garantía, y el check-in no entra en la caja', async (app) => {
  for (const k of ['payment_tools', 'split_payments']) setSetting(app.db, k, '1');
  const r = app.reserve(); // 3 días a 50
  const pay = (over) => R.addPayment(app.db, r.id, { kind: 'pago', method: 'yappy', ...over }, 1);
  assert.deepEqual(kinds(pay({ amount: 100 })), [['pago', 'yappy', 100, null]], 'una seña no deja garantía');
  const x = pay({ amount: r.total + 50 });
  assert.deepEqual([x.balance.pending, x.balance.deposit_held, x.balance.deposit_checkin], [0, 150, 0]);
  const y = pay({ amount: 300, method: 'tarjeta', checkin: '1' });
  assert.deepEqual([y.balance.paid, y.balance.deposit_held, y.balance.deposit_checkin], [r.total, 450, 300]);
  assert.deepEqual(cash(app), [['pago', 'yappy', 100], ['pago', 'yappy', r.total - 100], ['garantia', 'yappy', 150]]);
  assert.throws(() => R.chargeDeposit(app.db, r.id, { concept: 'Daños', amount: 200 }, 1), /no alcanza/, 'el check-in no es plata para descontar');
  // Se devuelven: sale de la caja sólo la garantía cobrada.
  assert.throws(() => pay({ kind: 'devolucion_garantia', amount: 301, checkin: '1' }), /check-in retenido/);
  pay({ kind: 'devolucion_garantia', method: 'tarjeta', amount: 300, checkin: '1' });
  const z = pay({ kind: 'devolucion_garantia', amount: 150 });
  assert.deepEqual([z.balance.deposit_held, z.balance.deposit_checkin], [0, 0]);
  assert.deepEqual(cash(app).at(-1), ['devolucion_garantia', 'yappy', -150]);
  assert.equal(cash(app).length, 4);
});

withApp('split_payments: las garantías de antes no cambian la caja; apagado, todo igual', async (app) => {
  setSetting(app.db, 'payment_tools', '1');
  const r = app.reserve();
  const pay = (over) => R.addPayment(app.db, r.id, { method: 'yappy', ...over }, 1);
  assert.deepEqual(kinds(pay({ kind: 'pago', amount: r.total + 50, checkin: '1' })), [['pago', 'yappy', r.total + 50, null]]);
  pay({ kind: 'garantia', amount: 80 });
  setSetting(app.db, 'split_payments', '1');
  pay({ kind: 'devolucion_garantia', amount: 80 });
  assert.deepEqual(cash(app), [['pago', 'yappy', r.total + 50]]);
});

withApp('contract_fixes: corrige la tarifa del contrato abierto y la respeta al extender', async (app) => {
  const op = await app.as('operador');
  const r = app.rent(); // 3 días a 50
  const rate = (b) => op('POST', `/api/reservations/${r.id}/rate`, b);
  assert.equal((await rate({ rate: 40 })).status, 403);
  setSetting(app.db, 'contract_fixes', '1');
  app.db.prepare("INSERT INTO promotions (name, category_id, start_date, end_date, promo_rate, active, min_days) VALUES ('P', 1, '2020-01-01', '2090-01-01', 10, 1, 1)").run();
  assert.equal((await rate({})).status, 400);
  assert.equal((await rate({ rate: 40, total: 100 })).status, 400);
  assert.equal((await rate({ rate: 0 })).status, 400);
  const perDay = r.total / 3 / 50; // con el impuesto, si lo hay
  const x = (await rate({ rate: 40 })).data;
  assert.equal(x.total, Math.round(120 * perDay * 100) / 100);
  assert.equal(x.pricing.per_day, 40);
  assert.equal(R.extendReservation(app.db, r.id, { return_at: at(4, 8) }, 1).total, Math.round(160 * perDay * 100) / 100);
  const y = (await rate({ total: 111 })).data;
  assert.deepEqual([y.total, y.pricing.source, y.balance.due], [111, 'acordado', 111]);
  const other = app.reserve({ vehicle_id: 2 });
  assert.equal((await op('POST', `/api/reservations/${other.id}/rate`, { rate: 40 })).status, 409, 'sin entregar se modifica como siempre');
});

withApp('contract_fixes: el administrador corrige o quita un cargo de la devolución hasta el cierre', async (app) => {
  const [admin, op] = [await app.as('admin'), await app.as('operador')];
  for (const k of ['contract_fixes', 'pro_features']) setSetting(app.db, k, '1');
  const r = app.rent();
  let x = R.checkin(app.db, r.id, { in_km: 1010, in_fuel: 8, damage_charge: 100, other_charges: [{ concept: 'Lavado', amount: 20 }] }, 1);
  assert.equal(x.contract.closed_at, null);
  const at0 = x.contract.charges.lines.findIndex((l) => l.concept === 'Daños');
  const put = (who, i, b) => who('PUT', `/api/reservations/${r.id}/return-charges/${i}`, b);
  assert.equal((await put(op, at0, { concept: 'Daños', amount: 60 })).status, 403);
  x = (await put(admin, at0, { concept: 'Daños', amount: 60 })).data;
  assert.equal(x.contract.final_total, r.total + 80);
  assert.equal((await put(admin, at0, { concept: 'Lavado', amount: 0 })).status, 404, 'no toca otro renglón');
  assert.equal((await put(admin, at0, { concept: 'Daños' })).status, 400, 'sin importe no se borra');
  x = (await put(admin, at0, { concept: 'Daños', amount: 0 })).data;
  assert.deepEqual([x.contract.charges.lines.map((l) => l.concept), x.contract.charges.total, x.balance.due], [['Lavado'], 20, r.total + 20]);
  R.addPayment(app.db, r.id, { amount: r.total + 20 }, 1);
  R.closeContract(app.db, r.id, 1);
  assert.equal((await put(admin, 0, { concept: 'Lavado', amount: 5 })).status, 409);
});

withApp('total generado por el cliente: sólo lo alquilado, con sus cargos', async (app) => {
  const op = await app.as('operador');
  const r = app.rent();
  R.checkin(app.db, r.id, { in_km: 1010, in_fuel: 8, damage_charge: 100 }, 1);
  app.reserve({ vehicle_id: 2, customer_id: r.customer_id });
  assert.deepEqual((await op('GET', `/api/customers/${r.customer_id}/total`)).data, { rentals: 1, total: r.total + 100 });
  const aux = await app.as('auxiliar');
  assert.equal((await aux('GET', `/api/customers/${r.customer_id}/total`)).status, 403);
});
