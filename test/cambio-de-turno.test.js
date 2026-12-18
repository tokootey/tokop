'use strict';

/* Rental Driver (17/12): en el cambio de turno registraban la devolución y se cerraba el alquiler. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('cambio de turno: el auto pasa al otro chofer, nada se cierra y las fotos quedan en los dos', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    setSetting(app.db, 'business_mode', 'choferes');
    setSetting(app.db, 'rent_period', 'dia');
    setSetting(app.db, 'pay_modes', '1');
    const a = app.reserve({ shift: 'manana' });
    const b = app.reserve({ shift: 'noche' });
    const { vehicle_id } = app.db.prepare('SELECT vehicle_id FROM reservations WHERE id = ?').get(a.id);
    for (const r of [a, b]) app.db.prepare("INSERT INTO reservation_files (reservation_id, stage, mime, name, path, size) VALUES (?, 'entrega', 'image/jpeg', 'f.jpg', ?, 1)").run(r.id, `f${r.id}.jpg`);
    const km0 = app.db.prepare('SELECT km FROM vehicles WHERE id = ?').get(vehicle_id).km;
    for (const r of [a, b]) assert.equal((await admin('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id, out_km: km0, out_fuel: 8 })).status, 200);

    const photo = app.db.prepare("INSERT INTO reservation_files (reservation_id, stage, mime, name, path, size) VALUES (?, 'turno', 'image/jpeg', 't.jpg', 't.jpg', 1)").run(a.id).lastInsertRowid;
    assert.equal((await admin('POST', `/api/reservations/${a.id}/shift-change`, { km: km0 - 1, fuel: 5 })).status, 400, 'km menor al del auto');
    const res = await admin('POST', `/api/reservations/${a.id}/shift-change`, { km: km0 + 150, fuel: 5, file_ids: [Number(photo)] });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.status, 'en_curso');
    assert.equal(res.data.other_id, b.id);
    assert.equal(app.db.prepare('SELECT status FROM reservations WHERE id = ?').get(b.id).status, 'en_curso');
    const v = app.db.prepare('SELECT km, fuel, status FROM vehicles WHERE id = ?').get(vehicle_id);
    assert.deepEqual({ ...v }, { km: km0 + 150, fuel: 5, status: 'alquilado' });
    assert.equal(app.db.prepare('SELECT km FROM rental_km WHERE reservation_id = ?').get(a.id).km, 150, 'los km quedan del que entrega');
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM reservation_files WHERE reservation_id = ? AND stage = 'turno' AND path = 't.jpg'").get(b.id).n, 1, 'la foto le queda al que recibe');
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM reservation_log WHERE action = 'cambio_turno'").get().n, 2);
    // Un alquiler sin turno no tiene cambio de turno.
    const c = app.reserve({ vehicle_id: 2 });
    assert.equal((await admin('POST', `/api/reservations/${c.id}/shift-change`, { km: km0 + 200 })).status, 409);
  } finally {
    app.close();
  }
});
