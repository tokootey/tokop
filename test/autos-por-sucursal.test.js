'use strict';

/* "Autos por sucursal" (ajuste fleet_by_branch): a una reserva sólo se le asigna y entrega un auto que esté en su sucursal de retiro. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('autos por sucursal: apagado no cambia nada; prendido filtra la lista y rechaza el auto de otra sucursal', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    const free = async (q) => (await call('GET', q)).data.map((v) => v.plate);
    const range = `pickup_at=${encodeURIComponent(at(10))}&return_at=${encodeURIComponent(at(12))}&category_id=1`;

    // Apagado (como siempre): se ven y se asignan los autos de las dos sucursales.
    assert.deepEqual(await free(`/api/available-vehicles?${range}&branch_id=1`), ['AA0001', 'AA0002']);
    const r = app.reserve({ vehicle_id: null, pickup_at: at(10), return_at: at(12) });
    assert.equal((await call('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 })).status, 200);
    await call('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: null });

    assert.equal((await call('PUT', '/api/settings', { fleet_by_branch: 1 })).status, 200);

    // La lista trae sólo los de la sucursal de retiro (Tocumen = 1; AA0002 está en Centro).
    assert.deepEqual(await free(`/api/available-vehicles?${range}&branch_id=1`), ['AA0001']);
    assert.deepEqual(await free(`/api/available-vehicles?${range}&branch_id=2`), ['AA0002']);
    assert.deepEqual(await free(`/api/reservations/${r.id}/available-vehicles`), ['AA0001']);

    // Aunque alguien mande el auto de la otra sucursal, el servidor lo rechaza: al asignar, al crear y al entregar.
    const wrong = await call('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 });
    assert.equal(wrong.status, 409);
    assert.match(wrong.data.error, /AA0002 está en otra sucursal \(Centro\)/);
    assert.throws(() => app.reserve({ vehicle_id: 2, pickup_at: at(20), return_at: at(22) }), /otra sucursal/);
    const out = await call('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id: 2, out_at: at(10) });
    assert.equal(out.status, 409);
    assert.match(out.data.error, /otra sucursal/);

    // El de la sucursal correcta entra, y una reserva ya asignada se puede seguir editando aunque el auto se haya movido.
    assert.equal((await call('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 1 })).status, 200);
    app.db.prepare('UPDATE vehicles SET branch_id = 2 WHERE id = 1').run();
    assert.equal((await call('PUT', `/api/reservations/${r.id}`, { notes: 'Llega en el vuelo de la tarde' })).status, 200);
  } finally {
    app.close();
  }
});
