'use strict';

/* Ancon (pedido 12 del Word): el agente que vendió la cobertura que se cobra aparte, y cuántas vendió cada uno por mes. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('agente de la cobertura: se guarda en la reserva y suma en el resumen del mes', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const oper = await app.as('operador');
    const seguro = async (body) => (await admin('POST', '/api/extras', { kind: 'seguro', charge_type: 'dia', ...body })).data.id;
    const basico = await seguro({ name: 'Básico', price: 0 });
    const full = await seguro({ name: 'Super full', price: 10 });

    // La lista para elegir: admin y operador, sin el auxiliar.
    await app.as('auxiliar');
    const agents = (await oper('GET', '/api/agents')).data;
    assert.ok(agents.some((a) => a.name === 'operador') && !agents.some((a) => a.name === 'auxiliar'));
    const vende = agents.find((a) => a.name === 'operador').id;

    const a = app.reserve({ extras: [{ extra_id: full, quantity: 1 }], insurance_agent_id: vende });
    const b = app.reserve({ vehicle_id: 2, extras: [{ extra_id: basico, quantity: 1 }], insurance_agent_id: vende }); // sin cargo: no cuenta
    assert.equal(app.db.prepare('SELECT insurance_agent_id FROM reservations WHERE id = ?').get(a.id).insurance_agent_id, vende);

    const month = at(0, 8).slice(0, 7);
    const sales = async () => (await admin('GET', `/api/users/coverage-sales?month=${month}`)).data.agents;
    assert.deepEqual(await sales(), [{ id: vende, name: 'operador', count: 1, amount: 30 }]);

    // Al modificar la reserva se cambia o se saca; las canceladas no cuentan; el operador no ve el resumen.
    assert.equal((await oper('PUT', `/api/reservations/${b.id}`, { extras: [{ extra_id: full, quantity: 1 }] })).status, 200);
    assert.equal((await sales())[0].count, 2);
    assert.equal((await oper('PUT', `/api/reservations/${a.id}`, { insurance_agent_id: null })).status, 200);
    assert.equal((await sales())[0].count, 1);
    assert.equal((await oper('PUT', `/api/reservations/${b.id}`, { insurance_agent_id: 999 })).status, 400);
    assert.equal((await oper('GET', `/api/users/coverage-sales?month=${month}`)).status, 403);
  } finally {
    app.close();
  }
});
