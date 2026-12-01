'use strict';

/* Ancon, 1/12: buscador de clientes en la reserva nueva (ajuste customer_search). La pantalla se apoya en esto del servidor. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { getSettings } = require('../src/db');

test('buscador de clientes: apagado por defecto, encuentra por nombre, documento o WhatsApp, y al sin documento se le carga sin duplicarlo', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    assert.equal(getSettings(app.db).customer_search, '0');
    assert.equal((await admin('PUT', '/api/settings', { customer_search: '1' })).status, 200);
    assert.equal(getSettings(app.db).customer_search, '1');

    const ana = (await admin('POST', '/api/customers', { full_name: 'Ana Buscada Prueba', doc_number: '8-999-7777', phone: '+507 6000 1111' })).data;
    const zul = (await admin('POST', '/api/customers', { full_name: 'Zulma Sindoc Prueba', phone: '+507 6000 3333' })).data;
    const ids = async (q) => (await admin('GET', `/api/customers?q=${encodeURIComponent(q)}`)).data.map((c) => c.id);
    for (const q of ['buscada', '8-999-7777', '6000 1111']) assert.ok((await ids(q)).includes(ana.id), `la encuentra por "${q}"`);
    assert.ok(!(await ids('buscada')).includes(zul.id));

    // Elegida en el buscador sin documento: el que se escribe queda en su ficha.
    assert.equal((await admin('PUT', `/api/customers/${zul.id}`, { phone: zul.phone, doc_number: '8-777-1234' })).status, 200);
    assert.deepEqual(await ids('8-777-1234'), [zul.id]);
    assert.deepEqual(await ids('zulma'), [zul.id]);
  } finally {
    await app.close();
  }
});
