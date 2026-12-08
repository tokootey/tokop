'use strict';

/* "Autos por sucursal" (ajuste fleet_by_branch): cada usuario sólo ve, asigna y entrega autos de su sucursal; sin sucursal, todos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('autos por sucursal: apagado no cambia nada; prendido manda la sucursal del usuario, no el lugar de retiro', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin'); // sin sucursal
    const oper = await app.as('operador');
    app.db.prepare("UPDATE users SET branch_id = 1 WHERE email = 'operador@prueba.local'").run(); // Tocumen: ahí está AA0001; AA0002 está en Centro
    const free = async (call, q) => (await call('GET', q)).data.map((v) => v.plate);
    const range = `/api/available-vehicles?pickup_at=${encodeURIComponent(at(10))}&return_at=${encodeURIComponent(at(12))}&category_id=1`;
    // El retiro es en la otra sucursal (como un aeropuerto sin autos propios): no tiene que importar.
    const r = app.reserve({ vehicle_id: null, pickup_branch_id: 2, return_branch_id: 2, pickup_at: at(10), return_at: at(12) });

    // Apagado (como siempre): el operador ve y asigna los autos de las dos sucursales.
    assert.deepEqual(await free(oper, range), ['AA0001', 'AA0002']);
    assert.equal((await oper('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 })).status, 200);
    await oper('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: null });

    assert.equal((await admin('PUT', '/api/settings', { fleet_by_branch: 1 })).status, 200);

    // El operador ve sólo los de su sucursal; el administrador sin sucursal, todos.
    assert.deepEqual(await free(oper, range), ['AA0001']);
    assert.deepEqual(await free(oper, `/api/reservations/${r.id}/available-vehicles`), ['AA0001']);
    assert.deepEqual(await free(admin, range), ['AA0001', 'AA0002']);
    assert.deepEqual(await free(admin, `/api/reservations/${r.id}/available-vehicles`), ['AA0001', 'AA0002']);

    // Aunque el operador mande el auto de la otra sucursal, el servidor lo rechaza: al asignar, al crear y al entregar.
    const wrong = await oper('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 });
    assert.equal(wrong.status, 409);
    assert.match(wrong.data.error, /AA0002 está en otra sucursal \(Centro\)/);
    const made = await oper('POST', '/api/reservations', { customer_id: r.customer_id, category_id: 1, vehicle_id: 2, pickup_branch_id: 2, return_branch_id: 2, pickup_at: at(20), return_at: at(22) });
    assert.equal(made.status, 409);
    assert.match(made.data.error, /otra sucursal/);
    const out = await oper('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id: 2, out_at: at(10) });
    assert.equal(out.status, 409);
    assert.match(out.data.error, /otra sucursal/);

    // El de su sucursal entra aunque el retiro sea en otro lado, y la reserva se sigue editando si el auto se mueve.
    assert.equal((await oper('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 1 })).status, 200);
    app.db.prepare('UPDATE vehicles SET branch_id = 2 WHERE id = 1').run();
    assert.equal((await oper('PUT', `/api/reservations/${r.id}`, { notes: 'Llega en el vuelo de la tarde' })).status, 200);
    // El administrador sin sucursal asigna cualquiera.
    assert.equal((await admin('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 })).status, 200);
  } finally {
    app.close();
  }
});
