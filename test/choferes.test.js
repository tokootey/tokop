'use strict';

/* Modo "autos para choferes": períodos que se renuevan solos, recargo por atraso, km por período, multas y gastos. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { openDb, setSetting } = require('../src/db');
const { createApp, ensureAdmin } = require('../src/app');
const { computeStats } = require('../src/routes/stats');
const { fmtLocal } = require('../src/util');
const C = require('../src/choferes');
const R = require('../src/reservations');
// Reloj fijo al mediodía de hoy: los datos de prueba usan horas del día (10:00, 18:00) y corridos
// muy temprano o de noche daban un día de más o de menos.
test.mock.timers.enable({ apis: ['Date'], now: new Date().setHours(12, 0, 0, 0) });

test('períodos: un día, una semana o un mes de calendario', () => {
  assert.equal(C.addPeriod('2027-01-05T10:00', 'dia'), '2027-01-06T10:00');
  assert.equal(C.addPeriod('2027-01-05T10:00', 'semana'), '2027-01-12T10:00');
  assert.equal(C.addPeriod('2027-01-31T09:30', 'mes'), '2027-02-28T09:30');
  assert.equal(C.periodsBetween('2027-01-05T10:00', '2027-01-12T10:00', 'semana'), 1);
  assert.equal(C.periodsBetween('2027-01-05T10:00', '2027-01-13T10:00', 'semana'), 2); // la semana empezada cuenta entera
  assert.equal(C.periodRate({ daily_rate: 10, weekly_rate: 0, monthly_rate: 0 }, 'semana'), 70);
  assert.equal(C.periodRate({ daily_rate: 10, weekly_rate: 60, monthly_rate: 200 }, 'mes'), 200);
});

test('recargo por atraso: cuenta los días desde que vence cada período hasta que se cubre, menos la tolerancia', () => {
  const settings = { late_fee_per_day: '1000', late_grace_days: '1' };
  const periods = [
    { n: 1, start_at: '2027-01-01T10:00', amount: 100 },
    { n: 2, start_at: '2027-01-08T10:00', amount: 100 },
    { n: 3, start_at: '2027-01-15T10:00', amount: 100 },
  ];
  const pagos = [
    { kind: 'pago', at: '2027-01-01T11:00', amount: 100 }, // el 1.º, a tiempo
    { kind: 'pago', at: '2027-01-12T10:00', amount: 100 }, // el 2.º, 4 días tarde: 3 con recargo
  ];
  // El 3.º todavía no se pagó: al 18/01 lleva 3 días, 2 con recargo.
  assert.deepEqual(C.lateFee(periods, pagos, settings, '2027-01-18T10:00'), { total: 5000, days: 5 });
  // Sin recargo configurado no se cobra nada, y un período que todavía no empezó no está atrasado.
  assert.equal(C.lateFee(periods, [], { late_fee_per_day: '0' }, '2027-02-01T10:00').total, 0);
  assert.equal(C.lateFee(periods, pagos, settings, '2027-01-09T10:00').total, 0);
  // Una devolución de dinero descubre el período otra vez.
  assert.equal(C.lateFee(periods.slice(0, 1), [...pagos.slice(0, 1), { kind: 'devolucion', at: '2027-01-01T12:00', amount: 50 }], settings, '2027-01-05T10:00').days, 3);
});

/** Empresa en modo choferes con un auto de 100.000 por semana, 1.000 km por semana y el km extra a 50. */
function fleet(mode = 'choferes') {
  const db = openDb(':memory:');
  require('./con-fotos')(db);
  setSetting(db, 'business_mode', mode);
  setSetting(db, 'rent_period', 'semana');
  setSetting(db, 'late_fee_per_day', '2000');
  const cat = Number(
    db.prepare("INSERT INTO categories (code, name, daily_rate, weekly_rate, deposit, km_per_period, extra_km_rate) VALUES ('APP', 'Auto para apps', 20000, 100000, 300000, 1000, 50)").run().lastInsertRowid,
  );
  const vehicle = Number(db.prepare("INSERT INTO vehicles (plate, category_id, km, service_every_km) VALUES ('AB123CD', ?, 50000, 10000)").run(cat).lastInsertRowid);
  const customer = Number(
    db.prepare("INSERT INTO customers (full_name, doc_number, phone, email, address, birth_date, license_number, license_expiry, license_class, work_apps) VALUES ('Chofer Prueba', '1', '+54 9 11 5555 0000', 'c@ejemplo.com', 'Calle 1', '1990-01-01', '123', '2099-01-01', 'D1', 'Uber, DiDi')").run().lastInsertRowid,
  );
  return { db, cat, vehicle, customer };
}
const daysAgo = (n) => {
  const d = new Date();
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() - n)); // a las 00:00: los pagos llevan la hora real de SQLite y tienen que caer después
};

test('cobro por día: domingos y feriados van a su tarifa solo si la categoría la tiene', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'holidays', '10/11/2026, 8/12/2026');
  db.prepare('UPDATE categories SET daily_rate = 50000, rest_day_rate = 40000 WHERE id = ?').run(cat);
  // De 23:00 a 23:00: el período que arranca el viernes 06/11 a la noche es el sábado 07.
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-06T23:00', return_at: '2026-11-07T23:00', status: 'confirmada' });
  R.checkout(db, r.id, { out_at: '2026-11-06T23:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id, '2026-11-11T12:00');
  // sáb 07, dom 08, lun 09, feriado mar 10, mié 11
  assert.deepEqual(R.getReservation(db, r.id).periods.map((p) => p.amount), [50000, 40000, 50000, 40000, 50000]);

  // Sin tarifa de domingos (la de todas las agencias que no la cargan) todo sigue igual.
  const other = fleet();
  setSetting(other.db, 'rent_period', 'dia');
  const r2 = R.createReservation(other.db, { customer_id: other.customer, category_id: other.cat, vehicle_id: other.vehicle, pickup_at: '2026-11-06T23:00', return_at: '2026-11-07T23:00', status: 'confirmada' });
  R.checkout(other.db, r2.id, { out_at: '2026-11-06T23:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(other.db, r2.id, '2026-11-11T12:00');
  assert.deepEqual(R.getReservation(other.db, r2.id).periods.map((p) => p.amount), [20000, 20000, 20000, 20000, 20000]);
});

test('precio propio de cada auto: manda sobre la categoría, con sus domingos, y si cambia vale desde la renovación siguiente', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  db.prepare('UPDATE categories SET daily_rate = 50000, rest_day_rate = 40000 WHERE id = ?').run(cat);
  db.prepare('UPDATE vehicles SET period_rate = 45000, rest_day_rate = 30000 WHERE id = ?').run(vehicle);
  const input = { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-06T23:00', return_at: '2026-11-07T23:00', status: 'confirmada' };
  const r = R.createReservation(db, input);
  assert.equal(r.total, 45000, 'la reserva ya sale con el precio del auto');
  R.checkout(db, r.id, { out_at: '2026-11-06T23:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id, '2026-11-08T12:00');
  // sáb 07 a 45.000 y dom 08 al domingo del auto (no al de la categoría).
  assert.deepEqual(R.getReservation(db, r.id).periods.map((p) => p.amount), [45000, 30000]);
  // La agencia sube el precio: lo ya cobrado no cambia, lo que viene sí.
  db.prepare('UPDATE vehicles SET period_rate = 48000 WHERE id = ?').run(vehicle);
  C.renew(db, r.id, '2026-11-10T12:00');
  assert.deepEqual(R.getReservation(db, r.id).periods.map((p) => p.amount), [45000, 30000, 48000, 48000]);
  assert.equal(R.getReservation(db, r.id).total, 171000);

  // Sin domingo propio, el auto cobra su precio todos los días (no el domingo de la categoría).
  db.prepare('UPDATE vehicles SET rest_day_rate = 0 WHERE id = ?').run(vehicle);
  const other = fleet();
  setSetting(other.db, 'rent_period', 'dia');
  other.db.prepare('UPDATE categories SET daily_rate = 50000, rest_day_rate = 40000 WHERE id = ?').run(other.cat);
  other.db.prepare('UPDATE vehicles SET period_rate = 45000 WHERE id = ?').run(other.vehicle);
  const r2 = R.createReservation(other.db, { ...input, customer_id: other.customer, category_id: other.cat, vehicle_id: other.vehicle });
  R.checkout(other.db, r2.id, { out_at: '2026-11-06T23:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(other.db, r2.id, '2026-11-08T12:00');
  assert.deepEqual(R.getReservation(other.db, r2.id).periods.map((p) => p.amount), [45000, 45000]);
});

test('domingos y feriados libres del auto: no se cobran, no suman atraso y no cortan la cuenta de días que debe', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'holidays', '10/11/2026');
  db.prepare('UPDATE categories SET daily_rate = 50000, rest_day_rate = 40000 WHERE id = ?').run(cat);
  db.prepare('UPDATE vehicles SET rest_day_free = 1 WHERE id = ?').run(vehicle);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-06T23:00', return_at: '2026-11-07T23:00', status: 'confirmada' });
  R.checkout(db, r.id, { out_at: '2026-11-06T23:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id, '2026-11-11T12:00');
  // sáb 07, dom 08 libre, lun 09, feriado mar 10 libre, mié 11: sin precio propio, el de la categoría.
  const after = R.getReservation(db, r.id);
  assert.deepEqual(after.periods.map((p) => p.amount), [50000, 0, 50000, 0, 50000]);
  assert.equal(after.total, 150000);
  const settings = { late_fee_per_day: '1000', late_grace_days: '0' };
  // Solo vence el sábado 07: el domingo libre no suma atraso.
  assert.equal(C.lateFee(after.periods.slice(0, 2), [], settings, '2026-11-08T23:00').days, 2);
  assert.equal(C.lateFee([{ n: 1, start_at: '2026-11-07T23:00', amount: 0 }], [], settings, '2026-11-09T23:00').days, 0);
  // Termina en un día libre: los días que debe se cuentan con el último que se cobró.
  C.renew(db, r.id, '2026-11-14T23:30');
  const last = R.getReservation(db, r.id).periods.at(-1);
  assert.equal(last.amount, 0, 'el último período es domingo');
  const owing = C.dashboardChoferes(db, R.getReservation, '2026-11-15').owing[0];
  assert.ok(owing.days_owed >= 5, `días que debe: ${owing.days_owed}`);

  // Con precio propio, los demás días van a ese precio; apagado, el domingo vuelve a cobrarse.
  db.prepare('UPDATE vehicles SET period_rate = 45000 WHERE id = ?').run(vehicle);
  assert.equal(C.carRate(db, vehicle, 'dia', '')('2026-11-09T23:00'), 45000);
  assert.equal(C.carRate(db, vehicle, 'dia', '')('2026-11-07T23:00'), 0);
  db.prepare('UPDATE vehicles SET rest_day_free = 0 WHERE id = ?').run(vehicle);
  assert.equal(C.carRate(db, vehicle, 'dia', '')('2026-11-07T23:00'), 45000);
  // Cobrando por semana no aplica.
  db.prepare('UPDATE vehicles SET period_rate = 0, rest_day_free = 1 WHERE id = ?').run(vehicle);
  assert.equal(C.carRate(db, vehicle, 'semana', ''), null);
});

test('modalidad de pago cada 12 horas: un período por turno, con el monto del auto, sus domingos libres y la deuda en días', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'late_fee_per_day', '0');
  setSetting(db, 'pay_modes', '1');
  db.prepare('UPDATE categories SET daily_rate = 50000 WHERE id = ?').run(cat);
  db.prepare('UPDATE vehicles SET pay_every = 12, period_rate = 26000, rest_day_free = 1 WHERE id = ?').run(vehicle);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-07T00:00', return_at: '2026-11-07T12:00', status: 'confirmada' });
  assert.equal(r.total, 26000, 'un turno');
  R.checkout(db, r.id, { out_at: '2026-11-07T00:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id, '2026-11-09T01:00');
  const after = R.getReservation(db, r.id);
  // sáb 07 mañana y noche, dom 08 libre (los dos turnos), lun 09 a la mañana.
  assert.deepEqual(after.periods.map((p) => [p.start_at, p.amount]), [
    ['2026-11-07T00:00', 26000], ['2026-11-07T12:00', 26000], ['2026-11-08T00:00', 0], ['2026-11-08T12:00', 0], ['2026-11-09T00:00', 26000],
  ]);
  assert.equal(after.periods.at(-1).end_at, '2026-11-09T12:00');
  // Debe 3 turnos: un día y medio.
  assert.equal(C.dashboardChoferes(db, R.getReservation, '2026-11-09').owing[0].days_owed, 1.5);

  // Sin monto propio, cada turno vale la mitad de la diaria; corregir el inicio respeta la modalidad.
  db.prepare('UPDATE vehicles SET period_rate = 0, rest_day_free = 0 WHERE id = ?').run(vehicle);
  assert.equal(C.carRate(db, vehicle, '12h', '')('2026-11-09T00:00'), 25000);
  C.restart(db, r.id, fmtLocal(new Date(Date.now() - 3600000)), 1);
  const fixed = R.getReservation(db, r.id);
  assert.equal(fixed.periods.length, 1);
  assert.equal(fixed.periods[0].amount, 25000);

  // Cobrando por semana la modalidad no aplica.
  setSetting(db, 'rent_period', 'semana');
  assert.equal(C.carPeriod(db, vehicle, { rent_period: 'semana', pay_modes: '1' }), 'semana');
  assert.equal(C.carPeriod(db, vehicle, { rent_period: 'dia', pay_modes: '1' }), '12h');
  assert.equal(C.carPeriod(db, vehicle, { rent_period: 'dia', pay_modes: '1', shift_board: '1' }), 'dia', 'con el calendario por turnos no se usa');
  // Una agencia sin la opción activada (como todas hasta ahora) cobra cada 24 aunque el auto diga 12.
  assert.equal(C.carPeriod(db, vehicle, { rent_period: 'dia', pay_modes: '0' }), 'dia');
  assert.equal(C.carPeriod(db, vehicle, { rent_period: 'dia' }), 'dia');
});

test('turnos: dos choferes comparten el auto, cada uno con su precio, su precio de viernes a domingo y su día libre', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'late_fee_per_day', '0');
  setSetting(db, 'pay_modes', '1');
  db.prepare('UPDATE vehicles SET pay_every = 12, period_rate = 26000 WHERE id = ?').run(vehicle);
  const noche = Number(db.prepare("INSERT INTO customers (full_name, doc_number, phone, address, birth_date, license_expiry) VALUES ('Chofer Noche', '2', '+54 9 11 5555 0001', 'Calle 2', '1990-01-01', '2099-01-01')").run().lastInsertRowid);
  // Lunes 09/11: el de la mañana paga 62.000 y descansa los martes; el de la noche, 50.000 y 60.000 de viernes a domingo.
  const base = { category_id: cat, vehicle_id: vehicle, return_at: '2026-11-10T07:00', status: 'confirmada' };
  const m = R.createReservation(db, { ...base, customer_id: customer, pickup_at: '2026-11-09T07:00', shift: 'manana', day_rate: 62000, rest_weekday: '2' });
  assert.equal(m.total, 62000, 'un día al precio del chofer, no dos turnos al del auto');
  const after1 = require('../src/availability').categoryAvailability(db, { pickup_at: '2026-11-09T07:00', return_at: '2026-11-10T07:00' }).find((c) => c.id === cat);
  assert.equal(after1.available, 1, 'queda el turno noche');
  const n = R.createReservation(db, { ...base, customer_id: noche, pickup_at: '2026-11-09T19:00', return_at: '2026-11-10T19:00', shift: 'noche', day_rate: 50000, weekend_rate: 60000 });
  assert.throws(() => R.createReservation(db, { ...base, customer_id: noche, pickup_at: '2026-11-09T07:00', shift: 'manana' }), /no está disponible|Sin disponibilidad/);
  assert.throws(() => R.createReservation(db, { ...base, customer_id: noche, pickup_at: '2026-11-09T07:00' }), /no está disponible|Sin disponibilidad/, 'sin turno ocupa el auto entero');

  R.checkout(db, m.id, { out_at: '2026-11-09T07:00', out_km: 50000, out_fuel: 8 }, 1);
  R.checkout(db, n.id, { out_at: '2026-11-09T19:00', out_km: 50100, out_fuel: 8 }, 1); // el auto ya está en la calle con el de la mañana
  C.renew(db, m.id, '2026-11-12T08:00');
  C.renew(db, n.id, '2026-11-14T20:00');
  const day = (r) => R.getReservation(db, r.id).periods.map((p) => [p.start_at.slice(0, 10), p.amount]);
  assert.deepEqual(day(m), [['2026-11-09', 62000], ['2026-11-10', 0], ['2026-11-11', 62000], ['2026-11-12', 62000]]);
  // El turno noche del viernes (empieza 19:00, termina el sábado) es del viernes.
  assert.deepEqual(day(n), [['2026-11-09', 50000], ['2026-11-10', 50000], ['2026-11-11', 50000], ['2026-11-12', 50000], ['2026-11-13', 60000], ['2026-11-14', 60000]]);

  // Devuelve el de la mañana: el auto sigue alquilado con el de la noche. Devuelve el de la noche: queda libre.
  R.checkin(db, m.id, { in_at: '2026-11-13T07:00', in_km: 51000, in_fuel: 8 }, 1);
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE id = ?').get(vehicle).status, 'alquilado');
  R.checkin(db, n.id, { in_at: '2026-11-15T07:00', in_km: 52000, in_fuel: 8 }, 1);
  assert.equal(db.prepare('SELECT status FROM vehicles WHERE id = ?').get(vehicle).status, 'disponible');

  // Sin la modalidad de pago (o cobrando por semana) no se aceptan turnos.
  setSetting(db, 'rent_period', 'semana');
  assert.throws(() => R.createReservation(db, { ...base, customer_id: noche, pickup_at: '2026-11-20T07:00', return_at: '2026-11-27T07:00', shift: 'noche' }), /cobran por día/);
});

test('descuentos por forma de pago: el día en efectivo y la semana por adelantado', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'pay_modes', '1');
  setSetting(db, 'late_fee_per_day', '1000');
  setSetting(db, 'late_grace_days', '0');
  const start = daysAgo(0);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana', day_rate: 50000 });
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  assert.deepEqual(R.getReservation(db, r.id).discount_offers, [], 'sin porcentajes cargados no cambia nada');

  setSetting(db, 'cash_day_discount_pct', '5');
  setSetting(db, 'week_ahead_discount_pct', '10');
  const offers = (x) => R.getReservation(db, r.id).discount_offers.map((o) => [o.key, o.gross, o.net, o.started])[x];
  assert.deepEqual(offers(0), ['dia', 50000, 47500, true]);
  assert.deepEqual(offers(1), ['semana', 350000, 315000, true]);
  // Una multa no le saca el descuento ni entra en la cuenta.
  C.addCharge(db, r, { amount: 8000 }, 1);
  assert.deepEqual(offers(0), ['dia', 50000, 47500, true]);

  assert.throws(() => R.addPayment(db, r.id, { amount: 47500, method: 'transferencia', discount: 'dia' }, 1), /efectivo/);
  // Pagar una parte en efectivo también lleva descuento, sobre lo que paga (test/pedidos-cesar.test.js).
  const paid = R.addPayment(db, r.id, { amount: 47500, method: 'efectivo', discount: 'dia' }, 1);
  assert.equal(paid.balance.pending, 8000, 'queda solo la multa');
  assert.equal(paid.charges.find((c) => c.kind === 'descuento').amount, -2500);
  // Días después: no figura atrasado por los 2.500 que no pagó.
  const later = fmtLocal(new Date(Date.now() + 2 * 86400000));
  const cover = [{ kind: 'pago', at: start, amount: 47500 }, { kind: 'pago', at: start, amount: 2500 }];
  assert.equal(C.lateFee(paid.periods, cover, { late_fee_per_day: '1000', late_grace_days: '0' }, later).days, 0);
  assert.equal(paid.late_fee.total, 0);

  // La semana que sigue, por transferencia: 7 días desde mañana.
  const week = R.addPayment(db, r.id, { amount: 315000, method: 'transferencia', discount: 'semana' }, 1);
  assert.equal(week.balance.pending, 8000 - 350000, 'queda con los 7 días a favor, al precio completo');
  assert.equal(week.discount_offers.find((o) => o.key === 'dia'), undefined, 'ya tiene los próximos días pagos');

  // Anular el pago saca también su descuento.
  setSetting(db, 'payment_tools', '1');
  const last = week.payments.find((p) => p.amount === 315000);
  const voided = R.voidPayment(db, r.id, last.id, { reason: 'prueba' }, 1);
  assert.equal(voided.balance.pending, 8000);
  assert.equal(voided.charges.filter((c) => c.kind === 'descuento').length, 1);
});

test('descuentos: si debe días de antes solo queda el del efectivo, sobre hoy; el día libre y el precio de fin de semana entran en la semana', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'pay_modes', '1');
  setSetting(db, 'late_fee_per_day', '0');
  setSetting(db, 'cash_day_discount_pct', '5');
  setSetting(db, 'week_ahead_discount_pct', '10');
  const start = daysAgo(2);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', shift: 'manana', day_rate: 50000, weekend_rate: 60000, rest_weekday: '2' });
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id);
  const now = R.getReservation(db, r.id);
  // Debe de antes: no hay semana adelantada, pero el efectivo lleva el 5% sobre el día de hoy (pedido de César, 18/12; test/descuento-atrasado.test.js).
  assert.deepEqual(
    now.discount_offers.map((o) => o.key),
    ['dia'],
    'solo el del efectivo, también si hoy es su día libre (César, 22/12)',
  );
  assert.throws(() => R.addPayment(db, r.id, { amount: 1, discount: 'semana' }, 1), /no corresponde/);
  // Al día: cualquier semana tiene 3 días a 60.000, 3 a 50.000 y el martes libre.
  const ok = R.addPayment(db, r.id, { amount: now.balance.pending }, 1);
  assert.equal(ok.discount_offers.find((o) => o.key === 'semana').gross, 330000);
});

test('km por turno: se anotan al que manejó, cuentan por conductor de lunes a domingo y lo que se pasa se cobra el lunes', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'pay_modes', '1');
  db.prepare('UPDATE categories SET km_per_period = 250, extra_km_rate = 250 WHERE id = ?').run(cat);
  const person = (name, doc) => Number(db.prepare("INSERT INTO customers (full_name, doc_number, phone, address, birth_date, license_expiry) VALUES (?, ?, '+54 9 11 5555 0001', 'Calle 2', '1990-01-01', '2099-01-01')").run(name, doc).lastInsertRowid);
  const noche = person('Chofer Noche', '2');
  const base = { category_id: cat, vehicle_id: vehicle, status: 'confirmada', day_rate: 50000 };
  const m = R.createReservation(db, { ...base, customer_id: customer, pickup_at: '2026-11-09T07:00', return_at: '2026-11-10T07:00', shift: 'manana' }); // el 9/11 es lunes
  const n = R.createReservation(db, { ...base, customer_id: noche, pickup_at: '2026-11-09T19:00', return_at: '2026-11-10T19:00', shift: 'noche' });
  R.checkout(db, m.id, { out_at: '2026-11-09T07:00', out_km: 50000, out_fuel: 8 }, 1);
  R.checkout(db, n.id, { out_at: '2026-11-09T19:00', out_km: 50300, out_fuel: 8 }, 1); // los 300 son del de la mañana
  C.renew(db, m.id, '2026-11-18T08:00');
  C.renew(db, n.id, '2026-11-18T08:00');
  const read = (r, km, at) => C.kmReading(db, R.getReservation(db, r.id), km, 1, at);
  const total = (r) => R.getReservation(db, r.id).shift_km.total;
  const kmCharges = (id) => db.prepare("SELECT date, km, amount, description FROM rental_charges WHERE reservation_id = ? AND kind = 'km'").all(id);

  read(n, 50500, '2026-11-10T07:00');
  assert.deepEqual([total(m), total(n)], [300, 200]);
  assert.equal(db.prepare('SELECT day FROM rental_km WHERE reservation_id = ?').get(n.id).day, '2026-11-09', 'la noche se lee a la mañana siguiente: es la jornada de ayer');
  // Un número mal escrito (un dígito de más) no entra ni le cambia el km al auto.
  assert.throws(() => read(m, 519000, '2026-11-11T18:00'), /revisá el número/);
  assert.equal(read(m, 51400, '2026-11-11T18:00'), null);
  assert.equal(read(m, 52000, '2026-11-12T18:00'), null, 'se pasó, pero no se cobra en la lectura');
  assert.equal(kmCharges(m.id).length, 0);
  // El viernes maneja un cubre: esos km son del cubre, no del titular.
  const cubre = person('Chofer Cubre', '3');
  const cover = Number(db.prepare("INSERT INTO reservations (code, customer_id, category_id, vehicle_id, pickup_at, return_at, status, source, days, total, shift) VALUES ('R-CUBRE', ?, ?, ?, '2026-11-13T07:00', '2026-11-13T19:00', 'finalizada', 'cubre', 1, 30000, 'manana')").run(cubre, cat, vehicle).lastInsertRowid);
  db.prepare("INSERT INTO shift_covers (reservation_id, cover_id, from_date, to_date) VALUES (?, ?, '2026-11-13', '2026-11-13')").run(m.id, cover);
  read(m, 52300, '2026-11-13T18:00');
  assert.equal(total(m), 1800);
  assert.equal(db.prepare('SELECT SUM(km) AS km FROM rental_km WHERE reservation_id = ?').get(cover).km, 300);

  // Domingo: todavía nada. Lunes: 250 km por día que manejó cada uno. El titular hizo 1.800 en 3 días (750): 1.050 de más.
  // El cubre hizo 300 en su día: 50 de más, a su reserva de cubre. El de la noche, 200 en un día: nada.
  C.chargeKmWeeks(db, '2026-11-15T23:00');
  assert.equal(kmCharges(m.id).length, 0);
  C.chargeKmWeeks(db, '2026-11-16T08:00'); // lunes a la mañana todavía no: falta leer el turno noche del domingo
  assert.equal(kmCharges(m.id).length, 0);
  C.chargeKmWeeks(db, '2026-11-16T12:30');
  C.chargeKmWeeks(db, '2026-11-16T14:00');
  assert.deepEqual(kmCharges(m.id).map((c) => ({ ...c })), [{ date: '2026-11-16', km: 1050, amount: 262500, description: 'Km de más en la semana del 09/11/2026 al 15/11/2026 (1050 km)' }]);
  assert.deepEqual(kmCharges(cover).map((c) => [c.km, c.amount]), [[50, 12500]]);
  assert.equal(kmCharges(n.id).length, 0);
  // Si borran el cargo, no vuelve a aparecer.
  db.prepare("DELETE FROM rental_charges WHERE reservation_id = ? AND kind = 'km'").run(m.id);
  C.chargeKmWeeks(db, '2026-11-17T08:00');
  assert.equal(kmCharges(m.id).length, 0);
  // Semana nueva: empieza de cero.
  read(m, 52500, '2026-11-16T18:00');

  // El de la noche devuelve el auto el martes con 400 km en su jornada: los 150 de más se cobran en el momento, y el lunes no se repiten.
  const back = R.checkin(db, n.id, { in_at: '2026-11-17T07:00', in_km: 52900, in_fuel: 8 }, 1);
  assert.equal(back.contract.charges.km_driven, 600, 'los del chofer, no los 2.900 del auto');
  assert.equal(back.shift_km.last.reading, 52900);
  assert.deepEqual(kmCharges(n.id).map((c) => [c.date, c.km, c.amount]), [['2026-11-17', 150, 37500]]);
  C.chargeKmWeeks(db, '2026-11-23T13:00');
  assert.equal(kmCharges(n.id).length, 1);
  assert.equal(kmCharges(m.id).length, 0);
});

test('corregir el inicio de un alquiler en curso: se rearman los días desde la fecha nueva y no figura como "vuelve hoy"', async () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  db.prepare('UPDATE categories SET daily_rate = 50000 WHERE id = ?').run(cat);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: daysAgo(26), return_at: daysAgo(25), status: 'confirmada' });
  R.checkout(db, r.id, { out_at: daysAgo(26), out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id);
  assert.equal(R.getReservation(db, r.id).periods.length, 27);

  C.restart(db, r.id, daysAgo(2), 1);
  const after = R.getReservation(db, r.id);
  assert.deepEqual(after.periods.map((p) => [p.n, p.amount]), [[1, 50000], [2, 50000], [3, 50000]]);
  assert.equal(after.pickup_at, daysAgo(2));
  assert.equal(after.contract.out_at, daysAgo(2));
  assert.equal(after.total, 150000);
  assert.ok(after.log.some((l) => l.action === 'inicio_corregido'));
  assert.throws(() => C.restart(db, r.id, '2999-01-01T10:00'), /todavía no llegó/);
  assert.throws(() => C.restart(db, r.id, 'ayer'), /inválida/);

  // Finalizado (se cargó tarde): los mismos días e importes, corridos a la fecha real.
  const fin = R.createReservation(db, { customer_id: customer, category_id: cat, pickup_at: daysAgo(9), return_at: daysAgo(8), status: 'confirmada' });
  const before = db.prepare('SELECT amount FROM rental_periods WHERE reservation_id = ? ORDER BY n').all(r.id);
  db.prepare("UPDATE reservations SET status = 'finalizada' WHERE id = ?").run(r.id);
  C.restart(db, r.id, daysAgo(9), 1);
  const moved = R.getReservation(db, r.id);
  assert.deepEqual(moved.periods.map((p) => p.amount), before.map((p) => p.amount));
  assert.equal(moved.periods[0].start_at, daysAgo(9));
  assert.equal(moved.periods[2].end_at, daysAgo(6));
  assert.equal(moved.pickup_at, daysAgo(9));
  assert.equal(moved.return_at, daysAgo(6));
  assert.equal(moved.total, 150000);
  db.prepare("UPDATE reservations SET status = 'en_curso' WHERE id = ?").run(r.id);
  C.restart(db, r.id, daysAgo(2), 1);
  assert.throws(() => C.restart(db, fin.id, daysAgo(9)), /en curso o finalizado/);

  // Hoy y la flota: un alquiler por tiempo indeterminado no es una devolución (ni vencida ni para hoy). Por la API, solo un admin corrige.
  ensureAdmin(db);
  const server = createApp(db).listen(0);
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
    if (!cookie && res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await call('POST', '/auth/login', { email: 'admin@rentacar.local', password: 'admin123' });
    await call('POST', '/auth/password', { current: 'admin123', password: 'ChoferesPrueba2026' });
    const d = (await call('GET', '/dashboard')).data;
    assert.deepEqual([d.returns_today.length, d.overdue.length], [0, 0]);
    assert.equal((await call('GET', '/vehicles')).data.find((v) => v.id === vehicle).back_at, null);
    const fixed = await call('PUT', `/reservations/${r.id}/start`, { start_at: daysAgo(1) });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.data.periods.length, 2);
  } finally {
    server.close();
  }
});

test('seguro del auto como gasto mensual, pago con repuesto y notas, alerta de deuda de más de 3 días y habilitación por vencer', async () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  db.prepare('UPDATE categories SET daily_rate = 50000 WHERE id = ?').run(cat);
  ensureAdmin(db);
  const server = createApp(db).listen(0);
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  let cookie;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
    if (!cookie && res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await call('POST', '/auth/login', { email: 'admin@rentacar.local', password: 'admin123' });
    await call('POST', '/auth/password', { current: 'admin123', password: 'ChoferesPrueba2026' });
    const soon = fmtLocal(new Date(Date.now() + 10 * 86400000)).slice(0, 10);
    const v = await call('PUT', `/vehicles/${vehicle}`, { insurance_company: 'Agrosalta', insurance_policy: '8.751.520', insurance_cost: 26000, permit_number: '33379', permit_expiry: soon });
    assert.equal(v.status, 200);

    // La cuota se carga una sola vez por mes aunque se abra Hoy muchas veces.
    const d = (await call('GET', '/dashboard')).data;
    await call('GET', '/dashboard');
    await call('GET', '/expenses');
    const cuotas = db.prepare("SELECT * FROM expenses WHERE kind = 'seguro' AND vehicle_id = ?").all(vehicle);
    assert.equal(cuotas.length, 1);
    assert.equal(cuotas[0].amount, 26000);
    assert.match(cuotas[0].description, /Agrosalta · póliza 8\.751\.520/);
    assert.equal(cuotas[0].date, `${fmtLocal(new Date()).slice(0, 7)}-01`);
    assert.equal(d.alerts.documents.find((x) => x.id === vehicle).permit_expiry, soon, 'habilitación por vencer en Hoy');

    // 5 días sin pagar: debe más de 3. Paga 2 días (uno con un repuesto, con nota) y queda en 3.
    const r = (await call('POST', '/reservations', { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: daysAgo(4), return_at: daysAgo(3), status: 'confirmada' })).data;
    await call('POST', `/reservations/${r.id}/checkout`, { out_at: daysAgo(4), out_km: 50000, out_fuel: 8 });
    let owing = (await call('GET', '/dashboard')).data.choferes.owing[0];
    assert.equal(owing.days_owed, 5);
    await call('POST', `/reservations/${r.id}/payments`, { amount: 50000, method: 'efectivo' });
    const pago = await call('POST', `/reservations/${r.id}/payments`, { amount: 50000, method: 'repuesto', notes: 'Batería nueva' });
    assert.equal(pago.data.payments.at(-1).notes, 'Batería nueva');
    owing = (await call('GET', '/dashboard')).data.choferes.owing[0];
    assert.equal(owing.days_owed, 3);
    // El repuesto queda también como gasto del auto (la plata no entró a caja).
    const rep = db.prepare("SELECT * FROM expenses WHERE kind = 'repuestos' AND vehicle_id = ?").get(vehicle);
    assert.equal(rep.amount, 50000);
    assert.match(rep.description, /Batería nueva \(lo pagó el chofer/);
  } finally {
    server.close();
  }
});

test('alquiler semanal: se cobra por semana, se renueva solo y suma km extra, multas y recargo', () => {
  const { db, cat, vehicle, customer } = fleet();
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: daysAgo(15), return_at: daysAgo(8), status: 'confirmada' });
  assert.equal(r.total, 100000);
  assert.equal(r.pricing.periods, 1);
  assert.equal(r.pricing.km_included, 1000);

  // Se entregó hace 15 días: al abrir el panel quedan 3 semanas (la 3.ª empezó hace 1 día).
  R.checkout(db, r.id, { out_at: daysAgo(15), out_km: 50000, out_fuel: 8 }, 1);
  C.renewDue(db);
  let x = R.getReservation(db, r.id);
  assert.deepEqual(x.periods.map((p) => p.n), [1, 2, 3]);
  assert.equal(x.total, 300000);
  assert.ok(x.return_at > fmtLocal(new Date()), 'la devolución pasa al fin de la semana en curso');
  assert.equal(C.renew(db, r.id), 0, 'no se renueva dos veces');

  // Sin pagos: la 1.ª lleva 15 días de atraso, la 2.ª 8 y la 3.ª 1 → 24 días × 2.000.
  assert.equal(x.late_fee.total, 48000);
  R.addPayment(db, r.id, { kind: 'pago', amount: 300000 }, 1);
  x = R.getReservation(db, r.id);
  assert.equal(x.late_fee.total, 48000, 'pagar hoy no borra el atraso que ya pasó');

  // 3.500 km en 3 semanas con 1.000 por semana: 500 de más × 50. Una segunda lectura igual no vuelve a cobrar.
  assert.deepEqual(C.kmReading(db, x, 53500, 1), { km: 500, amount: 25000 });
  assert.equal(C.kmReading(db, R.getReservation(db, r.id), 53500, 1), null);
  C.addCharge(db, x, { kind: 'multa', amount: 15000, reference: 'Acta 99', date: daysAgo(3) }, 1);
  x = R.getReservation(db, r.id);
  assert.equal(x.balance.due, 300000 + 25000 + 15000 + 48000);
  assert.equal(x.balance.pending, 25000 + 15000 + 48000);

  // Lo devuelve hoy: se cobran los km que faltaban y queda cerrado, sin cargo de "demora".
  x = R.checkin(db, r.id, { in_km: 53700, in_fuel: 8 }, 1);
  assert.equal(x.status, 'finalizada');
  assert.equal(x.charges.filter((c) => c.kind === 'km').reduce((a, c) => a + c.km, 0), 700);
  assert.equal(x.contract.final_total, 300000);
  assert.equal(db.prepare('SELECT status, km FROM vehicles WHERE id = ?').get(vehicle).km, 53700);
});

test('modo turismo: la entrega no arma períodos y todo se calcula como siempre', () => {
  const { db, cat, vehicle, customer } = fleet('turismo');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: daysAgo(15), return_at: daysAgo(12), status: 'confirmada' });
  assert.equal(r.total, 60000); // 3 días × 20.000
  assert.equal(r.pricing.periods, undefined);
  R.checkout(db, r.id, { out_at: daysAgo(15), out_km: 50000, out_fuel: 8 }, 1);
  C.renewDue(db);
  const x = R.getReservation(db, r.id);
  assert.deepEqual(x.periods, []);
  assert.equal(x.return_at, daysAgo(12));
  assert.equal(x.balance.due, 60000);
});

test('API: tipo de negocio, multas, lectura de km, Hoy y gastos en las estadísticas', async () => {
  const { db, cat, vehicle, customer } = fleet();
  ensureAdmin(db);
  const server = createApp(db).listen(0);
  await new Promise((ok) => server.once('listening', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie;
  const call = async (method, p, body) => {
    const res = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: body && JSON.stringify(body) });
    if (!cookie && res.headers.get('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  try {
    await call('POST', '/api/auth/login', { email: 'admin@rentacar.local', password: 'admin123' });
    assert.equal((await call('POST', '/api/auth/password', { current: 'admin123', password: 'ChoferesPrueba2026' })).status, 200);
    assert.equal((await call('PUT', '/api/settings', { business_mode: 'otro' })).status, 400);
    assert.equal((await call('PUT', '/api/settings', { rent_period: 'anio' })).status, 400);
    const s = (await call('GET', '/api/settings')).data;
    assert.equal(s.business_mode, 'choferes');
    assert.match(s.contract_terms_choferes, /RENOVACIÓN/);

    const r = (await call('POST', '/api/reservations', { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: daysAgo(1), return_at: C.addPeriod(daysAgo(1), 'semana'), status: 'confirmada' })).data;
    assert.equal((await call('POST', `/api/reservations/${r.id}/km`, { km: 50100 })).status, 409, 'antes de entregar no hay lectura de km');
    assert.equal((await call('POST', `/api/reservations/${r.id}/checkout`, { out_km: 50000, out_fuel: 8 })).status, 200);
    const fined = (await call('POST', `/api/reservations/${r.id}/charges`, { kind: 'multa', amount: 8000, reference: 'Fotomulta' })).data;
    assert.equal(fined.charges.length, 1);
    assert.equal((await call('POST', `/api/reservations/${r.id}/charges`, { amount: 0 })).status, 400);
    const read = (await call('POST', `/api/reservations/${r.id}/km`, { km: 51300 })).data;
    assert.deepEqual(read.km_charge, { km: 300, amount: 15000 });
    const unfined = (await call('DELETE', `/api/reservations/${r.id}/charges/${fined.charges.find((c) => c.kind === 'multa').id}`)).data;
    assert.equal(unfined.charges.length, 1);

    // Hoy: debe la semana y los km; el auto (51.300 km, service cada 10.000) no lo necesita hasta cerca de los 60.000.
    const hoy = (await call('GET', '/api/dashboard')).data;
    assert.equal(hoy.choferes.owing[0].pending, 100000 + 15000);
    assert.deepEqual(hoy.choferes.service_due, []);
    db.prepare('UPDATE vehicles SET km = 59600 WHERE id = ?').run(vehicle);
    assert.equal((await call('GET', '/api/dashboard')).data.choferes.service_due[0].next_service_km, 60000);
    // Con el service hecho a los 59.800 (cargado en el taller), el próximo es a los 69.800.
    db.prepare("INSERT INTO maintenance (vehicle_id, kind, km, status) VALUES (?, 'service', 59800, 'cerrado')").run(vehicle);
    assert.deepEqual((await call('GET', '/api/dashboard')).data.choferes.service_due, []);

    // Gastos del auto: se restan del resultado del mes.
    const today = fmtLocal(new Date()).slice(0, 10);
    assert.equal((await call('POST', '/api/expenses', { vehicle_id: vehicle, date: today, kind: 'repuestos', amount: 40000 })).status, 201);
    await call('POST', '/api/expenses', { vehicle_id: vehicle, date: today, kind: 'combustible', amount: 10000 });
    await call('POST', `/api/reservations/${r.id}/payments`, { kind: 'pago', amount: 100000 });
    const st = computeStats(db, { from: today, to: today });
    assert.equal(st.totals.expenses, 50000);
    assert.deepEqual(st.cash, { income: 100000, shop_cost: 0, expenses: 50000, net: 50000 });
    assert.equal(st.vehicles[0].expenses, 50000);
    assert.equal(st.expenses[0].kind, 'repuestos');
  } finally {
    server.close();
  }
});

test('devolverlo justo al terminar la semana, o dentro de la tolerancia de horas, no abre otra semana', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'grace_hours', '2');
  const start = daysAgo(14);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: C.addPeriod(start, 'semana'), status: 'confirmada' });
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  const end2 = C.addPeriod(C.addPeriod(start, 'semana'), 'semana'); // fin de la 2.ª semana
  const later = (at, min) => fmtLocal(new Date(new Date(at.replace('T', ' ')).getTime() + min * 60000));
  const x = R.checkin(db, r.id, { in_at: later(end2, 90), in_km: 51000, in_fuel: 8 }, 1);
  assert.equal(x.periods.length, 2);
  assert.equal(x.contract.final_total, 200000);
});

test('demo de autos para trabajo: flota, choferes que deben, licencia vencida, service y gastos', () => {
  const { seedChoferes } = require('../src/seed');
  const db = openDb(':memory:');
  ensureAdmin(db);
  assert.equal(seedChoferes(db), true);
  assert.equal(seedChoferes(db), false, 'no se carga dos veces');
  const hoy = C.dashboardChoferes(db, R.getReservation, fmtLocal(new Date()).slice(0, 10));
  assert.deepEqual(
    hoy.owing.map((o) => [o.customer_name, o.pending, o.late_fee]),
    [
      ['Ramiro Díaz', 230000 + 15000 + 48000 + 400 * 90, 15000], // semana, recargo, multa y km de más
      ['Carla Gómez', 190000 + 5000, 5000],
    ],
  );
  assert.deepEqual(hoy.license_expired.map((x) => x.customer_name), ['Lucía Fernández']);
  assert.deepEqual(hoy.service_due.map((v) => v.plate), ['AG606MN']);
  const done = R.getReservation(db, db.prepare("SELECT id FROM reservations WHERE status = 'finalizada'").get().id);
  assert.equal(done.balance.pending, 0);
  assert.equal(done.balance.deposit_held, 0);
  assert.ok(db.prepare('SELECT COUNT(*) AS n FROM expenses').get().n >= 6);
});

test('Panel de Floty: una agencia nueva puede arrancar como "autos para trabajo"', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { openPlatform } = require('../src/platform');
  const { getSetting } = require('../src/db');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-choferes-'));
  const file = path.join(dir, 'rentacar.db');
  const platform = openPlatform(openDb(file), file);
  const trabajo = platform.create({ name: 'Flota Norte', country: 'AR', admin_name: 'Ana', admin_email: 'ana@flota-norte.test', business_mode: 'choferes' });
  const turismo = platform.create({ name: 'Rent Sur', country: 'AR', admin_name: 'Beto', admin_email: 'beto@rent-sur.test' });
  assert.equal(getSetting(platform.get(trabajo.company.id).db, 'business_mode'), 'choferes');
  assert.equal(getSetting(platform.get(turismo.company.id).db, 'business_mode'), 'turismo');
  assert.equal(platform.stats(trabajo.company.id).business_mode, 'choferes');
});

test('descontar días (el auto estuvo roto): valen 0, bajan la deuda sin pasar por la caja, quedan en el historial y la renovación sigue al precio', () => {
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-01T10:00', return_at: '2026-11-02T10:00', status: 'confirmada' });
  R.checkout(db, r.id, { out_at: '2026-11-01T10:00', out_km: 50000, out_fuel: 8 }, 1);
  C.renew(db, r.id, '2026-11-06T12:00'); // del 01 al 06: 6 días a 20.000
  const before = R.getReservation(db, r.id);
  assert.equal(before.total, 120000);

  assert.throws(() => C.freeDays(db, before, { from: '2026-11-03', to: '2026-11-04' }, 1), /motivo/);
  assert.throws(() => C.freeDays(db, before, { from: '2026-11-04', to: '2026-11-03', reason: 'x' }, 1), /Fechas/);
  assert.throws(() => C.freeDays(db, before, { from: '2026-12-01', to: '2026-12-02', reason: 'x' }, 1), /No hay días/);
  assert.deepEqual(C.freeDays(db, before, { from: '2026-11-03', to: '2026-11-04', reason: 'Auto en el taller' }, 1), { periods: 2, amount: 40000 });

  const after = R.getReservation(db, r.id);
  assert.deepEqual(after.periods.map((p) => p.amount), [20000, 20000, 0, 0, 20000, 20000]);
  assert.equal(after.total, 80000);
  assert.equal(after.balance.pending - after.late_fee.total, 80000);
  assert.ok(after.late_fee.days < before.late_fee.days, 'los días descontados no suman atraso');
  assert.equal(after.payments.length, 0, 'no es un cobro: la caja no se toca');
  const log = after.log.find((l) => l.action === 'dias_descontados');
  assert.deepEqual(JSON.parse(log.detail), { desde: '2026-11-03', hasta: '2026-11-04', periodos: 2, importe: 40000, motivo: 'Auto en el taller' });
  assert.equal(C.dashboardChoferes(db, R.getReservation, '2026-11-06').owing[0].days_owed, 4);
  // Volver a descontar los mismos días no hace nada.
  assert.throws(() => C.freeDays(db, after, { from: '2026-11-03', to: '2026-11-04', reason: 'x' }, 1), /No hay días/);

  // Descontar el último día no deja en 0 los que siguen.
  C.freeDays(db, after, { from: '2026-11-06', reason: 'Sigue en el taller' }, 1);
  C.renew(db, r.id, '2026-11-08T12:00');
  assert.deepEqual(R.getReservation(db, r.id).periods.slice(-3).map((p) => p.amount), [0, 20000, 20000]);

  // Finalizado y con el contrato cerrado también se puede: baja el total de la reserva y el total final del contrato.
  R.checkin(db, r.id, { in_km: 50100, in_fuel: 8 }, 1);
  const closed = R.getReservation(db, r.id);
  assert.equal(closed.status, 'finalizada');
  assert.ok(closed.contract.closed_at);
  assert.deepEqual(C.freeDays(db, closed, { from: '2026-11-08', reason: 'Se pisaba con otra reserva' }, 1), { periods: 1, amount: 20000 });
  const fixed = R.getReservation(db, r.id);
  assert.equal(fixed.total, closed.total - 20000);
  assert.equal(fixed.contract.final_total, closed.contract.final_total - 20000);
  assert.equal(fixed.status, 'finalizada');
  // Sumar días deshace el descuento, también finalizado.
  assert.deepEqual(C.restoreDays(db, fixed, { from: '2026-11-08', reason: 'Lo trabajó' }, 1), { periods: 1, amount: 20000 });
  const back = R.getReservation(db, r.id);
  assert.deepEqual([back.total, back.contract.final_total], [closed.total, closed.contract.final_total]);
});

test('sumar días: los descontados vuelven a lo que valían, el día libre solo si se elige ese día', () => {
  const { db, cat, vehicle, customer } = fleet();
  for (const [k, v] of Object.entries({ rent_period: 'dia', pay_modes: '1' })) setSetting(db, k, v);
  // Lunes 02/11 a domingo 08/11; libre los miércoles y otro precio de viernes a domingo.
  const id = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: '2026-11-02T07:00', return_at: '2026-11-09T07:00', status: 'confirmada', shift: 'manana', day_rate: 50000, weekend_rate: 60000, weekend_from: 5, rest_weekday: 3 }).id;
  R.checkout(db, id, { vehicle_id: vehicle, out_at: '2026-11-02T07:00', out_km: 50000, out_fuel: 8 }, 1);
  const get = () => R.getReservation(db, id);
  const amounts = () => get().periods.map((p) => p.amount);
  const week = [50000, 50000, 0, 50000, 60000, 60000, 60000];
  assert.deepEqual(amounts(), week);
  assert.throws(() => C.restoreDays(db, get(), { from: '2026-11-02', to: '2026-11-08', reason: 'x' }, 1), /No hay días/);
  assert.throws(() => C.restoreDays(db, get(), { from: '2026-11-04' }, 1), /motivo/);

  C.freeDays(db, get(), { from: '2026-11-03', to: '2026-11-06', reason: 'Roto' }, 1);
  db.prepare('UPDATE reservations SET day_rate = 70000 WHERE id = ?').run(id); // cambió el precio en el medio
  assert.deepEqual(C.restoreDays(db, get(), { from: '2026-11-02', to: '2026-11-08', reason: 'Andaba' }, 1), { periods: 3, amount: 160000 });
  assert.deepEqual(amounts(), week, 'vuelven a lo que valían y el miércoles sigue libre');
  assert.equal(get().total, 330000);
  assert.equal(JSON.parse(get().log.find((l) => l.action === 'dias_sumados').detail).importe, 160000);

  C.restoreDays(db, get(), { from: '2026-11-04', to: '2026-11-04', reason: 'Trabajó su día libre' }, 1);
  assert.equal(amounts()[2], 70000);

  // Descontado antes de que se guardara lo que valía: va a su precio.
  db.prepare('UPDATE rental_periods SET amount = 0 WHERE reservation_id = ? AND n = 5').run(id);
  C.restoreDays(db, get(), { from: '2026-11-06', to: '2026-11-07', reason: 'x' }, 1);
  assert.equal(amounts()[4], 60000);
});

test('link de pagos del chofer: sube el comprobante, cuenta cuando la agencia lo confirma y el descuento de la semana se aplica solo', () => {
  const P = require('../src/payproofs');
  const { db, cat, vehicle, customer } = fleet();
  setSetting(db, 'rent_period', 'dia');
  setSetting(db, 'week_ahead_discount_pct', '10');
  setSetting(db, 'extra_pay_methods', 'Bancon flota\nBrubank');
  setSetting(db, 'pay_modes', '1');
  const start = daysAgo(0);
  const r = R.createReservation(db, { customer_id: customer, category_id: cat, vehicle_id: vehicle, pickup_at: start, return_at: C.addPeriod(start, 'dia'), status: 'confirmada', day_rate: 50000, shift: 'manana' });
  assert.throws(() => P.link(db, r.id), /auto entregado/);
  R.checkout(db, r.id, { out_at: start, out_km: 50000, out_fuel: 8 }, 1);
  const { pay_token } = P.link(db, r.id);
  assert.equal(P.link(db, r.id).pay_token, pay_token, 'es siempre el mismo link');

  const v = P.view(db, pay_token);
  assert.equal(v.pending, 50000);
  assert.deepEqual(v.methods, ['Bancon flota', 'Brubank']);
  assert.equal(v.week.net, 315000);
  assert.throws(() => P.view(db, 'otro'), /no está disponible/);
  assert.throws(() => P.uploadTarget(db, pay_token, { amount: '0', method: 'Brubank' }), /importe/);
  assert.throws(() => P.uploadTarget(db, pay_token, { amount: '100', method: 'Otro banco' }), /cuenta/);

  // Subido no cuenta: sigue debiendo hasta que la agencia lo confirma.
  const t = P.uploadTarget(db, pay_token, { amount: '315000', method: 'Bancon flota' });
  const id = P.addProof(db, t.r, { amount: t.amount, method: t.method, fileId: null });
  assert.equal(P.view(db, pay_token).pending, 50000);
  assert.equal(P.pending(db)[0].customer_name, 'Chofer Prueba');

  const done = P.confirm(db, id, {}, 1);
  assert.equal(done.payments[0].method, 'Bancon flota');
  assert.equal(done.charges.find((c) => c.kind === 'descuento').amount, -35000, 'la semana adelantada lleva su 10%');
  assert.ok(done.balance.pending < 0, 'queda a favor: los otros 6 días todavía no se sumaron');
  assert.equal(P.view(db, pay_token).paid_until, C.addPeriod(start, 'semana'), 'el link muestra hasta cuándo tiene pagado');
  assert.throws(() => P.confirm(db, id, {}, 1), /ya se revisó/);
  assert.equal(P.pending(db).length, 0);

  // Rechazado: no se registra nada y el chofer ve el motivo.
  const id2 = P.addProof(db, t.r, { amount: 1000, method: 'Brubank', fileId: null });
  P.reject(db, id2, { reason: 'No llegó la transferencia' }, 1);
  const last = P.view(db, pay_token).proofs[0];
  assert.deepEqual([last.status, last.reason], ['rechazado', 'No llegó la transferencia']);
  assert.equal(R.getReservation(db, r.id).payments.length, 1);
});
