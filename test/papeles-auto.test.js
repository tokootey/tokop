'use strict';

/* Papeles de cada auto (póliza, cédula…): se suman, se ven, se borran solos y se van con el auto. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');

test('papeles del auto: subir varios, ver, borrar, permisos y borrar el auto', async () => {
  const uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'papeles-'));
  const db = openDb(':memory:');
  ensureAdmin(db);
  const server = createApp(db, { uploadsDir }).listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const login = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@rentacar.local', password: 'admin123' }) });
    const Cookie = login.headers.get('set-cookie').split(';')[0];
    const call = (method, p, body, type = 'application/json') =>
      fetch(base + p, { method, headers: { Cookie, 'Content-Type': type }, body: type === 'application/json' && body ? JSON.stringify(body) : body });
    assert.equal((await call('POST', '/auth/password', { current: 'admin123', password: 'Papeles2026Segura' })).status, 200);

    const cat = Number(db.prepare("INSERT INTO categories (code, name, daily_rate) VALUES ('A', 'A', 1)").run().lastInsertRowid);
    const car = (plate) => Number(db.prepare('INSERT INTO vehicles (plate, category_id) VALUES (?, ?)').run(plate, cat).lastInsertRowid);
    const [a, b] = [car('AA 000 AA'), car('BB 000 BB')];
    const pdf = (n) => Buffer.from(`%PDF-1.4 ${n}`);
    const up = (id, name, body, type = 'application/pdf') => call('POST', `/vehicles/${id}/documents?name=${encodeURIComponent(name)}`, body, type);
    const list = async (id) => (await (await call('GET', `/vehicles/${id}/documents`)).json()).map((f) => f.name);
    const dir = path.join(uploadsDir, 'autos', String(a));

    // Dos con el mismo nombre conviven, cada uno en su auto.
    const first = await (await up(a, 'Póliza.pdf', pdf(1))).json();
    assert.equal((await up(a, 'Póliza.pdf', pdf(2))).status, 201);
    assert.equal((await up(b, '../../otra.pdf', pdf(3))).status, 201);
    assert.deepEqual(await list(a), ['Póliza.pdf', 'Póliza.pdf']);
    assert.deepEqual(await list(b), ['.._.._otra.pdf']);
    const got = await call('GET', `/vehicle-documents/${first.id}`);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), pdf(1));
    assert.match(got.headers.get('content-security-policy'), /sandbox/);

    // Lo que no es PDF ni foto no entra, ni a un auto que no existe.
    assert.equal((await up(a, 'x.pdf', Buffer.from('<script>'))).status, 415);
    assert.equal((await up(a, 'x.html', Buffer.from('hola'), 'text/html')).status, 415);
    assert.equal((await up(999, 'x.pdf', pdf(4))).status, 404);

    // Contabilidad los mira pero no los cambia; el auxiliar de flota no entra; sin sesión, nadie.
    const role = (r) => db.prepare('UPDATE users SET role = ?').run(r);
    role('contable');
    assert.equal((await call('GET', `/vehicle-documents/${first.id}`)).status, 200);
    assert.equal((await up(a, 'x.pdf', pdf(5))).status, 403);
    assert.equal((await call('DELETE', `/vehicle-documents/${first.id}`)).status, 403);
    role('auxiliar');
    assert.equal((await call('GET', `/vehicles/${a}/documents`)).status, 403);
    assert.equal((await call('GET', `/vehicle-documents/${first.id}`)).status, 403);
    role('admin');
    assert.equal((await fetch(`${base}/vehicle-documents/${first.id}`)).status, 401);

    assert.equal((await call('DELETE', `/vehicle-documents/${first.id}`)).status, 204);
    assert.equal((await call('GET', `/vehicle-documents/${first.id}`)).status, 404);
    assert.equal(fs.readdirSync(dir).length, 1);

    // Al borrar el auto se van sus papeles, también del disco, y no los del otro.
    assert.equal((await call('DELETE', `/vehicles/${a}`)).status, 204);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM vehicle_files').get().n, 1);
  } finally {
    server.close();
    fs.rmSync(uploadsDir, { recursive: true, force: true });
  }
});
