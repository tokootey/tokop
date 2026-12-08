'use strict';

/* "Notas del cliente" (ajuste customer_notes_docs): las notas de la ficha viajan con la reserva (contrato y factura) y las internas las ven sólo administrador y operador. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');

test('notas del cliente: apagado no cambia nada; prendido salen en la reserva y las internas quedan para administrador y operador', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    const operador = await app.as('operador');
    const contable = await app.as('contable');
    const r = app.reserve();
    const ficha = `/api/customers/${r.customer_id}`;
    const reserva = `/api/reservations/${r.id}`;

    // Apagado: la nota de la ficha no viaja con la reserva y la interna no se guarda ni se muestra.
    await admin('PUT', ficha, { notes: 'Prefiere automático', internal_notes: 'No debería guardarse' });
    assert.equal(app.db.prepare('SELECT internal_notes FROM customers WHERE id = ?').get(r.customer_id).internal_notes, null);
    let seen = (await admin('GET', reserva)).data;
    assert.equal(seen.customer_notes, null);
    assert.equal('customer_internal_notes' in seen, false);

    // Sólo el administrador lo prende (es un ajuste de Configuración).
    assert.equal((await operador('PUT', '/api/settings', { customer_notes_docs: 1 })).status, 403);
    assert.equal((await admin('PUT', '/api/settings', { customer_notes_docs: 1 })).status, 200);

    // Prendido: el operador carga la nota interna; administrador y operador la ven en la ficha y en la reserva.
    assert.equal((await operador('PUT', ficha, { internal_notes: 'Pagó tarde las dos últimas veces' })).status, 200);
    for (const who of [admin, operador]) {
      assert.equal((await who('GET', ficha)).data.internal_notes, 'Pagó tarde las dos últimas veces');
      seen = (await who('GET', reserva)).data;
      assert.equal(seen.customer_notes, 'Prefiere automático');
      assert.equal(seen.customer_internal_notes, 'Pagó tarde las dos últimas veces');
    }

    // El contable ve la nota del cliente, pero la interna no le llega por ningún lado (ficha, lista ni reserva).
    assert.equal('internal_notes' in (await contable('GET', ficha)).data, false);
    assert.equal(JSON.stringify((await contable('GET', '/api/customers')).data).includes('Pagó tarde'), false);
    seen = (await contable('GET', reserva)).data;
    assert.equal(seen.customer_notes, 'Prefiere automático');
    assert.equal('customer_internal_notes' in seen, false);

    // Lo que arma el contrato y la factura (la reserva tal como la lee el servidor) nunca lleva la nota interna.
    const R = require('../src/reservations');
    assert.equal(JSON.stringify(R.getReservation(app.db, r.id)).includes('Pagó tarde'), false);

    // Al apagarlo, lo cargado queda guardado pero deja de mostrarse.
    await admin('PUT', '/api/settings', { customer_notes_docs: 0 });
    assert.equal('internal_notes' in (await admin('GET', ficha)).data, false);
    assert.equal((await admin('GET', reserva)).data.customer_notes, null);
    assert.equal(app.db.prepare('SELECT internal_notes FROM customers WHERE id = ?').get(r.customer_id).internal_notes, 'Pagó tarde las dos últimas veces');
  } finally {
    app.close();
  }
});
