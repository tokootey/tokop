'use strict';

/* Auditoría de seguridad: la cantidad de un adicional es un entero de 1 a 99, venga lo que venga. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb } = require('../src/db');
const { computeQuote } = require('../src/pricing');

test('la cantidad de un adicional queda entre 1 y 99 y sin decimales', () => {
  const db = openDb(':memory:');
  try {
    db.exec(`INSERT INTO categories (id, code, name, daily_rate) VALUES (900, 'ECOX', 'Económico', 50);
      INSERT INTO extras (id, code, name, price, charge_type) VALUES (900, 'SILLAX', 'Silla de bebé', 10, 'fijo');`);
    const qty = (quantity) =>
      computeQuote(db, { category_id: 900, pickup_at: '2027-03-01T10:00', return_at: '2027-03-03T10:00', extras: [{ extra_id: 900, quantity }] }).extras[0].quantity;
    assert.equal(qty(2), 2);
    assert.equal(qty(-5), 1);
    assert.equal(qty(0), 1);
    assert.equal(qty(2.7), 2);
    assert.equal(qty(1e9), 99);
    assert.equal(qty('abc'), 1);
  } finally {
    db.close();
  }
});
