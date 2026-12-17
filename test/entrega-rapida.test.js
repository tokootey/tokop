'use strict';

/* Ajuste quick_delivery (Rental Driver, 17/12): largar los autos sin datos del cliente ni licencia, y entregarlos y recibirlos sin fotos. Solo en modo choferes. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('entrega sin datos del cliente, licencia ni fotos: sólo con el ajuste prendido y en modo choferes', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const r = app.reserve();
    const { vehicle_id, customer_id } = app.db.prepare('SELECT vehicle_id, customer_id FROM reservations WHERE id = ?').get(r.id);
    app.db.prepare("UPDATE customers SET doc_number = NULL, phone = NULL, address = NULL, birth_date = NULL, license_expiry = '2020-01-01' WHERE id = ?").run(customer_id);
    app.db.prepare('DELETE FROM reservation_files WHERE reservation_id = ?').run(r.id);
    const go = () => admin('POST', `/api/reservations/${r.id}/checkout`, { vehicle_id, out_km: 999999, out_fuel: 8 });

    setSetting(app.db, 'business_mode', 'choferes');
    assert.match((await go()).data.error, /fotos/, 'apagado, se pide como siempre');
    setSetting(app.db, 'quick_delivery', '1');
    setSetting(app.db, 'business_mode', 'turismo');
    assert.match((await go()).data.error, /fotos/, 'en un rent a car común no vale');

    setSetting(app.db, 'business_mode', 'choferes');
    const ok = await go();
    assert.equal(ok.status, 200, JSON.stringify(ok.data));
    assert.equal(ok.data.status, 'en_curso');
    const back = (input) => admin('POST', `/api/reservations/${r.id}/checkin`, input);
    setSetting(app.db, 'quick_delivery', '0');
    assert.match((await back({ in_km: 999999, in_fuel: 8 })).data.error, /fotos/, 'apagado, la devolución pide fotos');
    setSetting(app.db, 'quick_delivery', '1');
    assert.match((await back({ in_fuel: 8 })).data.error, /km/, 'el km se sigue pidiendo');
    const closed = await back({ in_km: 999999, in_fuel: 8 });
    assert.equal(closed.status, 200, JSON.stringify(closed.data));
    assert.equal(closed.data.status, 'finalizada');
  } finally {
    app.close();
  }
});
