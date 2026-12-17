'use strict';

/* Ajuste quick_delivery (Rental Driver, 17/12): largar los autos sin domicilio, nacimiento ni fotos. Solo en modo choferes. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('entrega sin domicilio, nacimiento ni fotos: sólo con el ajuste prendido y en modo choferes', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.reserve();
    const { vehicle_id, customer_id } = app.db.prepare('SELECT vehicle_id, customer_id FROM reservations WHERE id = ?').get(r.id);
    app.db.prepare('UPDATE customers SET address = NULL, birth_date = NULL WHERE id = ?').run(customer_id);
    app.db.prepare('DELETE FROM reservation_files WHERE reservation_id = ?').run(r.id);
    const go = () => admin('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id, out_km: 999999, out_fuel: 8 });

    setSetting(app.db, 'business_mode', 'choferes');
    assert.match((await go()).data.error, /fotos/, 'apagado, se pide como siempre');
    setSetting(app.db, 'quick_delivery', '1');
    setSetting(app.db, 'business_mode', 'turismo');
    assert.match((await go()).data.error, /fotos/, 'en un rent a car común no vale');

    setSetting(app.db, 'business_mode', 'choferes');
    const phone = app.db.prepare('SELECT phone FROM customers WHERE id = ?').get(customer_id).phone;
    app.db.prepare('UPDATE customers SET phone = NULL WHERE id = ?').run(customer_id);
    assert.match((await go()).data.error, /Falta: teléfono$/, 'lo demás se sigue pidiendo');
    app.db.prepare('UPDATE customers SET phone = ? WHERE id = ?').run(phone || '1', customer_id);
    const ok = await go();
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.status, 'en_curso');
    // Al devolver, las fotos se piden igual.
    assert.match((await admin('POST', `/api/reservations/${r.id}/checkin`, { in_km: 999999, in_fuel: 8 })).data.error, /fotos/i);
  } finally {
    app.close();
  }
});
