'use strict';

/* Estadísticas: planilla para Excel con los movimientos de plata del período. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');

test('movimientos: cobros, devoluciones, gastos y taller del período con sus totales; sólo administrador y contabilidad', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    const today = new Date().toISOString().slice(0, 10);
    const r = app.reserve();
    assert.equal((await call('POST', `/api/reservations/${r.id}/payments`, { kind: 'pago', method: 'tarjeta', amount: 300 })).status, 200);
    assert.equal((await call('POST', `/api/reservations/${r.id}/payments`, { kind: 'devolucion', method: 'efectivo', amount: 50 })).status, 200);
    assert.equal((await call('POST', '/api/expenses', { vehicle_id: 1, date: today, kind: 'combustible', description: 'Tanque lleno', amount: 70.5 })).status, 201);
    assert.equal((await call('POST', '/api/expenses', { date: '2020-01-10', kind: 'otro', description: 'De otro período', amount: 999 })).status, 201);
    app.db.prepare("INSERT INTO maintenance (vehicle_id, kind, description, start_date, cost) VALUES (1, 'frenos', 'Cambio de frenos', ?, 180)").run(today);

    // Un día antes y uno después: el cobro se guarda en hora universal y la fecha de la planilla es la de la agencia.
    const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
    const range = `from=${day(-1)}&to=${day(1)}`;
    const csv = (await call('GET', `/api/stats/movements?${range}`)).data;
    assert.match(csv, /Fecha,Movimiento,Detalle,Auto,Forma de pago,Entra,Sale/);
    assert.match(csv, /,Cobro,[^\r\n]*,tarjeta,300,\r\n/);
    assert.match(csv, /,Devolución,[^\r\n]*,efectivo,,50\r\n/);
    assert.match(csv, /,Gasto · Combustible,Tanque lleno,[^,]+,,,70\.5\r\n/);
    assert.match(csv, /,Taller,Cambio de frenos,[^,]+,,,180\r\n/);
    assert.ok(!csv.includes('De otro período'));
    assert.match(csv, /,Totales,300,300\.5\r\n,,,,Resultado,-0\.5,\r\n$/);
    assert.match((await call('GET', `/api/stats/movements?${range}&sep=;`)).data, /;Totales;"300,00";"300,50"/);
    const operador = await app.as('operador');
    assert.equal((await operador('GET', `/api/stats/movements?${range}`)).status, 403);
  } finally {
    app.close();
  }
});
