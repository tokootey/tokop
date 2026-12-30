'use strict';

/* Revisión 3: firma del contrato, pre-entrega, links del cliente y archivos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Las subidas van a una carpeta temporal (createApp la lee al crear la app).
const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev3-firma-'));
process.env.UPLOADS_DIR = uploadsDir;
test.after(() => fs.rmSync(uploadsDir, { recursive: true, force: true }));

const D = require('../src/delivery');
const R = require('../src/reservations');
const { saveCustomerDocument, saveReservationFile } = require('../src/routes/files');
const { start } = require('./etapa2-helper');

const PNG = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n-firma-', 'latin1').toString('base64')}`;
const TERMS = [{ title: '1. OBJETO', body: 'Se alquila el auto.' }];
const S = { company_name: 'X', currency: 'USD' };
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const onDisk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()) : []);
// Simula que la base falla justo al guardar la fila del archivo.
const breakInserts = (db, table) => db.exec(`CREATE TRIGGER falla_${table} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'falla de prueba'); END`);

test('pre-entrega sin las condiciones: falla sin dejar nada guardado, y firmar un link viejo no entrega el auto', async () => {
  const app = await start();
  try {
    const { db } = app;
    const r = app.reserve();
    const link = D.requestSignature(db, r.id, TERMS, S, 1); // firma pedida antes, todavía sin firmar
    assert.throws(() => D.preDeliver(db, r.id, { left_place: 'Hotel Sol', out_km: 1000, out_fuel: 8 }, S, 1), /condiciones/);
    const state = D.stateOf(db, R.getReservation(db, r.id));
    assert.deepEqual([state.pre_delivery, state.left_place], [null, null], 'la pre-entrega que falló no queda a medias');
    D.sign(db, link.token, { name: 'Ana López', doc: '30111222', accepted: true, image: PNG }, { ip: '1.1.1.1', userAgent: 'x' });
    assert.equal(R.getReservation(db, r.id).status, 'confirmada', 'firmar no abre un alquiler que la agencia no llegó a pre-entregar');
  } finally {
    app.close();
  }
});

test('documento del cliente: si la base falla al reemplazarlo, el anterior sigue y el archivo nuevo no queda suelto', async () => {
  const app = await start();
  try {
    const { db } = app;
    const r = app.reserve();
    const dir = path.join(uploadsDir, 'doc-cliente');
    saveCustomerDocument(db, dir, r.customer_id, { kind: 'carnet_frente', mime: 'image/jpeg', body: JPG });
    const before = onDisk(dir);
    assert.equal(before.length, 1);
    breakInserts(db, 'customer_files');
    assert.throws(() => saveCustomerDocument(db, dir, r.customer_id, { kind: 'carnet_frente', mime: 'image/jpeg', body: JPG }), /falla de prueba/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM customer_files WHERE customer_id = ? AND kind = 'carnet_frente'").get(r.customer_id).n, 1, 'la licencia anterior sigue en la ficha');
    assert.deepEqual(onDisk(dir), before, 'en el disco queda sólo la anterior');
  } finally {
    app.close();
  }
});

test('archivo de la reserva: si la base falla al guardarlo, no queda suelto en el disco', async () => {
  const app = await start();
  try {
    const { db } = app;
    const r = app.reserve();
    const dir = path.join(uploadsDir, 'archivo-reserva');
    breakInserts(db, 'reservation_files');
    assert.throws(() => saveReservationFile(db, dir, r.id, { stage: 'entrega', name: 'a.jpg', mime: 'image/jpeg', body: JPG }), /falla de prueba/);
    assert.deepEqual(onDisk(dir), []);
  } finally {
    app.close();
  }
});
