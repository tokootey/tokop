'use strict';

/* Pedidos de Fede (Rental Driver, 26/12): cambiar el día libre con el alquiler en curso, y que la reserva de un cubre muestre sus jornadas y las fotos de los cambios de turno. */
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
const rateOf = (d) => ([0, 5, 6].includes(parseLocal(`${d}T12:00`).getDay()) ? 40000 : 30000);

function setup() {
  const db = openDb(':memory:');
  for (const [k, v] of Object.entries({ business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', shift_board: '1', cover_rate: '30000', cover_weekend_rate: '40000' })) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const car = id("INSERT INTO vehicles (plate, category_id, km, fuel) VALUES ('AA 1', ?, 1000, 8)", cat);
  const who = (name) => id('INSERT INTO customers (full_name, doc_number) VALUES (?, ?)', name, name);
  const start = `${day(-2)}T07:00`;
  const r = R.createReservation(db, { customer_id: who('Ana'), category_id: cat, vehicle_id: car, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana', day_rate: 58000 });
  R.checkout(db, r.id, { vehicle_id: car, out_at: start, out_km: 1000, out_fuel: 8 });
  return { db, ana: r.id, who, car };
}

test('día libre con el alquiler en curso: cambia para las jornadas que vienen, no para las ya cargadas', () => {
  const { db, ana } = setup();
  const before = R.getReservation(db, ana).periods.map((p) => p.amount);
  const tomorrow = parseLocal(`${day(1)}T12:00`).getDay();
  const r = T.setRestDay(db, ana, { rest_weekday: String(tomorrow) }, 1);
  assert.equal(r.rest_weekday, tomorrow);
  assert.deepEqual(r.periods.map((p) => p.amount), before, 'lo ya cargado no se toca');
  C.renewDue(db, `${day(2)}T23:00`);
  const byDay = Object.fromEntries(R.getReservation(db, ana).periods.map((p) => [p.start_at.slice(0, 10), p.amount]));
  assert.deepEqual([byDay[day(1)], byDay[day(2)]], [0, 58000], 'mañana es libre y pasado se cobra');
  assert.equal(T.setRestDay(db, ana, { rest_weekday: '' }, 1).rest_weekday, null, 'también se puede dejar sin día libre');
  assert.ok(R.getReservation(db, ana).log.some((l) => l.action === 'dia_libre_cambiado'));
});

test('la reserva de un cubre muestra sus jornadas y las fotos de los cambios de turno de esos días', () => {
  const { db, ana, who } = setup();
  T.addCover(db, ana, { customer_id: who('Beto'), from: day(-1), to: day(0) });
  const coverId = db.prepare('SELECT cover_id FROM shift_covers').get().cover_id;
  const photo = (name, at) => db.prepare("INSERT INTO reservation_files (reservation_id, stage, mime, name, path, size, created_at) VALUES (?, 'turno', 'image/jpeg', ?, ?, 1, ?)").run(ana, name, name, at);
  photo('antes.jpg', `${day(-2)} 19:05:00`); // de antes del cubre
  photo('suya.jpg', `${day(-1)} 19:05:00`);
  const cover = R.getReservation(db, coverId);
  assert.deepEqual(cover.cover_days.map((p) => [p.start_at, p.end_at, p.amount]), [-1, 0].map((n) => [`${day(n)}T07:00`, `${day(n)}T19:00`, rateOf(day(n))]));
  assert.equal(cover.cover_days.reduce((a, p) => a + p.amount, 0), cover.total);
  assert.deepEqual(cover.files.map((f) => [f.name, f.shared]), [['suya.jpg', 1]]);
  assert.equal(R.getReservation(db, ana).cover_days, undefined, 'el alquiler del titular sigue igual');
  assert.equal(R.getReservation(db, ana).files.length, 2);
});

test('cambio de auto a mitad de semana: los días usados quedan al precio del viejo y los que faltan al del nuevo', () => {
  const { db, who, car } = setup();
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('X', 'XL', 80000)");
  const newCar = (plate, c) => id('INSERT INTO vehicles (plate, category_id, km, fuel) VALUES (?, ?, 500, 8)', plate, c);
  let n = 0;
  // Semana de 7 días que empezó hace 2: van 3 días y faltan 4.
  const week = (extra = {}) => {
    const c = db.prepare('SELECT category_id FROM vehicles WHERE id = ?').get(car).category_id;
    const from = newCar(`W ${++n}`, c);
    const start = `${day(-2)}T00:00`;
    const r = R.createReservation(db, { customer_id: who(`Chofer ${n}`), category_id: c, vehicle_id: from, pickup_at: start, return_at: C.addPeriod(start, 'semana'), status: 'confirmada', shift: 'manana', ...extra });
    R.checkout(db, r.id, { vehicle_id: from, out_at: start, out_km: 500, out_fuel: 8 });
    return r.id;
  };
  const change = (rid, to) => R.changeVehicle(db, rid, { vehicle_id: to, in_km: 600, in_fuel: 8, out_km: 500, out_fuel: 8 }, 1);
  const amounts = (r) => r.periods.map((p) => p.amount);

  const a = week();
  C.freeDays(db, R.getReservation(db, a), { from: day(3), to: day(3), reason: 'Roto' }, 1);
  const r = change(a, newCar('N 1', cat));
  assert.deepEqual(amounts(r), [58000, 58000, 58000, 80000, 80000, 0, 80000], 'el día descontado sigue en 0');
  assert.equal(r.total, 58000 * 3 + 80000 * 3);
  assert.equal(r.balance.due_today, 58000 * 3, 'hasta hoy debe solo los días usados');
  C.renewDue(db, `${day(5)}T12:00`);
  assert.equal(R.getReservation(db, a).periods[7].amount, 80000, 'la semana siguiente sigue al precio del nuevo');

  const own = change(week({ day_rate: 50000 }), newCar('N 2', cat));
  assert.deepEqual(amounts(own), Array(7).fill(50000), 'con precio propio del chofer no cambia nada');
  const same = db.prepare('SELECT category_id FROM vehicles WHERE id = ?').get(car).category_id;
  assert.deepEqual(amounts(change(week({ price_override: 350000 }), newCar('N 3', same))), Array(7).fill(50000), 'mismo precio de lista: el precio acordado no se toca');
});

test('auto mandado al taller por un chofer: sigue en el taller cuando el del otro turno también lo deja', () => {
  const { db, ana, who, car } = setup();
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const status = () => db.prepare('SELECT status FROM vehicles WHERE id = ?').get(car).status;
  const night = `${day(-2)}T19:00`;
  const beto = R.createReservation(db, { customer_id: who('Beto'), category_id: 1, vehicle_id: car, pickup_at: night, return_at: C.addPeriod(night, 'dia'), status: 'confirmada', shift: 'noche', day_rate: 50000 });
  R.checkout(db, beto.id, { vehicle_id: car, out_at: night, out_km: 1000, out_fuel: 8 });
  const [b, c] = ['AA 2', 'AA 3'].map((plate) => id("INSERT INTO vehicles (plate, category_id, km, fuel) VALUES (?, 1, 500, 8)", plate));
  R.changeVehicle(db, ana, { vehicle_id: b, in_km: 1000, in_fuel: 8, out_km: 500, out_fuel: 8, send_to_maintenance: true, notes: 'Frenos' }, 1);
  assert.equal(status(), 'mantenimiento');
  R.changeVehicle(db, beto.id, { vehicle_id: c, in_km: 1000, in_fuel: 8, out_km: 500, out_fuel: 8 }, 1);
  assert.equal(status(), 'mantenimiento', 'antes volvía a figurar libre');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance WHERE vehicle_id = ? AND status = 'abierto'").get(car).n, 1);
});
