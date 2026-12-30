'use strict';

/* Pantallas del panel: doble envío de reservas, reintento sin repetir el cliente, textos escapados en el contrato y avisos de error. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// app.js es un script de navegador: se toman los pedazos a probar y se arman con lo mínimo alrededor.
const src = fs.readFileSync(process.env.APP_JS || path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const cut = (re) => (src.match(re) || [''])[0];
const once = cut(/^function onSubmitOnce\([\s\S]*?\n\}/m);
const submitOf = (first) => cut(new RegExp(`(?:  let created = null;.*\\n)?  (?:form\\.addEventListener\\('submit', |onSubmitOnce\\(form, )async \\(e\\) => \\{\\n(?:    e\\.preventDefault\\(\\);\\n)?    const ${first} = [\\s\\S]*?\\n  \\}\\);`));

/** Arma el envío de un formulario con `scope` como variables de afuera; devuelve `enviar()`. */
function armar(first, scope) {
  let listener;
  const form = { ...scope.form, addEventListener: (_t, fn) => (listener = fn), querySelector: () => null };
  const code = submitOf(first);
  assert.ok(code, 'se encontró el envío en app.js');
  const all = { ...scope, form };
  new Function(...Object.keys(all), `${once}\n${code}`)(...Object.values(all));
  return () => listener({ preventDefault() {}, submitter: { dataset: { status: 'pendiente' } } });
}
const lento = () => new Promise((r) => setTimeout(r, 5));
const val = (value) => ({ value });

/** La reserva rápida con un cliente nuevo; `reservar` hace de servidor para POST /reservations. */
function rapida(reservar) {
  const calls = [];
  const api = (method) => async (p, body) => {
    calls.push([method, p, body]);
    await lento();
    return p === '/reservations' ? reservar(calls) : { id: 7, ...body };
  };
  const form = { name: val('Ana Prueba'), phone: val(''), doc: val('8-1-1'), place: val('1') };
  const nada = () => {};
  const enviar = armar('send', {
    form, calls, POST: api('POST'), PUT: api('PUT'), GET: async () => [], run: (fn) => fn(), $: () => null, location: {},
    lookup: async () => {}, known: null, cars: [{ id: 3, category_id: 1 }], sel: { vehicle: 3 }, docKey: (d) => d, proOn: () => true, noTariff: () => false,
    agreed: () => null, shifts: false, showErr: nada, validPhone: () => true, phoneError: nada, isPast: () => false, from: new Date(), to: new Date(),
    byCat: true, localISO: String, hotelFrom: nada, pickedSurcharges: () => [], discount: () => 0, terms: () => ({}), addDays: (d) => d, planningFrom: null, branches: [],
  });
  return { calls, enviar, form };
}
const veces = (calls, method, p) => calls.filter(([m, x]) => m === method && x.startsWith(p)).length;

test('reserva rápida: un doble toque guarda una sola reserva y un solo cliente', async () => {
  const { calls, enviar } = rapida(() => ({ id: 1 }));
  await Promise.all([enviar(), enviar()]);
  await enviar(); // y otro toque mientras cambia la pantalla
  assert.equal(veces(calls, 'POST', '/reservations'), 1);
  assert.equal(veces(calls, 'POST', '/customers'), 1);
});

test('reserva rápida: si la reserva falla, al reintentar se usa el cliente ya cargado, con los datos corregidos', async () => {
  let falla = true;
  const { calls, enviar, form } = rapida(() => {
    if (falla) throw new Error('Sin disponibilidad');
    return { id: 1 };
  });
  await assert.rejects(enviar(), /Sin disponibilidad/);
  falla = false;
  form.name.value = 'Ana Pruebas';
  await enviar();
  assert.equal(veces(calls, 'POST', '/customers'), 1);
  assert.equal(calls.find(([m]) => m === 'PUT')[2].full_name, 'Ana Pruebas');
  assert.equal(calls.at(-1)[2].customer_id, 7);
});

test('reserva con más opciones: un doble toque guarda una sola', async () => {
  let n = 0;
  const f = { pickup_at: '2027-01-10T10:00', extras: [], hotel: {} };
  const enviar = armar('status', {
    form: {}, POST: async () => (n++, await lento(), { id: 1 }), run: (fn) => fn(), $: () => null, $$: () => [], location: {}, sel: { category_id: 1, customer_id: 2 },
    preName: '', params: () => f, isPast: () => false, quotes: [{ id: 1, available: 2 }], termsOf: () => ({}),
  });
  await Promise.all([enviar(), enviar()]);
  assert.equal(n, 1);
});

test('contrato impreso: los nombres de la promoción y de la sucursal van escapados', () => {
  const code = cut(/  const priceRows = \[\n[\s\S]*?\n  \]\.filter\(Boolean\);/);
  const esc = new Function(`${cut(/^const esc = [\s\S]*?;$/m)} return esc;`)();
  const q = { promo_discount: 5, promo: { name: '<img src=x>' }, branch_fees: [{ name: '<b>Centro', amount: 1 }] };
  const rows = new Function('r', 'q', 'esc', 'money', 'agreedRows', 'baseLabel', 'taxRows', `${code} return priceRows;`)({}, q, esc, String, () => null, String, () => []);
  assert.equal(rows.length, 2);
  for (const [label] of rows) assert.ok(!label.includes('<'), label);
});

test('datos del cliente (/datos): sin conexión se le avisa que no se guardó', async () => {
  const code = cut(/  form\.addEventListener\('submit', async \(e\) => \{\n    e\.preventDefault\(\);\n    const empty = d\.missing[\s\S]*?\n  \}\);/);
  assert.ok(code);
  let listener;
  const status = { textContent: 'Foto recibida.' };
  const scope = {
    form: { addEventListener: (_t, fn) => (listener = fn) }, status, d: { missing: [], no_drive: true }, done: new Set(['pasaporte']), L: (es) => es, url: '/x', empresaQuery: () => '', esc: String,
    fetch: async () => { throw new TypeError('Failed to fetch'); },
  };
  new Function(...Object.keys(scope), code)(...Object.values(scope));
  await listener({ preventDefault() {} }).catch(() => {});
  assert.match(status.textContent, /No se pudo guardar/);
});
