'use strict';

/* Cada aviso del banco queda en el registro del servidor, aunque no se pueda leer o el cobro no se anote. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { start } = require('./etapa2-helper');
const { setSetting } = require('../src/db');

test('los avisos del banco quedan anotados, sin datos del cliente ni de la tarjeta', async (t) => {
  const app = await start();
  const r = app.reserve({ name: 'Ana', status: 'pendiente' });
  const checkout = { slug: 'Slug0001', status: 'finished', metadatas: { payment_reference: r.code }, transactions: [{ id: 71, type: 'sale', status: 'approved', amount: 100 }] };
  const bank = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(req.url === '/oauth/token' ? { access_token: 't0k3n' } : { data: checkout }));
  });
  await new Promise((ok) => bank.listen(0, ok));
  const lines = [];
  t.mock.method(console, 'log', (l) => lines.push(String(l)));
  const notify = async (body, type = 'application/json') => {
    const before = lines.filter((l) => l.startsWith('[aviso del banco]')).length;
    const { status } = await fetch(`${app.base}/api/public/pagos/neopayment?empresa=ancon`, { method: 'POST', headers: { 'Content-Type': type }, body });
    // La línea se escribe al cerrarse la respuesta, un instante después de que el banco la recibe.
    for (let i = 0; i < 100 && lines.filter((l) => l.startsWith('[aviso del banco]')).length === before; i++) await new Promise((ok) => setTimeout(ok, 10));
    return { status, line: JSON.parse(lines.filter((l) => l.startsWith('[aviso del banco]')).at(-1).slice('[aviso del banco] '.length)) };
  };
  try {
    setSetting(app.db, 'neo_host', `http://127.0.0.1:${bank.address().port}`);
    setSetting(app.db, 'neo_client_id', 'cliente');
    setSetting(app.db, 'neo_client_secret', 'secreto');
    app.db.prepare("UPDATE reservations SET pay_slug = 'Slug0001' WHERE id = ?").run(r.id);

    // El banco dice un estado que no se anota: contesta 200, pero queda escrito cuál fue.
    const ok = await notify(JSON.stringify({ card_number: '559760******5230', holder: 'Ana Pérez', metadatas: { checkout_slug: 'Slug0001' } }));
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.line.respuesta, ok.line.link, ok.line.empresa, ok.line.metadatas], [200, 'Slug0001', 'ancon', ['checkout_slug']]);
    assert.match(lines.find((l) => l.startsWith('[consulta al banco]')), /71 sale approved/);
    assert.doesNotMatch(lines.join('\n'), /5230|Ana Pérez|secreto|t0k3n/);

    // Un código desconocido, un cuerpo cortado y otro formato también quedan.
    assert.equal((await notify('{"slug":"Otro0001"}')).line.respuesta, 404);
    assert.equal((await notify('{"slug":')).line.respuesta, 400);
    const form = await notify('slug=Slug0001', 'application/x-www-form-urlencoded');
    assert.deepEqual([form.line.respuesta, form.line.tipo], [404, 'application/x-www-form-urlencoded']);
    // null en metadatas no rompe el registro.
    assert.equal((await notify('{"slug":"Otro0001","metadatas":null}')).line.link, 'Otro0001');
  } finally {
    bank.close();
    await app.close();
  }
});
