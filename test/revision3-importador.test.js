'use strict';

/* Tercera revisión: fallos del importador de planillas (cada prueba reproduce uno). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start } = require('./etapa2-helper');
const { runImport, analyze } = require('../src/importer');

/** Importa con el mapeo sugerido, directo sobre la base. */
const imp = (db, kind, text, options = {}) => runImport(db, { kind, text, mapping: analyze(kind, text).mapping, options }, null);

test('un tipo de importación que no existe ("constructor") se rechaza con 400, no con 500', async () => {
  const app = await start();
  try {
    const admin = await app.as('admin');
    for (const kind of ['constructor', '__proto__', 'toString']) {
      assert.equal((await admin('POST', '/api/import/analyze', { kind, text: 'Nombre,DNI\nAna,1' })).status, 400, kind);
      assert.equal((await admin('POST', '/api/import/run', { kind, text: 'Nombre,DNI\nAna,1', mapping: { full_name: 0 } })).status, 400, kind);
    }
  } finally {
    app.close();
  }
});

test('reservas: una fila con error no deja su cliente "recordado" y la reserva siguiente no va a parar a otra persona', async () => {
  const app = await start();
  try {
    const csv = ['Cliente,Desde,Hasta,Categoria', 'Ana Nueva,10/01/2030,', 'Beto Otro,10/01/2030,12/01/2030,ECO', 'Ana Nueva,20/01/2030,22/01/2030,ECO'].join('\n');
    const r = imp(app.db, 'reservas', csv);
    assert.deepEqual([r.counts.error, r.counts.creado], [1, 2], JSON.stringify(r.rows));
    const names = app.db.prepare('SELECT c.full_name n FROM reservations r JOIN customers c ON c.id = r.customer_id ORDER BY r.pickup_at').all().map((x) => x.n);
    assert.deepEqual(names, ['Beto Otro', 'Ana Nueva']);
  } finally {
    app.close();
  }
});

test('reservas: volver a importar el mismo archivo no crea clientes de más', async () => {
  const app = await start();
  try {
    // Dos personas con el mismo nombre: el nombre solo no identifica, así que la fila crea su cliente.
    app.db.exec("INSERT INTO customers (full_name, doc_number) VALUES ('Juan Pérez', '1-1'), ('Juan Pérez', '2-2')");
    const csv = 'Nro reserva,Cliente,Desde,Hasta,Categoria\nX-1,Juan Pérez,10/01/2030,12/01/2030,ECO\n';
    assert.equal(imp(app.db, 'reservas', csv).counts.creado, 1);
    const before = app.db.prepare('SELECT COUNT(*) n FROM customers').get().n;
    assert.equal(imp(app.db, 'reservas', csv).counts.omitido, 1);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM customers').get().n, before);
  } finally {
    app.close();
  }
});

test('clientes: una fecha de nacimiento con año de dos cifras no queda en el futuro', async () => {
  const app = await start();
  try {
    const r = imp(app.db, 'clientes', 'Nombre,Fecha de nacimiento,Venc. licencia\nLuis Viejo,15/03/85,15/03/30\n');
    assert.equal(r.counts.creado, 1, JSON.stringify(r.rows));
    const c = app.db.prepare("SELECT birth_date, license_expiry FROM customers WHERE full_name = 'Luis Viejo'").get();
    assert.deepEqual({ ...c }, { birth_date: '1985-03-15', license_expiry: '2030-03-15' });
  } finally {
    app.close();
  }
});

test('reservas: una cantidad de días disparatada da error en la fila, no una fecha "NaN" ni del año 2900', async () => {
  const app = await start();
  try {
    const csv = 'Cliente,Desde,Dias,Categoria\nUno,10/01/2030,50761234567,ECO\nDos,10/01/2030,350.000,ECO\nTres,10/01/2030,3,ECO\n';
    const r = imp(app.db, 'reservas', csv);
    assert.deepEqual([r.counts.error, r.counts.creado], [2, 1], JSON.stringify(r.rows));
    assert.deepEqual(app.db.prepare('SELECT return_at FROM reservations').all().map((x) => x.return_at), ['2030-01-13T10:00']);
  } finally {
    app.close();
  }
});

test('reservas: un total negativo no se guarda y un pago negativo se avisa', async () => {
  const app = await start();
  try {
    const r = imp(app.db, 'reservas', 'Cliente,Desde,Hasta,Categoria,Total,Seña\nNeg,10/01/2030,12/01/2030,ECO,-500,-100\n');
    assert.equal(r.counts.creado, 1, JSON.stringify(r.rows));
    assert.ok(app.db.prepare('SELECT total FROM reservations').get().total >= 0);
    const msgs = r.rows[0].messages.join(' | ');
    assert.match(msgs, /Total no reconocido: -500/);
    assert.match(msgs, /Pago no reconocido: -100/);
    assert.equal(app.db.prepare('SELECT COUNT(*) n FROM payments').get().n, 0);
  } finally {
    app.close();
  }
});

test('reservas: "A confirmar" o "Pendiente de confirmación" no entran como confirmadas', async () => {
  const app = await start();
  try {
    const estados = ['A confirmar', 'Sin confirmar', 'No confirmada', 'Pendiente de confirmación', 'Confirmada'];
    const csv = `Nro reserva,Cliente,Desde,Hasta,Categoria,Estado\n${estados.map((e, i) => `E-${i},Cliente ${i},10/01/2030,12/01/2030,ECO,${e}`).join('\n')}\n`;
    const r = imp(app.db, 'reservas', csv);
    assert.equal(r.counts.creado, 5, JSON.stringify(r.rows));
    const got = app.db.prepare('SELECT status FROM reservations ORDER BY external_id').all().map((x) => x.status);
    assert.deepEqual(got, ['pendiente', 'pendiente', 'pendiente', 'pendiente', 'confirmada']);
  } finally {
    app.close();
  }
});

test('flota: "No disponible" no se toma como disponible', async () => {
  const app = await start();
  try {
    app.db.exec("UPDATE vehicles SET status = 'mantenimiento' WHERE plate = 'AA0001'");
    const r = imp(app.db, 'flota', 'Patente,Estado\nAA0001,No disponible\n', { mode: 'reemplazar' });
    assert.equal(app.db.prepare("SELECT status FROM vehicles WHERE plate = 'AA0001'").get().status, 'mantenimiento');
    assert.match(r.rows[0].messages.join(' | '), /Estado "No disponible" no reconocido/);
  } finally {
    app.close();
  }
});
