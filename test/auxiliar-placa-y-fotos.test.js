'use strict';

/* Ajustes aux_assign y aux_send_photos (el auxiliar asigna la placa y manda el link de las fotos) y fecha de nacimiento de los conductores. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('auxiliar: sin los ajustes no asigna ni pide el link; con ellos, sólo un auto de la categoría reservada', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const aux = await app.as('auxiliar');
    const r = app.reserve({ vehicle_id: null, pickup_at: at(10), return_at: at(12) });

    assert.equal((await aux('GET', `/api/reservations/${r.id}/available-vehicles`)).status, 403);
    assert.equal((await aux('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 1 })).status, 403);
    assert.equal((await aux('POST', `/api/reservations/${r.id}/photos-link`)).status, 403);

    assert.equal((await admin('PUT', '/api/settings', { aux_assign: 1, aux_send_photos: 1 })).status, 200);

    assert.deepEqual((await aux('GET', `/api/reservations/${r.id}/available-vehicles`)).data.map((v) => v.plate), ['AA0001', 'AA0002']);
    // De otra categoría (AA0003) o sacarle el auto: no.
    assert.equal((await aux('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 3 })).status, 403);
    assert.equal((await aux('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: null })).status, 403);
    // Asigna, y de vuelta sólo recibe qué auto quedó (no la reserva con los datos del cliente ni la plata).
    const done = await aux('POST', `/api/reservations/${r.id}/assign`, { vehicle_id: 2 });
    assert.equal(done.status, 200);
    assert.deepEqual(done.data, { id: r.id, vehicle_id: 2, vehicle_plate: 'AA0002' });
    // Un auto ocupado en esas fechas se rechaza y el motivo le llega.
    const other = app.reserve({ vehicle_id: null, pickup_at: at(10), return_at: at(12) });
    const taken = await aux('POST', `/api/reservations/${other.id}/assign`, { vehicle_id: 2 });
    assert.equal(taken.status, 409);
    assert.ok(taken.data.error);

    const link = await aux('POST', `/api/reservations/${r.id}/photos-link`);
    assert.equal(link.status, 200);
    assert.ok(link.data.photos_token);
    // Lo demás de la reserva sigue cerrado.
    assert.equal((await aux('GET', `/api/reservations/${r.id}`)).status, 403);
  } finally {
    app.close();
  }
});

test('conductor adicional: guarda la fecha de nacimiento', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.reserve({ pickup_at: at(10), return_at: at(12) });
    assert.equal((await admin('POST', `/api/reservations/${r.id}/drivers`, { full_name: 'Ana Ruiz', birth_date: '1988-04-12' })).status, 200);
    assert.equal((await admin('GET', `/api/reservations/${r.id}`)).data.drivers[0].birth_date, '1988-04-12');
  } finally {
    app.close();
  }
});
