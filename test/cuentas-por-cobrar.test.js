'use strict';

/* "Cuentas por cobrar" (ajuste receivables): el administrador cierra un contrato con saldo, y el saldo queda en un listado hasta que se cobra. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('cuentas por cobrar: cierre con saldo sólo del administrador, listado, pago parcial y planilla', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const oper = await app.as('operador');
    const contable = await app.as('contable');
    assert.equal((await admin('PUT', '/api/settings', { strict_contract: 1 })).status, 200);
    const r = app.rent(); // nadie pagó: vuelve con todo el alquiler sin cobrar
    const back = await admin('POST', `/api/reservations/${r.id}/checkin`, { in_km: 1100, in_fuel: 8, in_at: at(3, 8) });
    assert.equal(back.status, 200);
    assert.equal(back.data.contract.closed_at, null);
    const owed = back.data.balance.pending;
    assert.ok(owed > 0);
    const close = (call) => call('POST', `/api/reservations/${r.id}/close-contract`, { with_debt: true });

    // Apagado: como siempre, con saldo no cierra nadie y la pantalla no existe.
    assert.equal((await close(admin)).status, 409);
    assert.equal((await admin('GET', '/api/receivables')).status, 403);

    assert.equal((await admin('PUT', '/api/settings', { receivables: 1 })).status, 200);

    // Pendiente de cierre ya figura en el listado, con el mismo saldo que la reserva. Operador no lo ve; contable sí.
    const list = async (call = admin) => (await call('GET', '/api/receivables')).data;
    assert.deepEqual((await list()).rows.map((x) => [x.id, x.pending, Boolean(x.closed_at)]), [[r.id, owed, false]]);
    assert.equal((await oper('GET', '/api/receivables')).status, 403);
    assert.equal((await list(contable)).pending, owed);

    // Cerrar con saldo: el operador no; el administrador sin pedirlo tampoco; pidiéndolo, sí.
    assert.equal((await close(oper)).status, 409);
    assert.equal((await admin('POST', `/api/reservations/${r.id}/close-contract`)).status, 409);
    const closed = await close(admin);
    assert.equal(closed.status, 200);
    assert.ok(closed.data.contract.closed_at);
    assert.equal((await list()).rows[0].closed_at, closed.data.contract.closed_at);

    // Pago parcial sobre el contrato cerrado: baja el saldo. La planilla lo trae.
    assert.equal((await oper('POST', `/api/reservations/${r.id}/payments`, { amount: 50, method: 'efectivo' })).status, 200);
    assert.equal((await list()).pending, Math.round((owed - 50) * 100) / 100);
    const csv = (await admin('GET', '/api/receivables?format=csv&sep=;')).data;
    assert.match(csv, /Saldo/);
    assert.match(csv, new RegExp((owed - 50).toFixed(2).replace('.', ',')));

    // Pagado el resto, sale del listado.
    assert.equal((await oper('POST', `/api/reservations/${r.id}/payments`, { amount: owed - 50, method: 'efectivo' })).status, 200);
    assert.deepEqual(await list(), { rows: [], pending: 0 });
  } finally {
    app.close();
  }
});
