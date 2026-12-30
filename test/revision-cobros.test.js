'use strict';

/* Revisión de cobros: pagos del banco que se perdían y links que quedaban pagables de más. El banco es de mentira. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

/** Banco de mentira: `bank.token` es el único token que acepta y `bank.down` lo deja contestando error y `bank.cut`, a medias. */
async function setup() {
  const app = await start();
  const bank = { checkouts: new Map(), token: 't1', down: false, cut: false };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const send = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (bank.down) return send(503, { message: 'mantenimiento' });
      if (req.url === '/oauth/token') return send(200, { expires_in: 3600, access_token: bank.token });
      if (req.headers.authorization !== `Bearer ${bank.token}`) return send(401, { message: 'unauthorized_access' });
      if (req.method === 'POST') {
        const b = JSON.parse(raw);
        const slug = `Slug${String(bank.checkouts.size + 1).padStart(4, '0')}`;
        bank.checkouts.set(slug, { slug, status: 'created', amount: b.amount, payment_link: `https://banco.test/checkout/${slug}`, metadatas: b.metadatas, transactions: [] });
        return send(200, { data: bank.checkouts.get(slug) });
      }
      const [, slug, cancel] = req.url.match(/^\/api\/v2\/checkout\/(\w+)(\/cancel)?$/);
      const c = bank.checkouts.get(slug);
      if (!c) return send(404, {});
      if (cancel) c.status = 'canceled';
      if (bank.cut) return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"data":{"slug"');
      send(200, { data: c });
    });
  });
  await new Promise((r) => server.listen(0, r));
  setSetting(app.db, 'neo_host', `http://127.0.0.1:${server.address().port}`);
  setSetting(app.db, 'neo_client_id', 'cliente');
  setSetting(app.db, 'neo_client_secret', 'secreto');
  const call = await app.as('admin');
  return {
    app,
    bank,
    call,
    link: (r) => call('POST', `/api/reservations/${r.id}/pay-link`),
    pay: (slug, id) => {
      const c = bank.checkouts.get(slug);
      c.status = 'finished';
      c.transactions.push({ id, type: 'sale', status: 'authorized', amount: c.amount });
    },
    notify: async (slug) => (await fetch(`${app.base}/api/public/pagos/neopayment`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ metadatas: { checkout_slug: slug } }) })).status,
    paid: (r) => app.db.prepare('SELECT amount FROM payments WHERE reservation_id = ?').all(r.id).map((p) => p.amount),
    close: () => {
      server.closeAllConnections();
      server.close();
      app.close();
    },
  };
}

test('el banco dio de baja el token antes de la hora: se pide otro y el cobro entra igual', async () => {
  const t = await setup();
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    await t.link(r);
    t.pay('Slug0001', 1);
    t.bank.token = 't2';
    assert.equal(await t.notify('Slug0001'), 200);
    assert.deepEqual(t.paid(r), [r.total]);
  } finally {
    t.close();
  }
});

test('el banco no contesta justo cuando avisa: se le vuelve a preguntar solo y el cobro entra una vez', async () => {
  const t = await setup();
  const real = global.setTimeout;
  const waiting = [];
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    await t.link(r);
    t.pay('Slug0001', 1);
    // Los reintentos (de un minuto o más) los dispara la prueba; el resto de los relojes sigue igual.
    global.setTimeout = (fn, ms, ...a) => (ms >= 60000 && String(new Error().stack).includes('neopayment') ? (waiting.push(fn), { unref() {} }) : real(fn, ms, ...a));
    t.bank.down = true;
    assert.equal(await t.notify('Slug0001'), 502);
    assert.equal(await t.notify('Slug0001'), 502); // aviso repetido: no suma otro reintento
    assert.equal(waiting.length, 1);
    await waiting.shift()(); // sigue caído: queda otro intento
    assert.equal(waiting.length, 1);
    assert.deepEqual(t.paid(r), []);
    t.bank.down = false;
    await waiting.shift()();
    assert.deepEqual(t.paid(r), [r.total]);
    assert.equal(waiting.length, 0);
    assert.equal(await t.notify('Slug0001'), 200);
    assert.deepEqual(t.paid(r), [r.total]);
  } finally {
    global.setTimeout = real;
    t.close();
  }
});

test('respuesta cortada del banco: no se toma como "pago inexistente" ni se arma un segundo link', async () => {
  const t = await setup();
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    await t.link(r);
    t.pay('Slug0001', 1);
    t.bank.cut = true;
    assert.equal(await t.notify('Slug0001'), 502); // 502 es el que se reintenta
    assert.equal((await t.link(r)).status, 502);
    assert.equal(t.bank.checkouts.size, 1);
    t.bank.cut = false;
    assert.equal((await t.link(r)).data.paid, true);
    assert.deepEqual(t.paid(r), [r.total]);
  } finally {
    t.close();
  }
});

test('dos pedidos de link a la vez dan el mismo link: no queda otro pagable que el sistema no reconoce', async () => {
  const t = await setup();
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    const [a, b] = await Promise.all([t.link(r), t.link(r)]);
    assert.equal(a.data.url, b.data.url);
    assert.equal(t.bank.checkouts.size, 1);
    t.pay(a.data.url.split('/').pop(), 1);
    assert.equal(await t.notify(a.data.url.split('/').pop()), 200);
    assert.deepEqual(t.paid(r), [r.total]);
  } finally {
    t.close();
  }
});

test('reserva cancelada: el link abierto no se vuelve a entregar y se anula en el banco', async () => {
  const t = await setup();
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    await t.link(r);
    await t.call('POST', `/api/reservations/${r.id}/status`, { status: 'cancelada' });
    assert.equal((await t.link(r)).status, 409);
    assert.equal(t.bank.checkouts.get('Slug0001').status, 'canceled');
  } finally {
    t.close();
  }
});

test('cancelar la reserva anula su link en el banco: el cliente ya no lo puede pagar', async () => {
  const t = await setup();
  try {
    const r = t.app.reserve({ status: 'pendiente' });
    await t.link(r);
    require('../src/reservations').changeStatus(t.app.db, r.id, 'cancelada', 1);
    for (let i = 0; i < 100 && t.bank.checkouts.get('Slug0001').status !== 'canceled'; i++) await new Promise((ok) => setTimeout(ok, 20));
    assert.equal(t.bank.checkouts.get('Slug0001').status, 'canceled');
  } finally {
    t.close();
  }
});
