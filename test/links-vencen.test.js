'use strict';

/* Auditoría de seguridad: cerrado el alquiler, los links del cliente (contrato y fotos) dejan de mostrar sus datos a los 30 días. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { getSettings } = require('../src/db');
const D = require('../src/delivery');
const { start, at } = require('./etapa2-helper');

test('los links del contrato y de las fotos vencen 30 días después de cerrado el alquiler', async () => {
  const app = await start();
  try {
    const links = (r) => {
      D.requestSignature(app.db, r.id, ['Cláusula de prueba'], getSettings(app.db), 1);
      return { contract: D.stateOf(app.db, r).token, photos: D.photosLink(app.db, r.id).photos_token };
    };
    const close = (r, days) => app.db.prepare("UPDATE reservations SET status = 'cancelada', return_at = ? WHERE id = ?").run(at(-days), r.id);
    const gone = (fn) => assert.throws(fn, (e) => e.status === 404);

    // Abierto: el link funciona.
    const open = app.reserve();
    const a = links(open);
    assert.ok(D.viewContract(app.db, a.contract));
    assert.ok(D.deliveryPhotos(app.db, a.photos));

    // Cerrado hace 5 días: todavía funciona.
    close(open, 5);
    assert.ok(D.viewContract(app.db, a.contract));
    assert.ok(D.deliveryPhotos(app.db, a.photos));

    // Cerrado hace 31 días: ya no muestra nada.
    close(open, 31);
    gone(() => D.viewContract(app.db, a.contract));
    gone(() => D.deliveryPhotos(app.db, a.photos));
    gone(() => D.sign(app.db, a.contract, {}, { ip: '127.0.0.1' }));
  } finally {
    app.close();
  }
});
