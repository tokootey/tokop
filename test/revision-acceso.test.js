'use strict';

/* Revisión de accesos: qué aceptan la sesión, la API del cotizador y el formulario web. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { getSetting, setSetting } = require('../src/db');
const { start, at } = require('./etapa2-helper');

let app;
test.before(async () => {
  app = await start();
});
test.after(() => app.close());

test('API del cotizador: un id externo numérico no toca la reserva que tiene ese número interno', async () => {
  const headers = { 'Content-Type': 'application/json', 'X-API-Key': getSetting(app.db, 'api_key') };
  const api = async (method, p, body) => {
    const res = await fetch(`${app.base}/api/public/v1${p}`, { method, headers, body: body && JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const other = app.reserve({ vehicle_id: 1 }); // de otro cliente, cargada en el mostrador
  const id = String(other.id);
  const status = (code) => app.db.prepare('SELECT status FROM reservations WHERE code = ?').get(code).status;

  // La cotización todavía no entró: no hay ninguna reserva con ese id externo.
  assert.equal((await api('GET', `/reservations/${id}`)).status, 404, 'no muestra los datos de otro cliente');
  assert.equal((await api('POST', `/reservations/${id}/cancel`, {})).status, 404);
  assert.equal((await api('POST', '/payments', { code: id, amount: 10, reference: 'OP-0' })).status, 404);

  const made = await api('POST', '/reservations', { id: Number(id), customer: { full_name: 'Ana Prueba', email: 'ana@prueba.local' }, category_code: 'ECO', pickup_at: at(30), return_at: at(32), pickup_branch: 'TOC' });
  assert.equal(made.status, 201, JSON.stringify(made.data));
  const mine = made.data.reservation.code;
  assert.equal((await api('GET', `/reservations/${id}`)).data.code, mine);
  assert.equal((await api('POST', '/payments', { code: Number(id), amount: 10, reference: 'OP-1' })).data.reservation.code, mine);
  assert.equal((await api('POST', `/reservations/${id}/cancel`, {})).data.code, mine);
  assert.equal(status(mine), 'cancelada');
  assert.equal(status(other.code), 'confirmada', 'la reserva del otro cliente sigue igual');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM payments WHERE reservation_id = ?').get(other.id).n, 0);
  assert.equal((await api('GET', `/reservations/${other.code}`)).data.code, other.code, 'por código sigue andando');
});

test('una cookie ajena mal escrita no deja afuera a quien tiene la sesión abierta', async () => {
  await app.as('admin');
  const login = await fetch(`${app.base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: 'admin@prueba.local', password: 'Clave2026Segura' }) });
  const session = login.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(`${app.base}/api/auth/me`, { headers: { Cookie: `promo=100%; ${session}` } })).status, 200);
  assert.equal((await fetch(`${app.base}/api/auth/me`, { headers: { Cookie: 'rc_session=%E0' } })).status, 401);
});

test('formulario web: si no se pudo leer ningún dato, no se le dice al cliente que se recibió', async () => {
  setSetting(app.db, 'webform_enabled', '1');
  setSetting(app.db, 'webform_allowed_origins', '');
  const inbox = () => app.db.prepare('SELECT COUNT(*) AS n FROM quote_inbox').get().n;
  const before = inbox();
  const body = new FormData(); // <form enctype="multipart/form-data">
  body.append('nombre', 'Ana Prueba');
  body.append('email', 'ana@prueba.local');
  const res = await fetch(`${app.base}/api/public/webform`, { method: 'POST', body, headers: { Accept: 'text/html' } });
  assert.equal(res.status, 400);
  assert.doesNotMatch(await res.text(), /Recibimos tu solicitud/);
  assert.equal(inbox(), before, 'no queda una solicitud vacía en la bandeja');
});
