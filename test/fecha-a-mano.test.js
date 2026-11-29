'use strict';

/* Ajuste date_typing (Ancon, 26/11): la fecha escrita a mano como DD/MM/AAAA sólo vale si existe. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// app.js es un script de navegador: se toma sólo la función, que no depende de nada más.
const src = fs.readFileSync(path.join(__dirname, '../public/app.js'), 'utf8');
const typedDate = new Function(`${src.match(/function typedDate\(digits\) \{[\s\S]*?\n\}/)[0]}; return typedDate;`)();

test('fecha a mano: acepta fechas que existen y rechaza las que no', () => {
  assert.equal(typedDate('09121990'), '1990-12-09');
  assert.equal(typedDate('29022028'), '2028-02-29', 'bisiesto');
  assert.equal(typedDate('29022027'), '', '29/02 de un año que no es bisiesto');
  assert.equal(typedDate('31042026'), '', 'abril tiene 30 días');
  assert.equal(typedDate('12131990'), '', 'mes 13');
  assert.equal(typedDate('0912199'), '', 'incompleta');
  assert.equal(typedDate('01011899'), '', 'antes de 1900');
});
