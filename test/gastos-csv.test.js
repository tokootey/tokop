'use strict';

/* Gastos de los autos: planilla para Excel de un mes o de todo. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');

test('gastos: la planilla trae los del mes pedido con su total, y con ";" el importe va con coma', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    for (const g of [
      { vehicle_id: 1, date: '2026-11-05', kind: 'combustible', description: 'Tanque lleno', amount: 70.5 },
      { date: '2026-11-20', kind: 'lavado', description: 'Lavado de flota', amount: 60 },
      { date: '2026-10-31', kind: 'otro', description: 'De otro mes', amount: 999 },
    ]) assert.equal((await call('POST', '/api/expenses', g)).status, 201);
    const nov = (await call('GET', '/api/expenses?format=csv&month=2026-11')).data;
    assert.match(nov, /Fecha,Auto,Tipo,Detalle,Importe/);
    assert.match(nov, /05\/11\/2026,[^,]+,Combustible,Tanque lleno,70\.5/);
    assert.match(nov, /20\/11\/2026,General,Lavado,Lavado de flota,60/);
    assert.match(nov, /,Total,130\.5\r\n$/);
    assert.ok(!nov.includes('De otro mes'));
    assert.match((await call('GET', '/api/expenses?format=csv&month=2026-11&sep=;')).data, /;Total;"130,50"/);
    assert.match((await call('GET', '/api/expenses?format=csv')).data, /De otro mes/);
    // Sin format=csv sigue devolviendo la lista de siempre.
    assert.ok(Array.isArray((await call('GET', '/api/expenses')).data));
  } finally {
    app.close();
  }
});
