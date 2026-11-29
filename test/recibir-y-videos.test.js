'use strict';

/* Ancon, 26/11: recibir el auto sin inspección (ajuste quick_return) y videos en las fotos del alquiler (ajuste inspection_videos). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('recibir sin inspección: el auto queda recibido, el contrato sigue abierto y el auto sigue ocupado', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.rent({ return_at: at(0, 23) }); // vuelve hoy
    const url = `/api/reservations/${r.id}`;
    assert.equal((await admin('POST', `${url}/receive`)).status, 404, 'apagado, no existe');

    setSetting(app.db, 'quick_return', '1');
    const got = (await admin('POST', `${url}/receive`)).data;
    assert.ok(got.contract.received_at, 'queda la fecha de recepción');
    assert.deepEqual([got.status, got.contract.in_at, got.contract.closed_at], ['en_curso', null, null], 'ni devuelto ni cerrado');
    assert.equal(app.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(r.vehicle_id).status, 'alquilado', 'no se puede entregar a otro');
    assert.equal((await admin('POST', `${url}/receive`)).status, 409, 'dos veces, no');
    // Hoy lo sigue mostrando entre los que vuelven, con la fecha en que se recibió.
    const hoy = (await admin('GET', '/api/dashboard')).data;
    assert.ok([...hoy.returns_today, ...hoy.overdue].find((x) => x.id === r.id).received_at);
    // Una reserva sin entregar no se recibe.
    assert.equal((await admin('POST', `/api/reservations/${app.reserve({ vehicle_id: 2 }).id}/receive`)).status, 409);
  } finally {
    app.close();
  }
});

test('videos: sólo con el ajuste prendido, sólo en las fotos del alquiler, con tope de tamaño y de cantidad', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.reserve();
    const up = (body, type = 'video/mp4') => admin.raw(`/api/reservations/${r.id}/files?stage=devolucion&name=v.mp4`, body, type);
    const mp4 = (bytes = 200) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(bytes)]);

    assert.equal((await up(mp4())).status, 415, 'apagado, no entra');
    setSetting(app.db, 'inspection_videos', '1');
    assert.equal((await up(mp4())).status, 201);
    assert.equal((await up(Buffer.from('esto no es un video'))).status, 415, 'dice video pero no lo es');
    assert.equal((await up(mp4(41 * 1024 * 1024))).status, 413, 'más de 40 MB');
    // Los documentos del cliente no aceptan videos.
    const c = app.db.prepare('SELECT customer_id AS id FROM reservations WHERE id = ?').get(r.id).id;
    assert.equal((await admin.raw(`/api/customers/${c}/documents?kind=pasaporte`, mp4(), 'video/mp4')).status, 415);
    // Hasta 4 por reserva.
    for (let i = 0; i < 3; i++) assert.equal((await up(mp4())).status, 201);
    assert.equal((await up(mp4())).status, 409);
    // Las fotos y los PDF siguen como siempre.
    assert.equal((await up(Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.alloc(50)]), 'application/pdf')).status, 201);
  } finally {
    app.close();
  }
});
