'use strict';

/*
 * Entrega y devolución en un hotel: la agencia la marca al reservar (con o sin los datos) y,
 * si faltan, el cliente los completa con el link de su reserva.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');
const { seed } = require('../src/seed');
const { normalizeHotel } = require('../src/hotel');

let server;
let base;
let cookie;
let db;

async function call(method, url, body, auth = true) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

test.before(async () => {
  db = openDb(':memory:');
  ensureAdmin(db);
  seed(db);
  server = createApp(db).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  const res = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@rentacar.local', password: 'admin123' }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  assert.equal((await call('POST', '/api/auth/password', { current: 'admin123', password: 'HotelEntrega2026' })).status, 200);
});

test.after(() => server.close());

test('normalizar: sin entrega ni devolución en hotel no se guarda nada; los textos se recortan', () => {
  assert.equal(normalizeHotel({ name: 'Arakur' }), null);
  assert.equal(normalizeHotel(null), null);
  const h = normalizeHotel({ deliver: 'on', name: '  Arakur ', room: '204', notes: 'x'.repeat(900) });
  assert.deepEqual([h.deliver, h.return, h.name, h.label, h.notes.length], [1, 0, 'Arakur', 'Arakur · hab. 204', 500]);
  assert.equal(normalizeHotel({ return: true }).label, 'a confirmar');
});

test('reserva con entrega en hotel sin datos: el cliente los completa con su link', async () => {
  const cust = await call('POST', '/api/customers', { full_name: 'Laura Gómez', phone: '+5491155550000' });
  const cat = db.prepare('SELECT id FROM categories ORDER BY id LIMIT 1').get().id;
  const created = await call('POST', '/api/reservations', {
    customer_id: cust.data.id,
    category_id: cat,
    pickup_branch_id: 1,
    return_branch_id: 1,
    pickup_at: '2027-03-10T10:00',
    return_at: '2027-03-13T10:00',
    status: 'confirmada',
    hotel: { deliver: true, return: true },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const r = created.data;
  assert.equal(r.pickup_branch_name, 'Hotel: a confirmar');
  assert.equal(r.hotel_missing, true);
  assert.ok(r.hotel_token && r.hotel_token.length >= 20);
  // El costo de la entrega en hotel (adicional "Entrega en hotel", 15.000 en los datos de ejemplo) se suma solo.
  const fee = r.pricing.extras.find((x) => x.name === 'Entrega en hotel');
  assert.equal(fee && fee.amount, 15000);

  // El cliente abre su link (sin usuario) y completa.
  const page = await call('GET', `/api/public/hotel/${r.hotel_token}`, undefined, false);
  assert.equal(page.status, 200);
  assert.deepEqual([page.data.code, page.data.first_name, page.data.hotel.deliver], [r.code, 'Laura', 1]);
  assert.equal((await call('POST', `/api/public/hotel/${r.hotel_token}`, { name: 'Arakur' }, false)).status, 400, 'falta la dirección');
  const saved = await call('POST', `/api/public/hotel/${r.hotel_token}`, { name: 'Hotel Arakur', address: 'Cerro Alarken s/n', room: '204', deliver: 0, return: 0 }, false);
  assert.equal(saved.status, 200);

  const after = (await call('GET', `/api/reservations/${r.id}`)).data;
  assert.equal(after.pickup_branch_name, 'Hotel: Hotel Arakur · hab. 204');
  assert.equal(after.return_branch_name, 'Hotel: Hotel Arakur · hab. 204', 'el cliente no puede sacar la entrega en hotel');
  assert.equal(after.hotel_missing, false);
  assert.ok(after.log.some((l) => l.action === 'hotel_completado_por_cliente'));
  // En el listado y en Hoy también figura el hotel.
  const list = (await call('GET', '/api/reservations?status=confirmada')).data;
  assert.equal(list.find((x) => x.id === r.id).pickup_branch_name, 'Hotel: Hotel Arakur · hab. 204');

  // La agencia cambia: solo la entrega en el hotel; la devolución vuelve a la sucursal.
  const staff = await call('POST', `/api/reservations/${r.id}/hotel`, { ...after.hotel, return: false });
  assert.equal(staff.data.return_branch_name, db.prepare('SELECT name FROM branches WHERE id = 1').get().name);
  assert.equal(staff.data.total, r.total, 'sigue habiendo entrega en hotel: el costo queda');
  // Sin hotel (vuelve a la agencia): el costo se saca del precio.
  const noHotel = await call('POST', `/api/reservations/${r.id}/hotel`, { deliver: false, return: false });
  assert.equal(noHotel.data.total, r.total - 15000);
  assert.equal(noHotel.data.pickup_branch_name, db.prepare('SELECT name FROM branches WHERE id = 1').get().name);
  await call('POST', `/api/reservations/${r.id}/hotel`, { ...after.hotel });

  // Link inventado, o reserva cancelada: ya no sirve.
  assert.equal((await call('GET', '/api/public/hotel/inventado123', undefined, false)).status, 404);
  await call('POST', `/api/reservations/${r.id}/status`, { status: 'cancelada' });
  assert.equal((await call('GET', `/api/public/hotel/${r.hotel_token}`, undefined, false)).status, 404);
});

test('la sucursal de ejemplo "Entrega en hotel" se apaga una sola vez (la opción Hotel la reemplaza)', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-htl-')), 'r.db');
  let d = openDb(file);
  d.prepare("INSERT INTO branches (code, name, active) VALUES ('HTL', 'Entrega en hotel', 1)").run();
  d.prepare("DELETE FROM settings WHERE key = 'migracion_sucursal_hotel'").run(); // como una base de antes
  d.close();
  d = openDb(file);
  assert.equal(d.prepare("SELECT active FROM branches WHERE code = 'HTL'").get().active, 0);
  // Si la agencia la vuelve a activar, se respeta.
  d.prepare("UPDATE branches SET active = 1 WHERE code = 'HTL'").run();
  d.close();
  d = openDb(file);
  assert.equal(d.prepare("SELECT active FROM branches WHERE code = 'HTL'").get().active, 1);
  d.close();
});

test('link de reservas: orden de lugares, oficina de salida y devolución a domicilio', async () => {
  db.prepare("INSERT INTO branches (code, name, active, fee) VALUES ('AAA', 'AAA Aeropuerto', 1, 5000), ('ZZZ', 'Zeta Oficina', 1, 0)").run();
  for (const [k, v] of [['chat_enabled', '1'], ['chat_hotel', '1']]) setSetting(db, k, v);
  const codes = async () => (await call('GET', '/api/public/chat/config', undefined, false)).data.branches.map((b) => b.code);
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const range = { pickup_at: `${day(40)}T10:00`, return_at: `${day(41)}T10:00` };
  const quote = async (body) => (await call('POST', '/api/public/chat/quote', { ...range, ...body }, false)).data.options[0];
  assert.equal((await codes())[0], 'AAA', 'sin el ajuste sigue por nombre');
  assert.equal((await quote({ hotel: true })).branch_fee, 5000);

  setSetting(db, 'chat_places_first', ' zzz, NOEXISTE');
  setSetting(db, 'chat_home', '1');
  assert.deepEqual((await codes()).slice(0, 2), ['ZZZ', 'AAA']);
  assert.equal((await quote({ hotel: { deliver: true } })).branch_fee, 0, 'a domicilio sale de la oficina: no paga el recargo del aeropuerto');
  const car = await quote({ pickup_branch: 'AAA', hotel: { deliver: false } });
  assert.equal(car.branch_fee, 5000, 'retira en el aeropuerto: su recargo sigue');

  const booked = await call('POST', '/api/public/chat/book', { ...range, category: car.code, name: 'Rita Domicilio', phone: '+50761234567', pickup_branch: 'AAA', hotel: { name: 'Casa', address: 'Calle 50', deliver: false, return: true } }, false);
  assert.equal(booked.status, 201);
  const { id } = db.prepare('SELECT id FROM reservations WHERE code = ?').get(booked.data.code);
  const r = (await call('GET', `/api/reservations/${id}`)).data;
  assert.deepEqual([r.pickup_branch_name, r.return_branch_name, r.total], ['AAA Aeropuerto', 'Domicilio: Casa', car.total]);
});

test('link de reservas: entrega a domicilio con precio por zona y por categoría', async () => {
  for (const [k, v] of [['chat_enabled', '1'], ['chat_hotel', '1'], ['chat_home', '1']]) setSetting(db, k, v);
  db.prepare("UPDATE extras SET price = 25, active = 1 WHERE code = 'HOTEL'").run();
  const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  const range = { pickup_at: `${day(60)}T10:00`, return_at: `${day(62)}T10:00` };
  const quote = (zone) => call('POST', '/api/public/chat/quote', { ...range, hotel: { deliver: true, zone } }, false);
  const base = (await quote('')).data.options;
  const [a, b] = base;
  assert.ok(a && b, 'hacen falta dos categorías para probar');
  const add = db.prepare("INSERT INTO extras (code, name, price, charge_type, kind, categories, delivery_zone) VALUES (?, ?, ?, 'fijo', 'recargo', ?, ?)");
  add.run('Z1', 'Penonomé chico', 200, a.code, 'Penonomé');
  add.run('Z2', 'Penonomé grande', 250, b.code, 'Penonomé');
  add.run('Z3', 'Gamboa', 45, null, 'Gamboa');

  const cfg = (await call('GET', '/api/public/chat/config', undefined, false)).data;
  assert.deepEqual(cfg.hotel.zones.map((z) => [z.zone, z.price]), [['Gamboa', 45], ['Penonomé', 200], ['Penonomé', 250]]);
  const far = (await quote('Penonomé')).data.options;
  const total = (list, code) => list.find((o) => o.code === code).total;
  assert.deepEqual(far.map((o) => o.code).sort(), [a.code, b.code].sort(), 'sin precio para esa zona, el auto no se ofrece');
  assert.equal(Math.round(total(far, a.code) - a.total), 175, '200 en lugar de los 25 de la ciudad');
  assert.equal(Math.round(total(far, b.code) - b.total), 225);
  assert.equal((await quote('Inventada')).status, 400);

  const booked = await call('POST', '/api/public/chat/book', { ...range, category: b.code, name: 'Zoe Zona', phone: '+50761239999', hotel: { name: 'Casa', address: 'Vía 1', zone: 'Penonomé', deliver: true, return: true } }, false);
  assert.equal(booked.status, 201);
  const { id } = db.prepare('SELECT id FROM reservations WHERE code = ?').get(booked.data.code);
  const r = (await call('GET', `/api/reservations/${id}`)).data;
  assert.deepEqual([r.total, r.hotel.zone, r.pickup_branch_name], [total(far, b.code), 'Penonomé', 'Domicilio: Casa (Penonomé)']);

  const { zone: _zone, ...form } = r.hotel; // el formulario del panel no manda la zona
  const same = (await call('POST', `/api/reservations/${id}/hotel`, { ...form, notes: 'portón' })).data;
  assert.deepEqual([same.total, same.hotel.zone], [r.total, 'Penonomé'], 'editar los datos no cambia la zona ni el precio');
  const none = (await call('POST', `/api/reservations/${id}/hotel`, { deliver: false, return: false })).data;
  assert.equal(Math.round(r.total - none.total), 250, 'sin entrega se saca el recargo de la zona');
});
