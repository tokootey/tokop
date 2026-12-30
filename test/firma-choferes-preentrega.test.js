'use strict';

/* Decisiones de Mateo (30/12): en choferes la firma sigue valiendo al entregar y al renovar; con el contrato ya firmado, la pre-entrega arranca el alquiler. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { ensureAdmin } = require('../src/app');
const { seed } = require('../src/seed');
const { fmtLocal } = require('../src/util');
const R = require('../src/reservations');
const D = require('../src/delivery');
const C = require('../src/choferes');

const PNG = `data:image/png;base64,${Buffer.from('\x89PNG\r\n\x1a\n-firma-', 'latin1').toString('base64')}`;
const TERMS = [{ title: '1. OBJETO', body: 'Se alquila el auto.' }];
const CLIENT = { ip: '1.1.1.1', userAgent: 'x' };
const GOOD = { name: 'Ana López', doc: '30111222', accepted: true, image: PNG };

function setup(mode) {
  const db = openDb(':memory:');
  ensureAdmin(db);
  seed(db);
  setSetting(db, 'pro_features', '1');
  if (mode) setSetting(db, 'business_mode', mode);
  const cars = db.prepare('SELECT id, category_id, km FROM vehicles ORDER BY id').all();
  const car = cars[0];
  const other = cars.find((c) => c.id !== car.id && c.category_id === car.category_id);
  const customer = db.prepare('SELECT id FROM customers ORDER BY id').get().id;
  const at = (days, hour = 10) => {
    const d = new Date();
    d.setHours(hour, 0, 0, 0);
    d.setDate(d.getDate() + days);
    return fmtLocal(d);
  };
  const book = (from, to) => R.createReservation(db, { customer_id: customer, category_id: car.category_id, vehicle_id: car.id, pickup_at: from, return_at: to, status: 'confirmada', allow_overbooking: true });
  const signed = (r) => {
    const s = D.requestSignature(db, r.id, TERMS, { company_name: 'X' }, null);
    D.sign(db, s.token, GOOD, CLIENT);
    return D.stateOf(db, R.getReservation(db, r.id));
  };
  return { db, car, other, at, book, signed };
}

test('choferes: la firma sigue valiendo después de entregar y de renovar el período; cambiar de auto la vence', () => {
  const { db, car, other, at, book, signed } = setup('choferes');
  setSetting(db, 'rent_period', 'semana');
  const r = book(at(-10, 8), at(-3, 8));
  assert.equal(signed(r).stale, false);
  R.checkout(db, r.id, { out_at: at(-10, 9), out_km: car.km, out_fuel: 8 }, 1);
  C.renew(db, r.id, at(0, 12));
  const now = R.getReservation(db, r.id);
  assert.ok(now.return_at !== r.return_at || now.total !== r.total, 'la entrega y los períodos corrieron la fecha o el total');
  assert.equal(D.stateOf(db, now).stale, false);
  assert.ok(D.stateOf(db, now).signed_at);
  if (other) {
    R.changeVehicle(db, r.id, { vehicle_id: other.id, in_km: car.km, in_fuel: 8, out_fuel: 8 }, 1);
    assert.equal(D.stateOf(db, R.getReservation(db, r.id)).stale, true, 'otro auto es otro contrato');
  }
});

test('modo turístico: cambiar la fecha de devolución sigue venciendo la firma', () => {
  const { db, at, book, signed } = setup();
  const r = book(at(105), at(106));
  assert.equal(signed(r).stale, false);
  db.prepare('UPDATE reservations SET return_at = ? WHERE id = ?').run(at(107), r.id);
  assert.equal(D.stateOf(db, R.getReservation(db, r.id)).stale, true);
});

test('pre-entrega con el contrato ya firmado: el alquiler arranca en el momento; si la entrega no se puede hacer, no queda nada guardado', () => {
  const { db, car, at, book, signed } = setup();
  const r = book(at(0, 8), at(2, 8));
  signed(r);
  const pre = { vehicle_id: car.id, left_place: 'Aeropuerto, lugar 45', out_km: car.km, out_fuel: 6, terms: TERMS };

  // El auto figura alquilado: la entrega falla y la pre-entrega no queda a medias.
  db.prepare("UPDATE vehicles SET status = 'alquilado' WHERE id = ?").run(car.id);
  assert.throws(() => D.preDeliver(db, r.id, pre, { company_name: 'X' }, null));
  assert.equal(D.stateOf(db, R.getReservation(db, r.id)).pre_delivery, null);
  assert.equal(R.getReservation(db, r.id).status, 'confirmada');
  db.prepare("UPDATE vehicles SET status = 'disponible' WHERE id = ?").run(car.id);

  const s = D.preDeliver(db, r.id, pre, { company_name: 'X' }, null);
  assert.equal(s.started, true);
  const now = R.getReservation(db, r.id);
  assert.equal(now.status, 'en_curso');
  assert.equal(now.contract.out_fuel, 6);
  assert.ok(D.stateOf(db, now).signed_at, 'la firma sigue puesta');
  assert.equal(D.stateOf(db, now).stale, false);
});
