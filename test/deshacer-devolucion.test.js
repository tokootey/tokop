'use strict';

/* Rental Driver (17/12): registraron la devolución en el cambio de turno y se cerraron los alquileres. El administrador la deshace. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');

test('deshacer una devolución: el alquiler vuelve a en curso y lo cobrado queda', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.reserve();
    const { vehicle_id } = app.db.prepare('SELECT vehicle_id FROM reservations WHERE id = ?').get(r.id);
    app.db.prepare("INSERT INTO reservation_files (reservation_id, stage, mime, name, path, size) VALUES (?, 'entrega', 'image/jpeg', 'f.jpg', 'f.jpg', 1), (?, 'devolucion', 'image/jpeg', 'g.jpg', 'g.jpg', 1)").run(r.id, r.id);
    assert.equal((await admin('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id, out_km: 999999, out_fuel: 8 })).status, 200);
    assert.equal((await admin('POST', `/api/reservations/${r.id}/payments`, { amount: 1000, method: 'efectivo' })).status, 200);
    const back = await admin('POST', `/api/reservations/${r.id}/checkin`, { in_km: 1000100, in_fuel: 8 });
    assert.equal(back.data.status, 'finalizada', JSON.stringify(back.data));

    const op = await app.as('operador');
    assert.equal((await op('POST', `/api/reservations/${r.id}/undo-return`)).status, 403, 'sólo el administrador');
    const undo = await admin('POST', `/api/reservations/${r.id}/undo-return`);
    assert.equal(undo.status, 200, JSON.stringify(undo.data));
    assert.equal(undo.data.status, 'en_curso');
    assert.equal(undo.data.contract.in_at, null);
    assert.equal(undo.data.contract.out_km, 999999);
    assert.equal(undo.data.balance.paid, 1000, 'el pago queda');
    assert.equal(app.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(vehicle_id).status, 'alquilado');
    assert.equal((await admin('POST', `/api/reservations/${r.id}/undo-return`)).status, 409, 'una sola vez');
    // Se puede volver a devolver normalmente.
    assert.equal((await admin('POST', `/api/reservations/${r.id}/checkin`, { in_km: 1000200, in_fuel: 8 })).data.status, 'finalizada');
  } finally {
    app.close();
  }
});
