'use strict';

/* Ajuste driver_charges (Ancon, 26/11): al quitar un conductor adicional se va su cargo, y un administrador corrige los cargos hasta el cierre. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('conductor adicional: quitarlo saca su cargo sólo con el ajuste prendido, y el cargo se corrige hasta el cierre', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const operador = await app.as('operador');
    const r = app.reserve();
    const url = `/api/reservations/${r.id}`;
    const charges = async () => (await admin('GET', url)).data.charges.map((c) => [c.description, c.amount]);
    const add = (name) => admin('POST', `${url}/drivers`, { full_name: name, amount: 30 });
    const keep = (...names) => admin('POST', `${url}/parties`, { drivers: names.map((n) => ({ full_name: n })) });

    await add('Ana Gil');
    await add('Luis Paz');
    // Apagado (como está hoy): el conductor se va y el cargo queda.
    await keep('Ana Gil');
    assert.deepEqual(await charges(), [['Conductor adicional: Ana Gil', 30], ['Conductor adicional: Luis Paz', 30]]);
    assert.equal((await admin('PUT', `${url}/charges/1`, { amount: 10 })).status, 404, 'apagado, no se corrige');

    setSetting(app.db, 'driver_charges', '1');
    await add('Eva Ríos');
    await keep('Ana Gil'); // se va Eva: se va su cargo; el de Luis (quitado antes de prender) y el de Ana quedan
    assert.deepEqual(await charges(), [['Conductor adicional: Ana Gil', 30], ['Conductor adicional: Luis Paz', 30]]);

    // Corregir: sólo administradores, con importe válido, y hasta que el contrato se cierra.
    const id = (await admin('GET', url)).data.charges[0].id;
    assert.equal((await operador('PUT', `${url}/charges/${id}`, { amount: 10 })).status, 403);
    assert.equal((await admin('PUT', `${url}/charges/${id}`, { amount: 0 })).status, 400);
    assert.equal((await admin('PUT', `${url}/charges/${id}`, { amount: 12.5, description: 'Conductor adicional: 1 día' })).status, 200);
    assert.deepEqual((await charges())[0], ['Conductor adicional: 1 día', 12.5]);
    app.db.prepare("INSERT INTO contracts (reservation_id, number, out_at, closed_at) VALUES (?, 'C-1', '2030-01-01T10:00', '2030-01-02T10:00')").run(r.id);
    assert.equal((await admin('PUT', `${url}/charges/${id}`, { amount: 5 })).status, 409);
  } finally {
    app.close();
  }
});
