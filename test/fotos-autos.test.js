'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { openDb, setSetting } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');
const { seed } = require('../src/seed');
const { fmtLocal } = require('../src/util');

let db;
let server;
let base;
let uploadsDir;
let cookie;

const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const send = (method, p, body, type = 'image/jpeg') => fetch(base + p, { method, headers: { Cookie: cookie, 'Content-Type': type }, body });
const day = (n) => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  d.setHours(10, 0, 0, 0);
  return fmtLocal(d);
};
const quote = async () => (await (await fetch(`${base}/api/public/chat/quote`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pickup_at: day(40), return_at: day(43) }) })).json()).options;

test.before(async () => {
  db = openDb(':memory:');
  ensureAdmin(db);
  seed(db);
  setSetting(db, 'chat_enabled', '1');
  uploadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fotos-autos-'));
  server = createApp(db, { uploadsDir }).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@rentacar.local', password: 'admin123' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  await fetch(`${base}/api/auth/password`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ current: 'admin123', password: 'FotosAutos2026x' }) });
});

test.after(() => {
  server.close();
  fs.rmSync(uploadsDir, { recursive: true, force: true });
});

test('la foto del auto se guarda, se ve en el link de reservas por su categoría y al cambiarla se borra la vieja', async () => {
  const v = db.prepare("SELECT v.id, c.id AS cat, c.code FROM vehicles v JOIN categories c ON c.id = v.category_id WHERE v.status = 'disponible' ORDER BY v.id").get();
  assert.equal((await quote()).find((o) => o.code === v.code).photo, null);

  const up = await send('POST', `/api/vehicles/${v.id}/photo`, JPG);
  assert.equal(up.status, 201);
  const first = (await up.json()).photo;
  assert.ok(fs.existsSync(path.join(uploadsDir, first)));
  assert.equal((await send('GET', `/api/vehicles/${v.id}/photo`)).headers.get('content-type'), 'image/jpeg');

  // Sin foto propia, la categoría muestra la de su auto; al público le llega sólo el nombre del archivo.
  assert.equal((await quote()).find((o) => o.code === v.code).photo, path.basename(first));
  const pub = await fetch(`${base}/api/public/chat/photo/${v.code}`);
  assert.equal(pub.status, 200);
  assert.deepEqual(Buffer.from(await pub.arrayBuffer()), JPG);

  // La foto propia de la categoría le gana a la del auto.
  const own = (await (await send('POST', `/api/categories/${v.cat}/photo`, JPG)).json()).photo;
  assert.equal((await quote()).find((o) => o.code === v.code).photo, path.basename(own));

  const second = (await (await send('POST', `/api/vehicles/${v.id}/photo`, JPG)).json()).photo;
  assert.notEqual(second, first);
  assert.ok(!fs.existsSync(path.join(uploadsDir, first)));

  assert.equal((await send('DELETE', `/api/vehicles/${v.id}/photo`)).status, 204);
  assert.equal((await send('DELETE', `/api/categories/${v.cat}/photo`)).status, 204);
  assert.equal(db.prepare('SELECT photo FROM vehicles WHERE id = ?').get(v.id).photo, null);
  assert.ok(!fs.existsSync(path.join(uploadsDir, second)));
  assert.equal((await fetch(`${base}/api/public/chat/photo/${v.code}`)).status, 404);
});

test('no entra lo que no es una foto, ni sin sesión', async () => {
  const v = db.prepare('SELECT id FROM vehicles ORDER BY id').get();
  assert.equal((await send('POST', `/api/vehicles/${v.id}/photo`, Buffer.from('<script>'), 'image/jpeg')).status, 415);
  assert.equal((await send('POST', `/api/vehicles/${v.id}/photo`, Buffer.from('%PDF-1.4'), 'application/pdf')).status, 415);
  assert.equal((await send('POST', '/api/vehicles/99999/photo', JPG)).status, 404);
  assert.equal((await fetch(`${base}/api/vehicles/${v.id}/photo`, { method: 'POST', headers: { 'Content-Type': 'image/jpeg' }, body: JPG })).status, 401);
});
