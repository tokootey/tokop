'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { neutro, NEUTRO } = require('../public/neutro');
const { openDb, setSetting } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');

test('pasa los textos a español de Panamá sin tocar nombres ni pasados', () => {
  assert.equal(neutro('Si tenés menos de 24 años pagás más. Elegí otro horario.'), 'Si tienes menos de 24 años pagas más. Elige otro horario.');
  assert.equal(neutro('Leelo y firmalo desde el celular'), 'Léelo y fírmalo desde el celular');
  assert.equal(neutro('Solo lo ves vos. Para vos, con vos.'), 'Solo lo ves tú. Para ti, contigo.');
  assert.equal(neutro('ELEGÍ'), 'ELIGE');
  assert.equal(neutro('Licencia de conducir N°'), 'Licencia de conducir / cédula');
  for (const same of ['Andrés Tomás está en Panamá', 'Leí y acepto', 'cobrará después', 'https://x.com/firmar/abc?x=1']) assert.equal(neutro(same), same);
});

// Palabras terminadas como el voseo que no lo son (pasados, futuros y nombres).
const OK = new Set(
  'acá además ahí aquí atrás así allá allí después demás está estás esté más país panamá qué sí tomás andrés nicolás inglés café bebé revés través interés guaraní mié aboné leí prometí será cobrará devolverá podrá sá'.split(' '),
);
test('no queda en la app ninguna palabra en voseo sin su versión', () => {
  const root = path.join(__dirname, '..');
  const files = ['public/app.js', 'public/index.html', 'public/contract-pdf.js'];
  for (const d of ['src', 'src/routes']) for (const f of fs.readdirSync(path.join(root, d))) if (f.endsWith('.js')) files.push(`${d}/${f}`);
  const missing = new Set();
  for (const f of files) {
    const code = fs.readFileSync(path.join(root, f), 'utf8').replace(/^\s*\/\*[\s\S]*?\*\//gm, '').replace(/^\s*(\/\/|\*).*$/gm, '').replace(/[;,{] \/\/ .*$/gm, '');
    for (const w of code.match(/\p{L}+/gu)) {
      const l = w.toLowerCase();
      if (/(á|é|í|ás|és|ís)$/.test(l) && !OK.has(l) && !NEUTRO[l]) missing.add(`${l} (${f})`);
    }
  }
  assert.deepEqual([...missing], [], 'Agregalas en public/neutro.js, o en OK si no son voseo');
});

test('la página sale marcada sólo con el ajuste prendido, y el mensaje de WhatsApp sale pasado', async () => {
  const db = openDb(':memory:');
  ensureAdmin(db);
  const server = createApp(db).listen(0);
  const realFetch = global.fetch;
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const html = async (p) => (await realFetch(base + p)).text();
    for (const p of ['/', '/reservar', '/firmar/x']) assert.ok(!(await html(p)).includes('data-neutro'), p);
    const sent = [];
    global.fetch = async (_u, o) => (sent.push(JSON.parse(o.body).content.text), { ok: true, json: async () => ({ message: { uuid: 'x' } }) });
    setSetting(db, 'callbell_token', 'prueba');
    const { send } = require('../src/whatsapp');
    await send(db, '+50760000000', 'Leelo acá');
    setSetting(db, 'neutral_spanish', '1');
    await send(db, '+50760000000', 'Leelo acá');
    assert.deepEqual(sent, ['Leelo acá', 'Léelo acá']);
    for (const p of ['/', '/reservar', '/firmar/x']) assert.ok((await html(p)).includes('<html lang="es" data-neutro'), p);
  } finally {
    global.fetch = realFetch;
    server.close();
  }
});
