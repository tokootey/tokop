'use strict';

/* WhatsApp por Callbell: con la clave cargada por el dueño de Floty, los mensajes salen por la cuenta de Callbell de la agencia. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openDb, getSettings, setSetting } = require('../src/db');
const { openPlatform } = require('../src/platform');
const whatsapp = require('../src/whatsapp');

const fakeFetch = (ok = true) => {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization, body: JSON.parse(opts.body) });
    return { ok, status: ok ? 200 : 402, json: async () => (ok ? { message: { uuid: 'u1', status: 'enqueued' } } : { error: 'Sin crédito', code: 'whatsapp_wallet_depleted_credit' }) };
  };
  return { calls, restore: () => (global.fetch = original) };
};

test('Callbell: sin plantilla va el texto tal cual; con plantilla, en una línea y con el identificador', async () => {
  const db = openDb(':memory:');
  assert.equal(whatsapp.configured(getSettings(db)), false);
  setSetting(db, 'callbell_token', 'clave-de-prueba');
  assert.equal(whatsapp.configured(getSettings(db)), true);
  const net = fakeFetch();
  try {
    assert.deepEqual(await whatsapp.send(db, '+507 6000-0000', 'Hola\nTe esperamos'), { id: 'u1' });
    setSetting(db, 'callbell_template', 'd980fb66fd5043d3ace1aa06ba044342');
    setSetting(db, 'callbell_channel', '35f6f8cc-b550-4278-a2ea-099f3a4e0730');
    await whatsapp.send(db, '50760000000', 'Hola\nTe esperamos');
  } finally {
    net.restore();
  }
  assert.equal(net.calls[0].url, 'https://api.callbell.eu/v1/messages/send');
  assert.equal(net.calls[0].auth, 'Bearer clave-de-prueba');
  assert.deepEqual(net.calls[0].body, { to: '+50760000000', from: 'whatsapp', type: 'text', content: { text: 'Hola\nTe esperamos' } });
  assert.deepEqual(net.calls[1].body, {
    to: '+50760000000',
    from: 'whatsapp',
    type: 'text',
    content: { text: 'Hola · Te esperamos' },
    channel_uuid: '35f6f8cc-b550-4278-a2ea-099f3a4e0730',
    template_uuid: 'd980fb66fd5043d3ace1aa06ba044342',
    optin_contact: true,
  });
});

test('Callbell: si lo rechaza, avisa con el motivo que da Callbell', async () => {
  const db = openDb(':memory:');
  setSetting(db, 'callbell_token', 'clave-de-prueba');
  const net = fakeFetch(false);
  try {
    await assert.rejects(whatsapp.send(db, '50760000000', 'Hola'), /WhatsApp no lo mandó: Sin crédito/);
  } finally {
    net.restore();
  }
});

test('Callbell: lo carga el dueño por agencia y la clave no vuelve al panel', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rc-callbell-')), 'rentacar.db');
  const platform = openPlatform(openDb(file), file);
  const id = platform.create({ name: 'Ancon', country: 'PA', admin_name: 'Fer', admin_email: 'fer@ancon.test' }).company.id;
  const otra = platform.create({ name: 'Otra', country: 'AR', admin_name: 'Ana', admin_email: 'ana@otra.test' }).company.id;
  assert.throws(() => platform.updateProfile(id, { callbell_template: 'mi plantilla' }), /identificadores de Callbell/);
  const r = platform.updateProfile(id, { callbell_token: ' clave-de-prueba ', callbell_template: 'd980fb66fd5043d3ace1aa06ba044342' });
  assert.equal(r.callbell, 1);
  assert.equal(r.callbell_token, undefined);
  assert.equal(getSettings(platform.get(id).db).callbell_token, 'clave-de-prueba');
  assert.equal(platform.updateProfile(id, { callbell_token: '' }).callbell, 1, 'vacía deja la que está');
  assert.equal(platform.stats(otra).callbell, 0, 'es sólo de esa agencia');
  assert.equal(platform.updateProfile(id, { callbell_token: '-' }).callbell, 0);
});

test('Callbell: el botón WhatsApp abre el chat del cliente; si no está lo agrega, y si Callbell falla devuelve null', async () => {
  const db = openDb(':memory:');
  assert.equal(await whatsapp.chatUrl(db, '50760000000', 'Ana'), null); // sin Callbell
  setSetting(db, 'callbell_token', 'clave-de-prueba');
  const original = global.fetch;
  const chat = 'https://dash.callbell.eu/chat/abc';
  const run = async (...answers) => {
    const calls = [];
    global.fetch = async (url, opts) => {
      calls.push(`${opts.method} ${url}`);
      const [status, data] = answers.shift();
      return { ok: status < 300, status, json: async () => data };
    };
    return { url: await whatsapp.chatUrl(db, '+507 6000-0000', 'Ana'), calls };
  };
  try {
    assert.deepEqual(await run([200, { contact: { conversationHref: chat } }]), { url: chat, calls: ['GET https://api.callbell.eu/v1/contacts/phone/50760000000'] });
    const made = await run([404, {}], [200, { contact: [{ conversationHref: chat }] }]);
    assert.equal(made.url, chat);
    assert.equal(made.calls[1], 'POST https://api.callbell.eu/v1/contacts');
    const denied = await run([401, { error: 'not authorized' }]);
    assert.equal(denied.url, null);
    assert.equal(denied.calls.length, 1);
    assert.equal((await run([200, { contact: { conversationHref: 'https://otro.com/x' } }], [400, {}])).url, null);
  } finally {
    global.fetch = original;
  }
});
