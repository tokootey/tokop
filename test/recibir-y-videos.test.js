'use strict';

/* Ancon, 26/11: recibir el auto sin inspección (ajuste quick_return) y videos en las fotos del alquiler (ajuste inspection_videos). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');
const { setSetting } = require('../src/db');
const R = require('../src/reservations');

test('recibir sin inspección: el auto queda recibido y libre para otro contrato, y el suyo sigue abierto', async () => {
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
    const car = () => ({ ...app.db.prepare('SELECT status, km FROM vehicles WHERE id = ?').get(r.vehicle_id) });
    assert.equal(car().status, 'disponible', 'queda libre');
    assert.equal((await admin('POST', `${url}/receive`)).status, 409, 'dos veces, no');
    // Hoy lo sigue mostrando entre los que vuelven, con la fecha en que se recibió.
    const hoy = (await admin('GET', '/api/dashboard')).data;
    assert.ok([...hoy.returns_today, ...hoy.overdue].find((x) => x.id === r.id).received_at);
    // Una reserva sin entregar no se recibe.
    const idle = app.reserve({ vehicle_id: 2 });
    assert.equal((await admin('POST', `/api/reservations/${idle.id}/receive`)).status, 409);
    // Sale enseguida con otro cliente, aunque las fechas se pisen con las del contrato anterior.
    const next = app.rent({ return_at: at(2, 8) });
    assert.deepEqual([next.status, car().status], ['en_curso', 'alquilado']);
    // La inspección tardía cierra la devolución anterior sin tocar el auto, que ya está en la calle.
    assert.throws(() => R.checkin(app.db, r.id, { in_km: 1100, in_fuel: 8, send_to_maintenance: true }, 1), /otro contrato/);
    assert.equal(R.checkin(app.db, r.id, { in_km: 1100, in_fuel: 8 }, 1).status, 'finalizada');
    assert.deepEqual(car(), { status: 'alquilado', km: 1000 });
    // Si no volvió a salir, la inspección deja el km en el auto como siempre.
    const b = R.checkout(app.db, idle.id, { out_at: at(0, 9) }, 1);
    await admin('POST', `/api/reservations/${b.id}/receive`);
    R.checkin(app.db, b.id, { in_km: 2300, in_fuel: 8 }, 1);
    assert.deepEqual({ ...app.db.prepare('SELECT status, km FROM vehicles WHERE id = 2').get() }, { status: 'disponible', km: 2300 });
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
