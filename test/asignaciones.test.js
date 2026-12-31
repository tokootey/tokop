'use strict';
// Pedido de Rental Driver (19 y 20/12): calendario con el chofer de día y de noche de cada auto, cambio de turno, cubre y baja.
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting, getSettings } = require('../src/db');
const R = require('../src/reservations');
const C = require('../src/choferes');
const T = require('../src/turnos');
const { availableVehicles, isVehicleFree } = require('../src/availability');
const { computeStats } = require('../src/routes/stats');
const { fmtLocal, nowLocal, parseLocal } = require('../src/util');

const day = (n) => {
  const d = parseLocal(nowLocal());
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)).slice(0, 10);
};
const rateOf = (d) => ([0, 5, 6].includes(parseLocal(`${d}T12:00`).getDay()) ? 40000 : 30000);
function fleet(extra = {}) {
  const db = openDb(':memory:');
  const all = { business_mode: 'choferes', rent_period: 'dia', pay_modes: '1', quick_delivery: '1', shift_board: '1', cover_rate: '30000', cover_weekend_rate: '40000', cash_day_discount_pct: '5', ...extra };
  for (const [k, v] of Object.entries(all)) setSetting(db, k, v);
  const id = (sql, ...a) => Number(db.prepare(sql).run(...a).lastInsertRowid);
  const cat = id("INSERT INTO categories (code, name, daily_rate) VALUES ('C', 'CONFORT', 58000)");
  const car = (plate, status = 'disponible') => id("INSERT INTO vehicles (plate, category_id, km, fuel, status) VALUES (?, ?, 1000, 8, ?)", plate, cat, status);
  const who = (name) => id("INSERT INTO customers (full_name, doc_number) VALUES (?, ?)", name, name);
  const rent = (vehicle_id, name, shift, from = day(-2)) => {
    const start = `${from}T${shift === 'noche' ? '19:00' : '07:00'}`;
    const r = R.createReservation(db, { customer_id: who(name), category_id: cat, vehicle_id, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift });
    R.checkout(db, r.id, { vehicle_id, out_at: start, out_km: 1000, out_fuel: 8 });
    return r.id;
  };
  const cell = (plate, shift, date) => T.board(db, { date }).vehicles.find((v) => v.plate === plate)[shift];
  return { db, car, who, rent, cell, get: (x) => R.getReservation(db, x) };
}

test('el calendario dice quién tiene cada turno, qué está libre y qué está en el taller', () => {
  const f = fleet();
  const a = f.car('AA 1');
  f.car('AA 2', 'mantenimiento');
  f.rent(a, 'Ana', 'manana');
  assert.deepEqual([f.cell('AA 1', 'manana').name, f.cell('AA 1', 'noche').state, f.cell('AA 2', 'manana').state], ['Ana', 'libre', 'taller']);
  assert.equal(f.cell('AA 1', 'manana', day(5)).name, 'Ana', 'sigue hasta que devuelva el auto');
  assert.equal(f.cell('AA 1', 'manana', day(-4)).state, 'libre', 'antes de empezar');
  setSetting(f.db, 'shift_board', '0');
  assert.throws(() => T.board(f.db, {}), /no tiene activado/);
});

test('nueva reserva: ofrece solo los autos que tienen ese turno libre, aunque la jornada cargada del otro chofer termine antes', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const b = f.car('AA 2');
  const ana = f.rent(a, 'Ana', 'manana');
  const next = { pickup_at: `${day(3)}T07:00`, return_at: `${day(9)}T19:00` };
  const free = (shift) => availableVehicles(f.db, { category_id: 1, ...next, shift }).map((v) => v.plate);
  assert.deepEqual([free('manana'), free('noche'), free(null)], [['AA 2'], ['AA 1', 'AA 2'], ['AA 2']]);
  assert.throws(() => R.createReservation(f.db, { customer_id: f.who('Beto'), category_id: 1, vehicle_id: a, ...next, shift: 'manana' }), /no está disponible/);
  assert.equal(isVehicleFree(f.db, { vehicle_id: b, ...next, shift: 'manana' }), true);
  T.dropOut(f.db, ana, { reason: 'Se va', km: 1000, fuel: 8 });
  assert.deepEqual(free('manana'), ['AA 1', 'AA 2'], 'al dar de baja queda libre');
  const c = f.rent(a, 'Caro', 'manana');
  setSetting(f.db, 'shift_board', '0');
  assert.deepEqual(free('manana'), ['AA 1', 'AA 2'], 'sin el calendario, como siempre');
  assert.ok(c);
});

test('baja: pide el motivo, deja el turno libre y no toca al del otro turno', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana');
  f.rent(a, 'Beto', 'noche');
  assert.throws(() => T.dropOut(f.db, ana, { km: 1100, fuel: 8 }), /motivo/);
  const r = T.dropOut(f.db, ana, { reason: 'No paga', km: 1100, fuel: 8 });
  assert.equal(r.status, 'finalizada');
  assert.ok(r.balance.pending > 0, 'lo que debe queda');
  assert.match(f.get(ana).log.at(-1).detail, /No paga/);
  assert.deepEqual([f.cell('AA 1', 'manana').state, f.cell('AA 1', 'noche').name], ['libre', 'Beto']);
  assert.equal(f.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(a).status, 'alquilado');
});

test('baja de una reserva que todavía no salió: se cancela', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const r = R.createReservation(f.db, { customer_id: f.who('Ana'), category_id: 1, vehicle_id: a, pickup_at: `${day(1)}T07:00`, return_at: `${day(7)}T19:00`, status: 'confirmada', shift: 'manana' });
  assert.equal(f.cell('AA 1', 'manana', day(2)).state, 'reservado');
  assert.equal(T.dropOut(f.db, r.id, { reason: 'Se arrepintió' }).status, 'cancelada');
  assert.equal(f.cell('AA 1', 'manana', day(2)).state, 'libre');
});

test('cambiar de turno: desde mañana corre con el horario y la tarifa nuevos, y si está ocupado no deja', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana');
  C.renewDue(f.db, `${day(0)}T23:00`);
  const before = f.get(ana);
  assert.equal(before.periods.length, 3);
  const r = T.moveShift(f.db, ana, { from: day(1), day_rate: 50000 }, 1, `${day(0)}T15:00`);
  assert.deepEqual([r.shift, r.periods.length, r.total, r.periods.at(-1).end_at], ['noche', 3, before.total, `${day(1)}T19:00`]);
  C.renew(f.db, ana, `${day(1)}T22:30`);
  assert.deepEqual([f.get(ana).periods.at(-1).start_at, f.get(ana).periods.at(-1).amount], [`${day(1)}T19:00`, 50000]);
  f.rent(a, 'Beto', 'manana', day(-1));
  assert.throws(() => T.moveShift(f.db, ana, { from: day(1) }), /ya lo tiene Beto/);
  assert.throws(() => T.moveShift(f.db, ana, { from: day(9) }), /hoy o desde mañana/);
});

test('cambiar de turno desde hoy el día en que empezó: la jornada de hoy pasa a ser la del turno nuevo', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana', day(0));
  const r = T.moveShift(f.db, ana, { from: day(0), day_rate: 50000 }, 1, `${day(0)}T12:00`);
  assert.deepEqual(r.periods.map((p) => [p.start_at, p.amount]), [[`${day(0)}T19:00`, 50000]]);
});

test('cubre: paga su tarifa, el titular la diferencia, y el auto no figura ocupado dos veces', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana');
  C.renewDue(f.db, `${day(0)}T23:00`);
  const owed = f.get(ana).balance.pending; // 3 jornadas
  assert.equal(owed, 3 * 58000);
  const beto = f.who('Beto');
  T.addCover(f.db, ana, { customer_id: beto, from: day(-1), to: day(3) });
  const totals = computeStats(f.db, { from: day(-5), to: day(5) }).totals;
  assert.deepEqual([totals.rentals, totals.revenue], [1, 3 * 58000], 'en las estadísticas es un solo alquiler');
  const k = f.cell('AA 1', 'manana').cover;
  const cover = f.get(k.cover_id);
  assert.equal(k.name, 'Beto');
  assert.equal(cover.balance.pending, [-1, 0, 1, 2, 3].reduce((s, n) => s + rateOf(day(n)), 0));
  const until = nowLocal() >= `${day(0)}T07:00` ? [-1, 0] : [-1]; // solo las jornadas que ya empezaron
  assert.equal(f.get(ana).balance.pending, owed - until.reduce((s, n) => s + rateOf(day(n)), 0));
  assert.equal(f.get(ana).charges.filter((c) => c.kind === 'cubre').length, until.length, 'no se repite al volver a abrir');
  assert.throws(() => T.addCover(f.db, ana, { customer_id: beto, from: day(3), to: day(4) }), /Ya tiene un cubre/);
  assert.throws(() => T.moveShift(f.db, ana, { from: day(1) }), /quitalo primero/);
  const caro = f.rent(f.car('AA 3'), 'Caro', 'manana');
  assert.throws(() => T.addCover(f.db, caro, { customer_id: beto, from: day(0), to: day(0) }), /ya maneja AA 1/);
  R.addPayment(f.db, k.cover_id, { amount: 1000 });
  const car = computeStats(f.db, { from: day(-5), to: day(5) }).vehicles.find((v) => v.plate === 'AA 1');
  assert.deepEqual([car.rentals, car.collected], [1, 1000], 'lo que paga el cubre suma en el auto');
  assert.throws(() => T.endCover(f.db, ana, k.id, { remove: true }), /ya pagó/);
  T.endCover(f.db, ana, k.id, {}, 1, `${day(0)}T15:00`);
  assert.equal(f.get(k.cover_id).total, rateOf(day(-1)) + rateOf(day(0)));
  assert.equal(f.cell('AA 1', 'manana', day(1)).cover, null);
});

test('cubre cargado por error: se quita y el titular vuelve a deber todo; un día libre no le deja saldo a favor', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana');
  C.renewDue(f.db, `${day(0)}T23:00`);
  const owed = f.get(ana).balance.pending;
  T.addCover(f.db, ana, { customer_id: f.who('Beto'), from: day(-2), to: day(-1) });
  assert.ok(f.get(ana).balance.pending < owed);
  const k = f.db.prepare('SELECT * FROM shift_covers').get();
  T.endCover(f.db, ana, k.id, { remove: true });
  assert.deepEqual([f.get(ana).balance.pending, f.get(k.cover_id).status], [owed, 'cancelada']);
  f.db.prepare('UPDATE rental_periods SET amount = 10000 WHERE reservation_id = ? AND n = 1').run(ana);
  T.addCover(f.db, ana, { customer_id: f.who('Caro'), from: day(-2), to: day(-2) });
  assert.equal(f.get(ana).charges.find((c) => c.kind === 'cubre').amount, -10000);
});

test('día libre: el titular puede cubrir su propio día pagando la tarifa de cubre, y solo ese día', () => {
  const f = fleet();
  const ana = f.rent(f.car('AA 1'), 'Ana', 'manana');
  const me = f.get(ana).customer_id;
  assert.throws(() => T.addCover(f.db, ana, { customer_id: me, from: day(1), to: day(1) }), /otro chofer/);
  T.setRestDay(f.db, ana, { rest_weekday: parseLocal(`${day(1)}T12:00`).getDay() });
  assert.throws(() => T.addCover(f.db, ana, { customer_id: me, from: day(1), to: day(2) }), /otro chofer/);
  T.addCover(f.db, ana, { customer_id: me, from: day(1), to: day(1) });
  const c = f.cell('AA 1', 'manana', day(1));
  assert.deepEqual([c.state, c.cover.name, c.rest], ['cubre', 'Ana', false]);
  assert.equal(f.get(c.cover.cover_id).balance.pending, rateOf(day(1)));
  C.renewDue(f.db, `${day(1)}T23:00`);
  assert.equal(f.get(ana).charges.filter((x) => x.kind === 'cubre').length, 0, 'su alquiler ese día vale 0: no hay nada que descontarle');
});

test('cubre en un turno libre: ocupa el turno esos días, debe su tarifa y al terminar queda libre', () => {
  const f = fleet();
  const a = f.car('AA 1');
  f.rent(a, 'Ana', 'manana');
  const beto = f.who('Beto');
  assert.throws(() => T.addFreeCover(f.db, { vehicle_id: a, shift: 'manana', customer_id: beto, from: day(0), to: day(1) }), /no está libre/, 'el turno de día lo tiene Ana');
  const k = T.addFreeCover(f.db, { vehicle_id: a, shift: 'noche', customer_id: beto, from: day(0), to: day(2) });
  assert.deepEqual([k.status, k.source, k.pickup_at, k.return_at], ['finalizada', 'cubre', `${day(0)}T19:00`, `${day(3)}T07:00`]);
  assert.equal(k.balance.pending, rateOf(day(0)) + rateOf(day(1)) + rateOf(day(2)));
  const c = f.cell('AA 1', 'noche', day(2));
  assert.deepEqual([c.state, c.name, c.cover.alone, c.cover.to_date], ['cubre', 'Beto', true, day(2)]);
  assert.equal(f.cell('AA 1', 'noche', day(3)).state, 'libre');
  assert.equal(f.cell('AA 1', 'manana', day(1)).name, 'Ana', 'el otro turno no cambia');
  assert.throws(() => T.addFreeCover(f.db, { vehicle_id: a, shift: 'noche', customer_id: f.who('Caro'), from: day(1), to: day(1) }), /no está libre/);
  assert.throws(() => T.addFreeCover(f.db, { vehicle_id: f.car('AA 2'), shift: 'noche', customer_id: beto, from: day(2), to: day(4) }), /ya maneja AA 1/);
  // Termina hoy: paga solo hoy. Quitarlo entero: el turno queda libre.
  const now = `${day(0)}T20:00`;
  assert.equal(T.endFreeCover(f.db, k.id, {}, 1, now).balance.pending, rateOf(day(0)));
  assert.equal(f.cell('AA 1', 'noche', day(1)).state, 'libre');
  T.endFreeCover(f.db, k.id, { remove: true }, 1, now);
  assert.equal(f.cell('AA 1', 'noche', day(0)).state, 'libre');
});

test('Hoy: el cubre que debe sale entre los que deben, con sus días, hasta que paga', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana');
  const beto = f.who('Beto');
  T.addCover(f.db, ana, { customer_id: beto, from: day(-2), to: day(-1) });
  T.addCover(f.db, ana, { customer_id: f.who('Caro'), from: day(1), to: day(1) }); // todavía no empezó
  const owing = () => C.dashboardChoferes(f.db, R.getReservation, day(0)).owing.filter((r) => r.cover);
  const [k, ...rest] = owing();
  const total = rateOf(day(-2)) + rateOf(day(-1));
  assert.deepEqual([rest.length, k.customer_name, k.vehicle_plate, k.pending, k.cover], [0, 'Beto', 'AA 1', total, [day(-2), day(-1)]]);
  R.addPayment(f.db, k.id, { kind: 'pago', method: 'efectivo', amount: 10000 });
  assert.equal(owing()[0].pending, total - 10000);
  R.addPayment(f.db, k.id, { kind: 'pago', method: 'efectivo', amount: total - 10000 });
  assert.equal(owing().length, 0);
  C.addCharge(f.db, f.get(k.id), { kind: 'multa', amount: 5000, date: day(-1), description: 'Semáforo' });
  assert.equal(owing()[0].pending, 5000, 'pagó el cubre pero debe una multa');
});

test('cubre: cada día se suma a las 18:00 o a las 06:00, no todos juntos (César, 31/12)', () => {
  const f = fleet({ charge_delay_hours: '11' });
  const a = f.car('AA 1');
  const s = getSettings(f.db);
  const due = (id, now) => C.dueToday(f.get(id), now, C.chargeClock(s, now, f.get(id)));
  const [d0, d1] = [rateOf(day(0)), rateOf(day(1))];
  const cover = (rental, name) => {
    T.addCover(f.db, rental, { customer_id: f.who(name), from: day(0), to: day(1) });
    return f.db.prepare('SELECT cover_id FROM shift_covers WHERE reservation_id = ?').get(rental).cover_id;
  };
  const m = cover(f.rent(a, 'Ana', 'manana'), 'Beto');
  const n = cover(f.rent(a, 'Caro', 'noche'), 'Dani');
  assert.deepEqual([`${day(0)}T17:59`, `${day(0)}T18:00`, `${day(1)}T17:59`, `${day(1)}T18:00`].map((t) => due(m, t)), [0, d0, d0, d0 + d1]);
  assert.deepEqual([`${day(1)}T05:59`, `${day(1)}T06:00`, `${day(2)}T05:59`, `${day(2)}T06:00`].map((t) => due(n, t)), [0, d0, d0, d0 + d1]);
  R.addPayment(f.db, m, { kind: 'pago', method: 'efectivo', amount: d0 });
  assert.deepEqual([due(m, `${day(0)}T18:00`), due(m, `${day(1)}T18:00`)], [0, d1], 'pagó el primer día: el segundo recién a su hora');
});

test('finalizar turno: el chofer sigue con su turno, pero el calendario marca que hoy ya entregó el auto', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana');
  f.rent(a, 'Beto', 'noche');
  // La jornada de la mañana va de 07:00 a 07:00: antes de las 7, lo que se finaliza ahora es de la jornada de ayer.
  const j = nowLocal().slice(11, 16) < '07:00' ? -1 : 0;
  assert.equal(f.cell('AA 1', 'manana', day(j)).ended, null);
  R.shiftChange(f.db, ana, { km: 1200, fuel: 8 }, 1);
  const c = f.cell('AA 1', 'manana', day(j));
  assert.deepEqual([c.state, c.status, !!c.ended], ['asignado', 'en_curso', true]);
  assert.equal(f.cell('AA 1', 'noche', day(j)).ended, null, 'el que recibe no finalizó nada');
  assert.equal(f.cell('AA 1', 'manana', day(j + 1)).ended, null, 'mañana vuelve a tener su turno');
});

// Pedido de Fede (27/12): un auto alquilado se puede mandar al taller; el chofer espera sin pagar y al salir se cobra de nuevo.
test('auto alquilado en el taller: los días que empiezan ahí valen 0 y al devolverlo sigue en el taller', () => {
  const f = fleet();
  const a = f.car('AA 1');
  const ana = f.rent(a, 'Ana', 'manana', day(-4));
  const amounts = () => Object.fromEntries(f.db.prepare('SELECT substr(start_at, 1, 10) AS d, amount FROM rental_periods WHERE reservation_id = ?').all(ana).map((p) => [p.d, p.amount]));
  C.renew(f.db, ana, `${day(-2)}T12:00`);
  const job = f.db.prepare("INSERT INTO maintenance (vehicle_id, kind, description, start_date, status) VALUES (?, 'reparacion', 'Embrague', ?, 'abierto')").run(a, day(-1)).lastInsertRowid;
  assert.equal(T.board(f.db, { date: day(0) }).vehicles[0].shop, 1);
  C.renew(f.db, ana, `${day(0)}T12:00`);
  assert.ok(amounts()[day(-2)] > 0, 'antes del taller se cobra');
  assert.deepEqual([amounts()[day(-1)], amounts()[day(0)]], [0, 0]);
  f.db.prepare("UPDATE maintenance SET status = 'cerrado', end_date = ? WHERE id = ?").run(day(0), job);
  C.renew(f.db, ana, `${day(1)}T12:00`);
  assert.equal(amounts()[day(1)], amounts()[day(-2)], 'al salir del taller vuelve al precio de antes');
  f.db.prepare("UPDATE maintenance SET status = 'abierto', end_date = NULL WHERE id = ?").run(job);
  R.checkin(f.db, ana, { in_km: 1100, in_fuel: 8 }, 1);
  assert.equal(f.db.prepare('SELECT status FROM vehicles WHERE id = ?').get(a).status, 'mantenimiento');
});
