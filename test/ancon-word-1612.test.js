'use strict';

/* Ancon, 16/12 (lista de Fernando en FLOTTY.docx). Cada ajuste viene apagado: las demás agencias siguen igual. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');
const R = require('../src/reservations');
const delivery = require('../src/delivery');
const { setSetting } = require('../src/db');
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
