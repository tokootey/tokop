'use strict';

/* Rental Driver (18/12): cambiar el auto de un chofer con el alquiler en curso, sin cerrar la reserva ni el contrato. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('cambio de auto: el chofer devuelve uno y se lleva otro en el mismo alquiler, y los km se siguen sumando', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    setSetting(app.db, 'business_mode', 'choferes');
    setSetting(app.db, 'rent_period', 'semana');
    app.db.prepare('UPDATE categories SET km_per_period = 1000, extra_km_rate = 10 WHERE id = 1').run();
    const r = app.rent();
    const old = app.db.prepare('SELECT km FROM vehicles WHERE id = 1').get().km;
    const other = app.db.prepare("SELECT id, km FROM vehicles WHERE id <> 1 AND category_id = 1 AND status = 'disponible' ORDER BY id LIMIT 1").get();
    const contract0 = app.db.prepare('SELECT id, number FROM contracts WHERE reservation_id = ?').get(r.id);

    assert.equal((await admin('POST', `/api/reservations/${r.id}/change-vehicle`, { vehicle_id: other.id, in_km: old - 1, in_fuel: 4 })).status, 400, 'km menor al del auto');
    assert.equal((await admin('POST', `/api/reservations/${r.id}/change-vehicle`, { vehicle_id: 1, in_km: old + 10, in_fuel: 4 })).status, 400, 'el mismo auto');
    const res = await admin('POST', `/api/reservations/${r.id}/change-vehicle`, { vehicle_id: other.id, in_km: old + 600, in_fuel: 4, out_km: other.km, out_fuel: 8, send_to_maintenance: true, notes: 'Se rompió el embrague' });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.status, 'en_curso');
    assert.equal(res.data.vehicle_id, other.id);
    assert.equal(res.data.contract.number, contract0.number, 'sigue el mismo contrato');
    assert.equal(res.data.contract.km_before, 600);
    assert.deepEqual({ ...app.db.prepare('SELECT status, km, fuel FROM vehicles WHERE id = 1').get() }, { status: 'mantenimiento', km: old + 600, fuel: 4 });
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM maintenance WHERE vehicle_id = 1 AND status = 'abierto'").get().n, 1);
    assert.equal(app.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(other.id).status, 'alquilado');
    assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM reservation_log WHERE reservation_id = ? AND action = 'cambio_auto'").get(r.id).n, 1);

    // 600 con el primero + 500 con el segundo = 1100: se pasa 100 de los 1000 de la semana.
    const reading = await admin('POST', `/api/reservations/${r.id}/km`, { km: other.km + 500 });
    assert.equal(reading.status, 200, JSON.stringify(reading.data));
    assert.equal(app.db.prepare("SELECT COALESCE(SUM(km), 0) AS km FROM rental_charges WHERE reservation_id = ? AND kind = 'km'").get(r.id).km, 100);

    // Un alquiler que todavía no salió no tiene cambio de auto (para eso está "Cambiar de auto o intercambiar").
    const v2 = app.db.prepare('SELECT id, category_id FROM vehicles WHERE category_id <> 1 ORDER BY id LIMIT 1').get();
    const c = app.reserve({ vehicle_id: v2.id, category_id: v2.category_id });
    assert.equal((await admin('POST', `/api/reservations/${c.id}/change-vehicle`, { vehicle_id: 1, in_km: 1, in_fuel: 1 })).status, 409);
  } finally {
    app.close();
  }
});
