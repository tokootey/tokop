// El voucher se arma con kilómetros incluidos y con km libres (fallaba con "q is not defined").
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8').replace(/\r\n/g, '\n');
const code = src.match(/^function voucherLines\(r\) \{[\s\S]*?\n\}/m)[0];
const armar = new Function(
  'state', 'money', 'num', 'priceRows', 'STATUS_LABEL', 'docTypeOf', 'resInsurance', 'resAddons', 'deductibleText', 'refundPolicyText',
  `${code}; return voucherLines;`
)({ settings: {} }, String, String, () => [], {}, String, () => null, () => [], () => '', () => '');

const reserva = (pricing) => ({ code: 'R-1', status: 'confirmed', days: 3, balance: { due: 1, paid: 0, pending: 1 }, pricing });
const km = (r) => armar(r).sections.flatMap((s) => s.rows).find(([k]) => k === 'Kilometraje')[1];

test('el voucher dice los km incluidos o Libre', () => {
  assert.equal(km(reserva({ km_included: 900 })), '900 km incluidos');
  assert.equal(km(reserva({ km_included: null })), 'Libre');
  assert.equal(km(reserva(undefined)), 'Libre');
});
