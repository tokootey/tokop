'use strict';
// Pedido de Fede (21/12): pasar a un chofer a otro auto o turno desde Asignaciones sin que quede en los dos; el que tenía ese turno pasa a baja.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const T = require('../src/turnos');
const { fmtLocal, nowLocal, parseLocal } = require('../src/util');

const day = (n) => {
  const d = parseLocal(nowLocal());
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)).slice(0, 10);
};
function fleet() {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', shift_board: '1' })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const car = (plate) => id("INSERT INTO vehicles (plate, category_id, km, fuel) VALUES (?, ?, 1000, 8)", plate, cat);
  const who = (name) => id('INSERT INTO customers (full_name, doc_number) VALUES (?, ?)', name, name);
  const rent = (vehicle_id, name, shift) => {
    const start = `${day(-2)}T${shift === 'noche' ? '19:00' : '07:00'}`;
    const r = R.createReservation(db, { customer_id: who(name), category_id: cat, vehicle_id, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift });
    R.checkout(db, r.id, { vehicle_id, out_at: start, out_km: 1000, out_fuel: 8 });
    return r.id;
  };
  const cell = (plate, shift) => T.board(db, {}).vehicles.find((v) => v.plate === plate)[shift];
  return { db, car, who, rent, cell };
}

test('pasar a un chofer a otro auto: sale del anterior, sigue con su alquiler y el que tenía el turno pasa a baja', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const b = f.car('AA 2');
  const ana = f.rent(a, 'Ana', 'manana');
  const beto = f.rent(b, 'Beto', 'manana');
  f.rent(b, 'Caro', 'noche');
  const antes = R.getReservation(f.db, ana).periods.length;

  assert.throws(() => T.reassign(f.db, { reservation_id: ana, vehicle_id: b, shift: 'manana', in_km: 1100, in_fuel: 8 }), /lo tiene Beto/);
  T.reassign(f.db, { reservation_id: ana, vehicle_id: b, shift: 'manana', in_km: 1100, in_fuel: 8, replace_reason: 'Lo reemplazó Ana', replace_km: 1200, replace_fuel: 6 }, 1);

  assert.deepEqual([f.cell('AA 1', 'manana').state, f.cell('AA 2', 'manana').name, f.cell('AA 2', 'noche').name], ['libre', 'Ana', 'Caro']);
  const r = R.getReservation(f.db, ana);
  assert.equal(r.periods.length, antes, 'mismo alquiler y cuenta');
  assert.equal(R.getReservation(f.db, beto).status, 'finalizada');
  assert.equal(f.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(a).status, 'disponible');

  // La lista de choferes: con su auto y turno, y Beto ya sin auto.
  const list = T.drivers(f.db);
  const of = (n) => list.find((x) => x.full_name === n).rental;
  assert.deepEqual([of('Ana').plate, of('Ana').shift, of('Beto')], ['AA 2', 'manana', null]);
  // Beto quedó debiendo: la lista trae su alquiler terminado para poder cobrarle (pedido de César, 24/12).
  const debe = list.find((x) => x.full_name === 'Beto').owed;
  assert.deepEqual([debe.id, debe.pending > 0, list.find((x) => x.full_name === 'Ana').owed], [beto, true, null]);
});

test('pasar a otro turno de otro auto libre cambia el turno; al mismo auto y turno, no', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const b = f.car('AA 2');
  const ana = f.rent(a, 'Ana', 'manana');
  assert.throws(() => T.reassign(f.db, { reservation_id: ana, vehicle_id: a, shift: 'manana' }), /ya tiene ese auto/);
  T.reassign(f.db, { reservation_id: ana, vehicle_id: b, shift: 'noche', in_km: 1100, in_fuel: 8 }, 1);
  assert.deepEqual([f.cell('AA 1', 'manana').state, f.cell('AA 2', 'noche').name, R.getReservation(f.db, ana).shift], ['libre', 'Ana', 'noche']);
});

test('opción 2: el día libre del chofer no se cobra, deja el turno libre en el calendario y avisa en Hoy', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const hoy = parseLocal(`${day(0)}T12:00`).getDay();
  const start = `${day(-2)}T07:00`;
  const r = R.createReservation(f.db, { customer_id: f.who('Ana'), category_id: 1, vehicle_id: a, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana', rest_weekday: hoy });
  R.checkout(f.db, r.id, { vehicle_id: a, out_at: start, out_km: 1000, out_fuel: 8 });
  C.renew(f.db, r.id, `${day(0)}T12:00`);
  const free = R.getReservation(f.db, r.id).periods.find((p) => p.start_at.startsWith(day(0)));
  assert.equal(free.amount, 0, 'su día libre vale 0');
  assert.equal(f.cell('AA 1', 'manana').rest, true);
  const c = C.dashboardChoferes(f.db, R.getReservation, day(0));
  assert.deepEqual(c.rest_days.map((x) => [x.customer_name, x.when]), [['Ana', 'hoy']]);
});

test('cubre de noche: recibe a las 19 y devuelve a las 7 del día siguiente', () => {
  const f = fleet();
  setSetting(f.db, 'cover_rate', '30000');
  const ana = f.rent(f.car('AA 1'), 'Ana', 'noche');
  T.addCover(f.db, ana, { customer_id: f.who('Beto'), from: day(0), to: day(0) });
  const k = f.db.prepare("SELECT pickup_at, return_at FROM reservations WHERE source = 'cubre'").get();
  assert.deepEqual([k.pickup_at, k.return_at], [`${day(0)}T19:00`, `${day(1)}T07:00`]);
});

test('pausar a un chofer: queda marcado con su motivo, pide motivo y al reanudar se limpia; el alquiler no cambia', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana');
  const id = f.db.prepare('SELECT customer_id FROM reservations WHERE id = ?').get(ana).customer_id;
  assert.throws(() => T.pauseDriver(f.db, id, { reason: '  ' }), /motivo/);
  assert.throws(() => T.pauseDriver(f.db, 9999, { reason: 'x' }), /No existe/);
  T.pauseDriver(f.db, id, { reason: 'Morosidad' });
  const p = T.drivers(f.db).find((x) => x.id === id);
  assert.equal(p.paused_reason, 'Morosidad');
  assert.equal(p.rental.status, 'en_curso');
  T.pauseDriver(f.db, id, { paused: false });
  assert.equal(T.drivers(f.db).find((x) => x.id === id).paused_reason, null);
});
