'use strict';

const { getSettings, setSetting } = require('./db');
const { addMonths } = require('./owner-book');
const { fail, fmtLocal, nowLocal, parseLocal, round2, toStamp, tx, toAgency } = require('./util');

/**
 * Modo "autos para choferes" (Configuración → Tipo de negocio): el auto se alquila por día, semana o mes
 * a un chofer de apps, se cobra por adelantado al empezar cada período y se renueva solo hasta que lo devuelve.
 * Cada empresa elige su modo; con el modo turismo nada de esto corre.
 */
const PERIODS = { dia: 'día', semana: 'semana', mes: 'mes' };
const DAY = 86400000;

const isChoferes = (settings) => settings.business_mode === 'choferes';
const periodOf = (settings) => (PERIODS[settings.rent_period] ? settings.rent_period : 'semana');
/** Período de un alquiler: el de la agencia o, cobrando por día, el turno de 12 horas si el auto paga cada 12 (con el calendario por turnos ese dato no se ve ni se usa). */
function carPeriod(db, vehicleId, settings) {
  const period = periodOf(settings);
  if (period !== 'dia' || !vehicleId || String(settings.pay_modes) !== '1' || String(settings.shift_board) === '1') return period;
  const v = db.prepare('SELECT pay_every FROM vehicles WHERE id = ?').get(vehicleId);
  return v && Number(v.pay_every) === 12 ? '12h' : period;
}

/**
 * Turnos (agencias con modalidad de pago): dos choferes comparten el auto, uno a la mañana y otro a la noche.
 * Cada alquiler paga por día su turno, con su precio, uno distinto de viernes a domingo y un día libre por semana.
 */
const SHIFTS = { manana: 'mañana', noche: 'noche' };
const HOURS = { manana: ['07:00', '19:00'], noche: ['19:00', '07:00'] }; // [empieza, termina] (de noche termina al día siguiente)
const restDayOf = (r) => (r && r.rest_weekday !== null && r.rest_weekday !== undefined && r.rest_weekday !== '' ? Number(r.rest_weekday) : null);
const hasTerms = (r) => !!r && (!!r.shift || r.day_rate > 0 || r.weekend_rate > 0 || restDayOf(r) !== null);

/** Turno, precios y día libre de un alquiler tal como llegan del formulario: vacíos y valores raros quedan sin cargar. */
function normTerms(input, settings) {
  const shift = SHIFTS[input.shift] ? input.shift : null;
  const rest = restDayOf(input);
  const terms = {
    shift,
    day_rate: Number(input.day_rate) > 0 ? round2(Number(input.day_rate)) : 0,
    weekend_rate: Number(input.weekend_rate) > 0 ? round2(Number(input.weekend_rate)) : 0,
    weekend_from: Number(input.weekend_from) === 6 ? 6 : 5,
    rest_weekday: Number.isInteger(rest) && rest >= 0 && rest <= 6 ? rest : null,
  };
  if (hasTerms(terms) && !(isChoferes(settings) && periodOf(settings) === 'dia' && String(settings.pay_modes) === '1')) {
    fail(400, 'Los turnos y el precio por chofer son para autos de trabajo que cobran por día');
  }
  return terms;
}

const isWeekend = (day, from) => day === 0 || day >= (Number(from) === 6 ? 6 : 5);

/** Período de un alquiler: con turno se paga por día (el turno de 12 h de cada día); si no, el del auto. */
const rentalPeriod = (db, r, settings) => (r && r.shift ? 'dia' : carPeriod(db, r && r.vehicle_id, settings));

/**
 * Precio de cada período de un alquiler: el del chofer si lo tiene (su día libre vale 0, el fin de semana su precio de fin de semana),
 * si no, el del auto y, si tampoco, el de la categoría, que con modalidad de pago también puede tener precio de fin de semana. Cuenta el día en que empieza el período: el turno noche del viernes es del viernes.
 */
function rentalRate(db, r, period, settings) {
  const car = carRate(db, r.vehicle_id, period, settings.holidays);
  const cat = db.prepare('SELECT daily_rate, weekly_rate, monthly_rate, rest_day_rate, weekend_rate, weekend_from FROM categories WHERE id = ?').get(r.category_id);
  const catWeekend = !car && period === 'dia' && String(settings.pay_modes) === '1' && !!cat && cat.weekend_rate > 0;
  if (!hasTerms(r) && !catWeekend) return car;
  const rest = restDayOf(r);
  return (start) => {
    const day = parseLocal(start).getDay();
    if (day === rest) return 0;
    if (r.weekend_rate > 0 && isWeekend(day, r.weekend_from)) return r.weekend_rate;
    if (r.day_rate > 0) return r.day_rate;
    if (catWeekend && cat.rest_day_rate > 0 && isRestDay(start, settings.holidays)) return cat.rest_day_rate;
    if (catWeekend && isWeekend(day, cat.weekend_from)) return cat.weekend_rate;
    return car ? car(start) : periodRate(cat, period);
  };
}

/** Fin de un período que empieza en `at` (AAAA-MM-DDTHH:MM). El mes es de calendario: 31/01 + 1 mes = 28 o 29/02, y con `first` (inicio del alquiler) el siguiente vuelve al 31. */
function addPeriod(at, period, first = at) {
  if (period === 'mes') {
    const day = at.slice(0, 10);
    const cut = first.slice(8, 10) > day.slice(8) && addMonths(`${day.slice(0, 8)}31`, 0) === day; // quedó en el último día por ser un mes más corto
    return addMonths(cut ? day.slice(0, 8) + first.slice(8, 10) : day, 1) + at.slice(10);
  }
  const d = parseLocal(at);
  if (period === '12h') return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours() + 12, d.getMinutes()));
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + (period === 'dia' ? 1 : 7), d.getHours(), d.getMinutes()));
}

/**
 * Hora con la que se decide qué jornadas ya se deben (ajuste charge_delay_hours): con 3, la de las 7:00 se suma a las 10:00 y la de las 19:00, a las 22:00.
 * Así, al cambiar el turno, el link todavía sale con lo adeudado y sin la jornada nueva.
 * Con `r` (alquiler con turno) cuenta desde que empieza su turno, aunque le hayan entregado el auto más tarde: si la jornada del día ya se suma, vale todo ese día.
 */
function chargeClock(settings, now = nowLocal(), r = null) {
  const hours = periodOf(settings) === 'dia' ? Number(settings.charge_delay_hours) || 0 : 0;
  if (!(hours > 0)) return now;
  const at = fmtLocal(new Date(parseLocal(now).getTime() - hours * 3600000));
  if (!r || !HOURS[r.shift]) return at;
  const day = at.slice(11) >= HOURS[r.shift][0] ? at : fmtLocal(new Date(parseLocal(at).getTime() - DAY));
  return `${day.slice(0, 10)}T23:59`;
}

/** Cuántos períodos entran entre dos fechas (el último, aunque esté empezado, cuenta entero). */
function periodsBetween(from, to, period) {
  let n = 0;
  for (let end = from; end < to; end = addPeriod(end, period, from)) n++;
  return Math.max(1, n);
}

/** Precio de un período: la tarifa de la categoría para ese período o, si no tiene, la diaria multiplicada. */
function periodRate(category, period) {
  if (period === 'dia') return category.daily_rate;
  if (period === '12h') return category.daily_rate / 2;
  if (period === 'semana') return category.weekly_rate || category.daily_rate * 7;
  return category.monthly_rate || category.daily_rate * 30;
}

/**
 * Recargo por pagar tarde: cada período vence al empezar (se paga por adelantado). Se cuenta cuándo lo pagado
 * alcanzó a cubrir ese período (o hoy, si todavía no) y se cobran los días pasados la tolerancia.
 * shortcut: los pagos cubren primero el alquiler (no las multas), en orden; si hace falta imputar pagos a mano, guardar a qué período va cada uno.
 */
function lateFee(periods, payments, settings, now = nowLocal()) {
  const perDay = Number(settings.late_fee_per_day) || 0;
  if (!(perDay > 0)) return { total: 0, days: 0 };
  const grace = Number(settings.late_grace_days) || 0;
  const paid = payments
    .filter((p) => p.kind === 'pago' || p.kind === 'devolucion')
    .map((p) => ({ at: p.at, amount: p.kind === 'pago' ? p.amount : -p.amount }))
    .sort((a, b) => (a.at < b.at ? -1 : 1));
  let due = 0;
  let days = 0;
  for (const per of [...periods].sort((a, b) => a.n - b.n)) {
    due += per.amount;
    if (per.start_at > now) break;
    if (!(per.amount > 0)) continue; // un día libre no vence ni suma atraso
    // Cubierto desde el último pago que dejó lo pagado por encima (una devolución posterior lo vuelve a descubrir).
    let sum = 0;
    let covered = null;
    for (const p of paid) {
      sum += p.amount;
      if (sum < due - 0.005) covered = null;
      else covered ??= p.at;
    }
    const until = covered && covered < now ? covered : now;
    const late = Math.floor((parseLocal(until) - parseLocal(per.start_at)) / DAY) - grace;
    if (late > 0) days += late;
  }
  return { total: round2(days * perDay), days };
}

/** Cada jornada se debe desde que se suma (ajuste charge_delay_hours), también la primera (César, 31/12). `at`: chargeClock. */
const isDue = (p, at) => p.start_at <= at;
/** Los días que se cobran: los del alquiler o, en un cubre, sus jornadas. */
const chargedDays = (r) => (r.periods.length ? r.periods : r.cover_days || []);
/** Lo que debe hasta hoy: el saldo sin los días que todavía no empezaron (la semana se carga por adelantado al entregar el auto). */
const dueToday = (r, now = nowLocal(), at = now) =>
  Math.max(0, Math.min(r.balance.pending, round2(r.balance.pending - chargedDays(r).filter((p) => !isDue(p, at)).reduce((a, p) => a + p.amount, 0))));

/** Lo que baja lo que debe del alquiler sin ser plata suya: un descuento por forma de pago o el día que paga un cubre. */
const isCredit = (c) => c.kind === 'descuento' || c.kind === 'cubre';

/** Los pagos traen la hora del servidor en UTC ("2026-11-02 15:00:00"): se pasa a la hora local, como los períodos. */
const paymentsLocal = (payments) => payments.map((p) => ({ ...p, at: fmtLocal(toAgency(new Date(`${String(p.created_at).replace(' ', 'T')}Z`))) }));

/** Períodos, cargos (multas, km extra) y recargo por atraso de una reserva: los usa getReservation. */
function rentalExtras(db, r) {
  if (r.status === 'en_curso') {
    syncPlans(db, r.id);
    syncCovers(db, r.id);
  }
  const periods = db.prepare('SELECT * FROM rental_periods WHERE reservation_id = ? ORDER BY n').all(r.id);
  const charges = db.prepare('SELECT * FROM rental_charges WHERE reservation_id = ? ORDER BY date, id').all(r.id);
  // Un descuento por forma de pago cubre el alquiler igual que la plata: si no, el que pagó con descuento figuraría atrasado.
  const discounts = charges.filter(isCredit).map((c) => ({ kind: 'pago', amount: -c.amount, created_at: c.created_at }));
  const late = periods.length ? lateFee(periods, paymentsLocal([...r.payments, ...discounts]), getSettings(db)) : { total: 0, days: 0 };
  const plans = db.prepare('SELECT id, description, total, installments, start_date, charged, cancelled_at FROM payment_plans WHERE reservation_id = ? ORDER BY id').all(r.id);
  return { periods, charges, late_fee: late, shift_km: shiftKm(db, r, periods), plans };
}

/** Al entregar el auto: arma los períodos de la reserva desde la entrega, repartiendo el total entre ellos. */
/**
 * Precio propio del auto (lo pone la agencia en cada auto): el de cada período y, cobrando por día, el de domingos y feriados,
 * que también pueden ser libres (no se cobran). Sin precio propio ni días libres, null: se usa el de la categoría.
 */
function carRate(db, vehicleId, period, holidays) {
  const v =
    vehicleId &&
    db
      .prepare('SELECT v.period_rate, v.rest_day_rate, v.rest_day_free, c.daily_rate, c.weekly_rate, c.monthly_rate FROM vehicles v JOIN categories c ON c.id = v.category_id WHERE v.id = ?')
      .get(vehicleId);
  if (!v) return null;
  const daily = period === 'dia' || period === '12h';
  const free = daily && v.rest_day_free;
  if (!(v.period_rate > 0) && !free && period !== '12h') return null;
  const base = v.period_rate > 0 ? v.period_rate : periodRate(v, period);
  return (start) => {
    if (!daily || !isRestDay(start, holidays, period)) return base;
    if (free) return 0;
    return v.rest_day_rate > 0 ? v.rest_day_rate : base;
  };
}

/** Los períodos que abre la entrega; también se muestran antes, en la reserva sin entregar. */
function planPeriods(db, r, outAt) {
  const settings = getSettings(db);
  const period = rentalPeriod(db, r, settings);
  const n = periodsBetween(r.pickup_at, r.return_at, period);
  const car = rentalRate(db, r, period, settings);
  const amount = round2(r.total / n);
  // Con precio propio (auto o chofer), el descuento o el precio acordado de la reserva también vale: se reparte en la misma proporción.
  const factor = r.pricing && r.pricing.base > 0 ? r.total / r.pricing.base : 1;
  const list = [];
  let start = outAt;
  for (let i = 1; i <= n; i++) {
    const end = addPeriod(start, period, outAt);
    list.push({ n: i, start_at: start, end_at: end, amount: car ? round2(car(start) * factor) : amount });
    start = end;
  }
  return list;
}

function openPeriods(db, r, outAt) {
  const ins = db.prepare('INSERT INTO rental_periods (reservation_id, n, start_at, end_at, amount) VALUES (?, ?, ?, ?, ?)');
  for (const p of planPeriods(db, r, outAt)) ins.run(r.id, p.n, p.start_at, p.end_at, p.amount);
  syncReservation(db, r.id);
}

/** La reserva sigue a sus períodos: devolución = fin del último, total = la suma. */
function syncReservation(db, id) {
  const s = db.prepare('SELECT MIN(start_at) AS a, MAX(end_at) AS b, SUM(amount) AS t FROM rental_periods WHERE reservation_id = ?').get(id);
  const days = Math.max(1, Math.round((parseLocal(s.b) - parseLocal(s.a)) / DAY));
  db.prepare('UPDATE reservations SET return_at = ?, total = ?, days = ?, updated_at = ? WHERE id = ?').run(s.b, round2(s.t), days, nowLocal(), id);
}

/** Domingo o feriado de Configuración (DD/MM/AAAA). El día de un período diario es el de su mitad: de 23:00 a 23:00 cuenta el siguiente. */
function isRestDay(start, holidays, period = 'dia') {
  const day = fmtLocal(new Date(parseLocal(start).getTime() + (period === '12h' ? DAY / 4 : DAY / 2))).slice(0, 10);
  if (parseLocal(`${day}T12:00`).getDay() === 0) return true;
  return String(holidays || '')
    .split(',')
    .some((h) => {
      const m = h.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
      return m && `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` === day;
    });
}

/** Importe del período que sigue a otro: lo usan la renovación y el descuento por semana adelantada. */
function nextAmount(db, reservationId, settings) {
  const cat = db.prepare('SELECT c.daily_rate, c.rest_day_rate, r.vehicle_id, r.category_id, r.shift, r.day_rate, r.weekend_rate, r.weekend_from, r.rest_weekday FROM reservations r JOIN categories c ON c.id = r.category_id WHERE r.id = ?').get(reservationId);
  const period = rentalPeriod(db, cat, settings);
  const rest = period === 'dia' && cat && cat.rest_day_rate > 0;
  // Con precio propio del auto, cada renovación va a ese precio (si la agencia lo cambia, el período siguiente ya sale con el nuevo).
  const car = cat && rentalRate(db, cat, period, settings);
  // Un día descontado (freeDays) vale 0: el siguiente vuelve al último precio cobrado.
  const paidLast = db.prepare('SELECT amount FROM rental_periods WHERE reservation_id = ? AND amount > 0 ORDER BY n DESC LIMIT 1').get(reservationId);
  const base = (prev) => prev.amount || (paidLast ? paidLast.amount : 0);
  const amountAfter = (prev, start) => {
    if (car) return car(start);
    if (!rest) return base(prev);
    if (isRestDay(start, settings.holidays)) return cat.rest_day_rate;
    return isRestDay(prev.start_at, settings.holidays) ? cat.daily_rate : base(prev);
  };
  return { period, amountAfter };
}

/**
 * Renovación automática: mientras el auto siga con el chofer, cada período vencido abre el siguiente al mismo precio.
 * Cobro por día con tarifa de domingos y feriados en la categoría: esos días van a esa tarifa y el día siguiente vuelve a la diaria.
 */
function renew(db, reservationId, now = nowLocal(), userId = null) {
  let last = db.prepare('SELECT * FROM rental_periods WHERE reservation_id = ? ORDER BY n DESC LIMIT 1').get(reservationId);
  // El período siguiente arranca recién pasado el fin del actual (devolverlo justo al terminar no abre otro).
  if (!last || last.end_at >= now) return 0;
  const settings = getSettings(db);
  const { period, amountAfter } = nextAmount(db, reservationId, settings);
  const first = db.prepare('SELECT start_at FROM rental_periods WHERE reservation_id = ? ORDER BY n LIMIT 1').get(reservationId).start_at;
  const ins = db.prepare('INSERT INTO rental_periods (reservation_id, n, start_at, end_at, amount) VALUES (?, ?, ?, ?, ?)');
  const logIns = db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'renovado', ?)");
  // Auto alquilado que está en el taller: el chofer espera sin pagar, así que el período que empieza esos días vale 0 (pedido de Fede, 27/12).
  const inShop = db.prepare(
    "SELECT 1 FROM maintenance m JOIN reservations r ON r.vehicle_id = m.vehicle_id WHERE r.id = ? AND m.start_date <= ? AND (m.status = 'abierto' OR m.end_date >= ?) LIMIT 1",
  );
  let added = 0;
  tx(db, () => {
    while (last.end_at < now) {
      const day = last.end_at.slice(0, 10);
      const next = { n: last.n + 1, start_at: last.end_at, end_at: addPeriod(last.end_at, period, first), amount: inShop.get(reservationId, day, day) ? 0 : amountAfter(last, last.end_at) };
      ins.run(reservationId, next.n, next.start_at, next.end_at, next.amount);
      logIns.run(reservationId, userId, JSON.stringify({ periodo: next.n, desde: next.start_at, hasta: next.end_at, importe: next.amount }));
      last = next;
      added++;
    }
    syncReservation(db, reservationId);
  });
  return added;
}

/** Renueva todos los alquileres vencidos que siguen en curso (se llama al abrir el panel y las reservas). */
/**
 * Corregir desde cuándo corre un alquiler en curso (por ejemplo, uno que venía de antes y se cargó con otra fecha):
 * se rearman los períodos desde la fecha nueva hasta hoy, al precio de ahora. Los pagos no se tocan.
 * En uno finalizado no se rearma nada: se corren los mismos períodos a la fecha nueva.
 */
function restart(db, id, at, userId = null) {
  const r = db.prepare('SELECT r.*, c.daily_rate, c.weekly_rate, c.monthly_rate, c.rest_day_rate FROM reservations r JOIN categories c ON c.id = r.category_id WHERE r.id = ?').get(Number(id));
  if (!r) fail(404, 'Reserva inexistente');
  const periods = db.prepare('SELECT id, start_at, end_at FROM rental_periods WHERE reservation_id = ? ORDER BY n').all(r.id);
  if (!['en_curso', 'finalizada'].includes(r.status) || !periods.length) fail(409, 'Solo se corrige el inicio de un alquiler en curso o finalizado');
  const start = String(at || '').slice(0, 16);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(start) || Number.isNaN(parseLocal(start).getTime())) fail(400, 'Fecha de inicio inválida');
  const now = nowLocal();
  if (start > now) fail(400, 'El inicio no puede ser una fecha que todavía no llegó');
  if (r.status === 'finalizada') {
    // Ya terminó (se cargó tarde, con la fecha del día): los mismos días e importes, corridos a la fecha real.
    const delta = parseLocal(start).getTime() - parseLocal(periods[0].start_at).getTime();
    const move = (x) => fmtLocal(new Date(parseLocal(x).getTime() + delta));
    return tx(db, () => {
      const upd = db.prepare('UPDATE rental_periods SET start_at = ?, end_at = ? WHERE id = ?');
      for (const p of periods) upd.run(move(p.start_at), move(p.end_at), p.id);
      db.prepare('UPDATE reservations SET pickup_at = ? WHERE id = ?').run(start, r.id);
      db.prepare('UPDATE contracts SET out_at = ? WHERE reservation_id = ?').run(start, r.id);
      db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'inicio_corregido', ?)").run(r.id, userId, JSON.stringify({ antes: periods[0].start_at, ahora: start }));
      syncReservation(db, r.id);
    });
  }
  const settings = getSettings(db);
  const period = rentalPeriod(db, r, settings);
  const car = rentalRate(db, r, period, settings);
  const rest = period === 'dia' && r.rest_day_rate > 0 && isRestDay(start, settings.holidays);
  const amount = car ? car(start) : rest ? r.rest_day_rate : periodRate(r, period);
  tx(db, () => {
    db.prepare('DELETE FROM rental_periods WHERE reservation_id = ?').run(r.id);
    // Los días de un cubre anteriores al inicio nuevo ya no se cobran: tampoco se descuentan.
    db.prepare("DELETE FROM rental_charges WHERE reservation_id = ? AND kind = 'cubre' AND date < ?").run(r.id, start.slice(0, 10));
    db.prepare('INSERT INTO rental_periods (reservation_id, n, start_at, end_at, amount) VALUES (?, 1, ?, ?, ?)').run(r.id, start, addPeriod(start, period), amount);
    db.prepare('UPDATE reservations SET pickup_at = ? WHERE id = ?').run(start, r.id);
    db.prepare('UPDATE contracts SET out_at = ? WHERE reservation_id = ?').run(start, r.id);
    db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'inicio_corregido', ?)").run(r.id, userId, JSON.stringify({ antes: r.pickup_at, ahora: start }));
    syncReservation(db, r.id);
  });
  renew(db, r.id, chargeClock(settings, now, r), userId);
}

function renewDue(db, now = nowLocal()) {
  const settings = getSettings(db);
  if (!isChoferes(settings)) return;
  const due = db
    .prepare("SELECT id, shift FROM reservations WHERE status = 'en_curso' AND return_at <= ? AND EXISTS (SELECT 1 FROM rental_periods p WHERE p.reservation_id = reservations.id)")
    .all(`${now.slice(0, 10)}T23:59`);
  for (const r of due) renew(db, r.id, chargeClock(settings, now, r));
  chargeKmWeeks(db, now);
}

/**
 * Lectura del cuentakilómetros: los km por período de la categoría por la cantidad de períodos son los permitidos;
 * lo que se pase (y no se haya cobrado en una lectura anterior) se cobra al precio del km excedente.
 */
function kmReading(db, r, km, userId, at = nowLocal()) {
  km = Number(km);
  if (!r.contract) fail(409, 'El auto todavía no se entregó');
  if (!(km >= r.contract.out_km)) fail(400, `El km tiene que ser mayor o igual al de la entrega (${r.contract.out_km})`);
  if (r.shift) return shiftReading(db, r, km, userId, at);
  // shortcut: pagando cada 12 horas cada turno suma km_per_period entero; si una agencia usa km limitados con turnos, dividirlos.
  const cat = db.prepare('SELECT km_per_period, extra_km_rate FROM categories WHERE id = ?').get(r.category_id);
  const periods = db.prepare('SELECT COUNT(*) AS n FROM rental_periods WHERE reservation_id = ?').get(r.id).n;
  const charged = db.prepare("SELECT COALESCE(SUM(km), 0) AS km FROM rental_charges WHERE reservation_id = ? AND kind = 'km'").get(r.id).km;
  const excess = km - r.contract.out_km + (r.contract.km_before || 0) - cat.km_per_period * periods - charged;
  db.prepare('UPDATE vehicles SET km = MAX(km, ?) WHERE id = ?').run(km, r.vehicle_id);
  if (!(cat.km_per_period > 0 && cat.extra_km_rate > 0 && excess > 0)) return null;
  const amount = round2(excess * cat.extra_km_rate);
  db.prepare("INSERT INTO rental_charges (reservation_id, kind, date, description, km, amount, created_by) VALUES (?, 'km', ?, ?, ?, ?, ?)").run(
    r.id,
    nowLocal().slice(0, 10),
    `Km excedentes (${excess} km, lectura ${km} km)`,
    excess,
    amount,
    userId || null,
  );
  return { km: excess, amount };
}

const kmCategory = (db, r) => db.prepare('SELECT km_per_period, extra_km_rate FROM categories WHERE id = ?').get(r.category_id);
const KM_MAX = 1000; // shortcut: más que esto entre dos lecturas se toma por un error de tipeo; si un auto lo hace de verdad, corregir su km en Autos.
/** Una lectura que salta demasiado desde la anterior es un número mal escrito (Rental Driver, 29/12: lecturas de 39.000.999 km). */
function kmJump(prev, km) {
  if (km - prev > KM_MAX) fail(400, `Son ${km - prev} km desde la última lectura del auto (${prev} km): revisá el número. Si el km del auto está mal cargado, corregilo en Autos`);
}
const addDays = (day, n) => {
  const d = parseLocal(`${day}T12:00`);
  d.setDate(d.getDate() + n);
  return fmtLocal(d).slice(0, 10);
};
const dmy = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}/${day.slice(0, 4)}`;
/** Lunes de la semana de un día. */
const monday = (day) => addDays(day, -((parseLocal(`${day}T12:00`).getDay() + 6) % 7));
/** Jornada de una lectura: la del turno noche se lee a la mañana siguiente. */
const shiftDay = (shift, at) => (shift === 'noche' && at.slice(11) < '12:00' ? addDays(at.slice(0, 10), -1) : at.slice(0, 10));
/**
 * Km de un conductor en una semana de lunes a domingo, con cualquier auto y alquiler (los km siguen al conductor), y los días que manejó.
 * shortcut: día trabajado = jornada con lectura a su nombre; si se saltean una lectura, ese día no suma sus km permitidos. Si pasa seguido, contar las jornadas del alquiler.
 */
const driverWeek = (db, customerId, mon) =>
  db.prepare('SELECT COALESCE(SUM(k.km), 0) AS km, COUNT(DISTINCT k.day) AS days FROM rental_km k JOIN reservations x ON x.id = k.reservation_id WHERE x.customer_id = ? AND k.day BETWEEN ? AND ?').get(customerId, mon, addDays(mon, 6));

/**
 * Lectura al terminar un turno: los km desde la lectura anterior del auto (la del otro turno) se le anotan al que manejó esa jornada,
 * el titular o su cubre. No cobra nada: lo que se pasa se cobra el lunes (chargeKmWeeks) o al devolver el auto.
 * shortcut: si se saltean una lectura, esos km quedan al que lee después; la pantalla muestra la última para poder corregirlo a tiempo.
 */
function shiftReading(db, r, km, userId, at) {
  const prev = db.prepare('SELECT km FROM vehicles WHERE id = ?').get(r.vehicle_id).km;
  kmJump(prev, km);
  const day = shiftDay(r.shift, at);
  const cover = db.prepare('SELECT cover_id FROM shift_covers WHERE reservation_id = ? AND from_date <= ? AND to_date >= ?').get(r.id, day, day);
  db.prepare('INSERT INTO rental_km (reservation_id, vehicle_id, at, week, reading, km, created_by, day) VALUES (?, ?, ?, 0, ?, ?, ?, ?)').run(cover ? cover.cover_id : r.id, r.vehicle_id, at, km, Math.max(0, km - prev), userId || null, day);
  db.prepare('UPDATE vehicles SET km = MAX(km, ?) WHERE id = ?').run(km, r.vehicle_id);
  return null;
}

/**
 * Lo que un conductor se pasó en una semana (lunes a domingo): tiene los km por día de su categoría por cada día que manejó (César, 30/12: 3 días = 750 km).
 * Va a su alquiler en curso o al último que tuvo; al que solo hizo de cubre, a su reserva de cubre. Lo ya cobrado de esa semana (al devolver el auto) no se repite.
 * Las lecturas de antes de este recuento (sin jornada) no cuentan.
 */
function chargeDriverWeek(db, customerId, mon, date) {
  const r = db.prepare("SELECT id, category_id FROM reservations WHERE customer_id = ? AND shift IS NOT NULL AND status IN ('en_curso', 'finalizada') ORDER BY source <> 'cubre' DESC, status = 'en_curso' DESC, id DESC LIMIT 1").get(customerId);
  if (!r) return;
  const cat = kmCategory(db, r);
  const w = driverWeek(db, customerId, mon);
  const ref = `Km ${mon}`;
  const charged = db.prepare("SELECT COALESCE(SUM(c.km), 0) AS km FROM rental_charges c JOIN reservations x ON x.id = c.reservation_id WHERE x.customer_id = ? AND c.kind = 'km' AND c.reference = ?").get(customerId, ref).km;
  const excess = w.km - cat.km_per_period * w.days - charged;
  if (!(cat.km_per_period > 0 && cat.extra_km_rate > 0 && excess > 0)) return;
  db.prepare("INSERT INTO rental_charges (reservation_id, kind, date, reference, description, km, amount) VALUES (?, 'km', ?, ?, ?, ?, ?)").run(r.id, date, ref, `Km de más en la semana del ${dmy(mon)} al ${dmy(addDays(mon, 6))} (${excess} km)`, excess, round2(excess * cat.extra_km_rate));
}

/** Devuelve el auto a mitad de semana: lo que se pasó se le cobra en ese momento, no el lunes (César, 30/12). Si solo cambia de auto, espera al lunes. */
const chargeKmReturn = (db, r, at) => chargeDriverWeek(db, r.customer_id, monday(shiftDay(r.shift, at)), at.slice(0, 10));

/**
 * Los lunes: a cada conductor que manejó en la semana que cerró se le cobra lo que se pasó. Una vez por semana: un cargo borrado no vuelve.
 * Recién al mediodía: el turno noche del domingo se lee el lunes a la mañana y esos km son de la semana que cierra.
 */
function chargeKmWeeks(db, now = nowLocal()) {
  const until = monday(fmtLocal(new Date(parseLocal(now).getTime() - DAY / 2)).slice(0, 10));
  const from = getSettings(db).km_charged_until || addDays(until, -7);
  if (from >= until) return;
  tx(db, () => {
    for (let mon = from; mon < until; mon = addDays(mon, 7)) {
      const drivers = db.prepare('SELECT DISTINCT x.customer_id AS id FROM rental_km k JOIN reservations x ON x.id = k.reservation_id WHERE k.day BETWEEN ? AND ?').all(mon, addDays(mon, 6));
      for (const d of drivers) chargeDriverWeek(db, d.id, mon, addDays(mon, 7));
    }
    setSetting(db, 'km_charged_until', until);
  });
}

/** Km del chofer de un turno: los de esta semana (lunes a domingo), los incluidos por los días que manejó, el total y la última lectura del auto (de cualquiera de los dos). */
function shiftKm(db, r, periods) {
  if (!r.shift || !r.vehicle_id || !periods.length) return null;
  const last = db
    .prepare('SELECT k.reading, k.at, k.reservation_id, c.full_name AS name FROM rental_km k JOIN reservations x ON x.id = k.reservation_id JOIN customers c ON c.id = x.customer_id WHERE k.vehicle_id = ? ORDER BY k.id DESC LIMIT 1')
    .get(r.vehicle_id);
  const w = driverWeek(db, r.customer_id, monday(nowLocal().slice(0, 10)));
  const perDay = kmCategory(db, r).km_per_period;
  return {
    week: w.km,
    per_day: perDay,
    included: perDay * w.days,
    total: db.prepare('SELECT COALESCE(SUM(km), 0) AS km FROM rental_km WHERE reservation_id = ? AND day IS NOT NULL').get(r.id).km,
    last: last ? { reading: last.reading, at: last.at, name: last.name, same: last.reservation_id === r.id } : null,
  };
}

/**
 * Descuentos por forma de pago que le corresponden hoy a un alquiler por día: el día en efectivo y la semana (7 días) por adelantado.
 * Empiezan en el primer día sin pagar. Si ese día ya pasó, debe de antes: solo queda el del efectivo, sobre el día de hoy. Las multas y cargos no cuentan.
 */
function discountOffers(db, r, now = nowLocal()) {
  const settings = getSettings(db);
  const pct = (k) => Math.min(100, Math.max(0, Number(settings[k]) || 0));
  const dayPct = pct('cash_day_discount_pct');
  const weekPct = pct('week_ahead_discount_pct');
  if (!(dayPct || weekPct) || r.status !== 'en_curso' || !r.periods.length || !isChoferes(settings)) return [];
  const { period, amountAfter } = nextAmount(db, r.id, settings);
  if (period !== 'dia') return [];
  now = chargeClock(settings, now, r); // hasta que se suma la jornada nueva, "hoy" es la anterior
  const extras = r.late_fee.total + r.charges.filter((c) => !isCredit(c)).reduce((a, c) => a + c.amount, 0);
  const rent = r.balance.pending - extras;
  const owed = rent >= 0 ? rent : Math.min(0, r.balance.pending); // lo que sobra paga primero las multas; recién después es saldo a favor
  let credit = r.periods.reduce((a, p) => a + p.amount, 0) - owed;
  let i = 0;
  const next = (d) => {
    const start_at = addPeriod(d.start_at, period);
    return r.periods[++i] || { start_at, end_at: addPeriod(start_at, period), amount: amountAfter(d, start_at) };
  };
  let day = r.periods[0];
  while (day.amount <= credit + 0.005) {
    credit -= day.amount;
    day = next(day);
    if (i > r.periods.length + 60) return []; // alquiler sin precio
  }
  if (day.end_at <= now) {
    // Atrasado en efectivo (pedido de César, 20/12): el % va sobre todo lo que paga, lo atrasado incluido. La semana adelantada sigue siendo para el que está al día.
    if (!dayPct) return [];
    let arrears = day.amount - credit;
    for (day = next(day); day.end_at <= now; day = next(day)) {
      arrears += day.amount;
      if (i > r.periods.length + 60) return [];
    }
    // Hoy es su día libre (vale 0) pero debe de antes: el % va igual, sobre lo atrasado (César, 22/12).
    const gross = round2(arrears + day.amount);
    const discount = round2((gross * dayPct) / 100);
    return [{ key: 'dia', pct: dayPct, gross, discount, net: round2(gross - discount), from: day.start_at, started: true, arrears: round2(arrears) }];
  }
  const offer =(key, p, gross, from) => ({ key, pct: p, gross: round2(gross), discount: round2((gross * p) / 100), net: round2(gross - round2((gross * p) / 100)), from, started: from <= now });
  const from = day.start_at;
  const offers = [];
  // Pago cargado con fecha vieja: si ya cargaron pagos de días posteriores, el primer día impago queda después de esa fecha; lo debe igual, así que el límite es hoy (César, 28/12).
  const today = chargeClock(settings, nowLocal(), r);
  if (dayPct && from <= addPeriod(now > today ? now : today, 'dia')) offers.push(offer('dia', dayPct, day.amount - credit, from));
  if (weekPct) {
    let gross = -credit;
    for (let d = 0; d < 7; d++) {
      gross += day.amount;
      day = next(day);
    }
    offers.push(offer('semana', weekPct, gross, from));
  }
  return offers;
}

/** El descuento queda como un cargo negativo, atado al pago que lo generó. */
function addDiscount(db, r, o, paymentId, userId, at = null) {
  // shortcut: si devuelve el auto antes de terminar una semana pagada con descuento, el descuento de los días sin usar se corrige a mano.
  db.prepare("INSERT INTO rental_charges (reservation_id, kind, date, reference, description, amount, created_by, created_at) VALUES (?, 'descuento', ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))").run(
    r.id,
    (at || nowLocal()).slice(0, 10),
    discountRef(paymentId),
    `${o.pct}% por ${o.key === 'dia' ? 'pagar el día en efectivo' : 'pagar la semana por adelantado'}`,
    -o.discount,
    userId || null,
    at && toStamp(at),
  );
}
const discountRef = (paymentId) => `Pago #${paymentId}`;

/** Multa u otro cargo a cuenta del chofer (se suma a lo que debe). */
function addCharge(db, r, input, userId) {
  const amount = Number(input.amount);
  if (!(amount > 0)) fail(400, 'Importe inválido');
  const kind = input.kind === 'otro' ? 'otro' : 'multa';
  db.prepare('INSERT INTO rental_charges (reservation_id, kind, date, reference, description, amount, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    r.id,
    kind,
    String(input.date || nowLocal()).slice(0, 10),
    input.reference || null,
    input.description || null,
    round2(amount),
    userId || null,
  );
}

/**
 * Plan de pagos: una deuda (un siniestro, por ejemplo) en cuotas iguales por día, desde una fecha.
 * Cada día se suma sola la cuota que toca, como un cargo 'cuota' que se ve en lo que debe el chofer.
 */
function addPlan(db, r, input, userId) {
  if (r.status !== 'en_curso') fail(409, 'El plan de pagos es para un alquiler en curso');
  const total = round2(Number(input.total));
  const n = Number(input.installments);
  const from = String(input.from || nowLocal()).slice(0, 10);
  if (!(total > 0)) fail(400, 'Importe inválido');
  if (!Number.isInteger(n) || n < 1 || n > 365) fail(400, 'La cantidad de cuotas va de 1 a 365');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from)) fail(400, 'Fecha inválida');
  const description = String(input.description || '').trim().slice(0, 120) || 'Plan de pagos';
  const id = Number(db.prepare('INSERT INTO payment_plans (reservation_id, description, total, installments, start_date, created_by) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, description, total, n, from, userId || null).lastInsertRowid);
  db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'plan_de_pagos', ?)").run(r.id, userId || null, JSON.stringify({ plan: id, motivo: description, total, cuotas: n, desde: from }));
  syncPlans(db, r.id);
}

const noon = (day) => parseLocal(`${day}T12:00`).getTime();

/** Suma las cuotas que ya tocan (una por día desde el inicio). Lleva la cuenta en el plan: una cuota borrada a mano no vuelve. */
function syncPlans(db, reservationId, today = nowLocal().slice(0, 10)) {
  const plans = db.prepare('SELECT * FROM payment_plans WHERE reservation_id = ? AND cancelled_at IS NULL AND charged < installments AND start_date <= ?').all(reservationId, today);
  for (const p of plans) {
    const due = Math.min(p.installments, Math.round((noon(today) - noon(p.start_date)) / DAY) + 1);
    if (due <= p.charged) continue;
    const each = round2(p.total / p.installments);
    db.exec('SAVEPOINT cuotas'); // no tx(): al entregar el auto al otro turno esto corre dentro de otra transacción
    try {
      for (let k = p.charged + 1; k <= due; k++) {
        const amount = k === p.installments ? round2(p.total - each * (p.installments - 1)) : each; // la última cuota redondea
        const date = fmtLocal(new Date(noon(p.start_date) + (k - 1) * DAY)).slice(0, 10);
        db.prepare("INSERT INTO rental_charges (reservation_id, kind, date, reference, description, amount) VALUES (?, 'cuota', ?, ?, ?, ?)").run(reservationId, date, `Plan #${p.id}`, `${p.description}: cuota ${k} de ${p.installments}`, amount);
      }
      db.prepare('UPDATE payment_plans SET charged = ? WHERE id = ?').run(due, p.id);
      db.exec('RELEASE cuotas');
    } catch (err) {
      db.exec('ROLLBACK TO cuotas; RELEASE cuotas');
      throw err;
    }
  }
}

/** Cortar un plan: dejan de sumarse cuotas; las que ya se sumaron quedan. */
const coverRef = (id) => `Cubre #${id}`;
/** Días que maneja un cubre (turnos.js): cuando se suma la jornada, se le descuenta al titular lo que paga el que cubre, sin pasar el precio de ese día. */
function syncCovers(db, reservationId, now = nowLocal()) {
  const covers = db.prepare('SELECT s.*, c.full_name FROM shift_covers s JOIN reservations r ON r.id = s.cover_id JOIN customers c ON c.id = r.customer_id WHERE s.reservation_id = ?').all(reservationId);
  if (!covers.length) return;
  const settings = getSettings(db);
  const at = chargeClock(settings, now, db.prepare('SELECT shift FROM reservations WHERE id = ?').get(reservationId));
  const rate = Number(settings.cover_rate) || 0;
  const weekend = Number(settings.cover_weekend_rate) || rate;
  const put = db.prepare(
    "INSERT INTO rental_charges (reservation_id, kind, date, reference, description, amount) SELECT ?, 'cubre', ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM rental_charges WHERE reservation_id = ? AND kind = 'cubre' AND reference = ? AND date = ?)",
  );
  for (const k of covers) {
    const days = db.prepare('SELECT start_at, amount FROM rental_periods WHERE reservation_id = ? AND amount > 0 AND substr(start_at, 1, 10) BETWEEN ? AND ?').all(reservationId, k.from_date, k.to_date);
    for (const p of days) {
      if (!isDue(p, at)) continue;
      const date = p.start_at.slice(0, 10);
      const amount = Math.min(p.amount, isWeekend(parseLocal(p.start_at).getDay(), 5) ? weekend : rate);
      if (amount > 0) put.run(reservationId, date, coverRef(k.id), `Lo paga ${k.full_name}`, -amount, reservationId, coverRef(k.id), date);
    }
  }
}

/** Primera jornada de un alquiler que cambia de turno el mismo día en que empezó. */
function firstPeriod(db, id, start) {
  const settings = getSettings(db);
  const r = db.prepare('SELECT r.*, c.daily_rate, c.weekly_rate, c.monthly_rate FROM reservations r JOIN categories c ON c.id = r.category_id WHERE r.id = ?').get(id);
  const rate = rentalRate(db, r, 'dia', settings);
  db.prepare('INSERT INTO rental_periods (reservation_id, n, start_at, end_at, amount) VALUES (?, 1, ?, ?, ?)').run(id, start, addPeriod(start, 'dia'), rate ? rate(start) : periodRate(r, 'dia'));
}

/**
 * Cambio de auto a mitad de semana (César, 30/12): los días que usó quedan al precio del auto viejo y las jornadas que todavía no empezaron pasan al del nuevo.
 * Se ajusta en proporción para respetar un precio acordado; un día descontado sigue en 0. `old` es la reserva antes del cambio.
 */
function repriceDays(db, old, vehicleId, categoryId, at) {
  const settings = getSettings(db);
  const rateFor = (r) => {
    const cat = db.prepare('SELECT daily_rate, weekly_rate, monthly_rate FROM categories WHERE id = ?').get(r.category_id);
    return rentalRate(db, r, 'dia', settings) || (() => periodRate(cat, 'dia'));
  };
  const before = rateFor(old);
  const after = rateFor({ ...old, vehicle_id: vehicleId, category_id: categoryId });
  const upd = db.prepare('UPDATE rental_periods SET amount = ? WHERE id = ?');
  for (const p of db.prepare('SELECT id, start_at, amount FROM rental_periods WHERE reservation_id = ? AND start_at > ?').all(old.id, at)) {
    const was = before(p.start_at);
    if (was > 0 || !p.amount) upd.run(was > 0 ? round2((p.amount * after(p.start_at)) / was) : after(p.start_at), p.id);
  }
  db.prepare('UPDATE rental_periods SET discounted = NULL WHERE reservation_id = ? AND start_at > ?').run(old.id, at); // si se vuelven a sumar, van al precio del auto nuevo
  syncReservation(db, old.id);
}

function cancelPlan(db, r, planId, userId) {
  const c = db.prepare('UPDATE payment_plans SET cancelled_at = ? WHERE id = ? AND reservation_id = ? AND cancelled_at IS NULL').run(nowLocal(), Number(planId), r.id);
  if (!c.changes) fail(404, 'Plan inexistente');
  db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'plan_de_pagos_cortado', ?)").run(r.id, userId || null, `#${planId}`);
}

/** Desde, hasta y motivo de descontar o sumar días. */
function daysInput(input) {
  const from = String(input.from || '').slice(0, 10);
  const to = String(input.to || from).slice(0, 10);
  const reason = String(input.reason || '').trim().slice(0, 200);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) fail(400, 'Fechas inválidas');
  if (!reason) fail(400, 'Falta el motivo');
  return { from, to, reason };
}

/**
 * Descontar días (por ejemplo, el auto estuvo en el taller): los períodos que empiezan entre esas fechas pasan a valer 0,
 * como el día libre del chofer. Baja lo que debe y el total del alquiler, sin pasar por la caja ni sumar atraso.
 * shortcut: solo los períodos ya abiertos (hasta hoy); si el auto sigue roto, descontar de nuevo los días siguientes.
 */
function freeDays(db, r, input, userId) {
  const { from, to, reason } = daysInput(input);
  // También en uno finalizado: un alquiler cargado tarde puede quedar con días pisados con otra reserva (César, 26/12).
  const periods = db.prepare('SELECT n, amount FROM rental_periods WHERE reservation_id = ? AND amount > 0 AND substr(start_at, 1, 10) BETWEEN ? AND ?').all(r.id, from, to);
  if (!periods.length) fail(400, 'No hay días cobrados entre esas fechas');
  const amount = round2(periods.reduce((a, p) => a + p.amount, 0));
  tx(db, () => {
    db.prepare('UPDATE rental_periods SET discounted = amount, amount = 0 WHERE reservation_id = ? AND amount > 0 AND substr(start_at, 1, 10) BETWEEN ? AND ?').run(r.id, from, to);
    // Si ese día manejó un cubre, lo que se le descontaba al titular ya está en el día que pasa a valer 0.
    db.prepare("DELETE FROM rental_charges WHERE reservation_id = ? AND kind = 'cubre' AND date BETWEEN ? AND ?").run(r.id, from, to);
    syncReservation(db, r.id);
    // Ya devuelto: el total final del contrato también baja.
    db.prepare('UPDATE contracts SET final_total = final_total - ? WHERE reservation_id = ? AND final_total IS NOT NULL').run(amount, r.id);
    db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'dias_descontados', ?)").run(
      r.id,
      userId || null,
      JSON.stringify({ desde: from, hasta: to, periodos: periods.length, importe: amount, motivo: reason }),
    );
  });
  return { periods: periods.length, amount };
}

/**
 * Sumar días (César, 30/12): lo contrario de descontar. Los días que valen 0 entre esas fechas se vuelven a cobrar: el descontado, a lo que valía; los demás, a su precio.
 * Su día libre queda libre, salvo que se elija ese solo día (lo trabajó).
 */
function restoreDays(db, r, input, userId) {
  const { from, to, reason } = daysInput(input);
  const zero = db.prepare('SELECT id, start_at, discounted FROM rental_periods WHERE reservation_id = ? AND amount = 0 AND substr(start_at, 1, 10) BETWEEN ? AND ?').all(r.id, from, to);
  const settings = getSettings(db);
  const period = rentalPeriod(db, r, settings);
  const rate = rentalRate(db, from === to ? { ...r, rest_weekday: null } : r, period, settings);
  const paid = db.prepare('SELECT amount FROM rental_periods WHERE reservation_id = ? AND amount > 0 ORDER BY n DESC LIMIT 1').get(r.id);
  const usual = paid ? paid.amount : periodRate(db.prepare('SELECT daily_rate, weekly_rate, monthly_rate FROM categories WHERE id = ?').get(r.category_id), period);
  const price = (p) => p.discounted || (rate ? rate(p.start_at) || (from === to ? usual : 0) : usual);
  const list = zero.map((p) => ({ id: p.id, amount: price(p) })).filter((p) => p.amount > 0);
  if (!list.length) fail(400, 'No hay días sin cobrar entre esas fechas');
  const amount = round2(list.reduce((a, p) => a + p.amount, 0));
  tx(db, () => {
    const upd = db.prepare('UPDATE rental_periods SET amount = ?, discounted = NULL WHERE id = ?');
    for (const p of list) upd.run(p.amount, p.id);
    syncReservation(db, r.id);
    // Ya devuelto: el total final del contrato también sube.
    db.prepare('UPDATE contracts SET final_total = final_total + ? WHERE reservation_id = ? AND final_total IS NOT NULL').run(amount, r.id);
    db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'dias_sumados', ?)").run(
      r.id,
      userId || null,
      JSON.stringify({ desde: from, hasta: to, periodos: list.length, importe: amount, motivo: reason }),
    );
  });
  return { periods: list.length, amount };
}

/**
 * Autos que necesitan service por kilómetros: el último del taller más el intervalo o, si no hay ninguno cargado,
 * el próximo múltiplo (60.000, 70.000…). Aparecen cuando les quedan 500 km o menos.
 */
function serviceDue(db, branch = null) {
  return db
    .prepare(
      `SELECT v.id, v.plate, v.brand, v.model, v.km, v.service_every_km,
         (SELECT MAX(m.km) FROM maintenance m WHERE m.vehicle_id = v.id AND m.kind = 'service') AS last_service_km
       FROM vehicles v WHERE v.service_every_km > 0${branch ? ' AND v.branch_id = ?' : ''} ORDER BY v.plate`,
    )
    .all(...(branch ? [branch] : []))
    .map((v) => ({
      ...v,
      next_service_km: v.last_service_km ? v.last_service_km + v.service_every_km : (Math.floor(v.km / v.service_every_km) + 1) * v.service_every_km,
    }))
    .filter((v) => v.km >= v.next_service_km - 500);
}

/** Para la pantalla Hoy: quién debe, autos que necesitan service y choferes con la licencia vencida. */
function dashboardChoferes(db, getReservation, today, branch = null) {
  const rentals = db
    .prepare(`SELECT id FROM reservations WHERE status = 'en_curso'${branch ? ' AND (pickup_branch_id = ? OR return_branch_id = ?)' : ''}`)
    .all(...(branch ? [branch, branch] : []))
    .map((x) => getReservation(db, x.id));
  const now = nowLocal();
  // Los cubres que ya empezaron y deben (César, 30/12). Se guardan finalizados; los que ya pagaron todo ni se abren.
  const covers = db
    .prepare(
      `SELECT id FROM reservations r WHERE source = 'cubre' AND status = 'finalizada' AND pickup_at <= ?${branch ? ' AND (pickup_branch_id = ? OR return_branch_id = ?)' : ''}
       AND (total > (SELECT COALESCE(SUM(CASE kind WHEN 'pago' THEN amount WHEN 'devolucion' THEN -amount END), 0) FROM payments WHERE reservation_id = r.id) OR EXISTS (SELECT 1 FROM rental_charges WHERE reservation_id = r.id))`,
    )
    .all(now, ...(branch ? [branch, branch] : []))
    .map((x) => getReservation(db, x.id));
  const owing = [...rentals, ...covers]
    .filter((r) => r.balance.due_today > 0.005) // se cobra por día: debe el que debe hasta hoy, no el que tiene la semana cargada (César, 30/12)
    .map((r) => {
      // Días que debe: lo pendiente del alquiler (sin recargos ni multas) sobre el precio del último período (con días a distinto precio es aproximado).
      const day = r.periods.filter((p) => p.start_at <= now).map((p) => p.amount).filter((a) => a > 0).pop() || 0; // el último día que ya empezó y se cobró: los libres valen 0
      const rent = r.balance.due_today - r.late_fee.total - r.charges.filter((c) => !isCredit(c)).reduce((a, c) => a + c.amount, 0);
      // Pagando cada 12 horas, dos turnos son un día.
      const last = r.periods[r.periods.length - 1];
      const perDay = last && parseLocal(last.end_at) - parseLocal(last.start_at) < DAY / 2 + 3600000 ? 2 : 1;
      const days_owed = day > 0 && rent > 0 ? Math.floor((rent / day / perDay) * 10) / 10 : 0;
      return { id: r.id, code: r.code, customer_name: r.customer_name, customer_phone: r.customer_phone, vehicle_plate: r.vehicle_plate, pending: r.balance.due_today, late_fee: r.late_fee.total, days_owed, cover: r.cover_days && r.cover_days.length ? [r.cover_days[0].start_at, r.cover_days[r.cover_days.length - 1].start_at].map((d) => d.slice(0, 10)) : null };
    })
    .sort((a, b) => b.pending - a.pending);
  const license_expired = rentals
    .filter((r) => r.customer_license_expiry && r.customer_license_expiry < today)
    .map((r) => ({ id: r.id, code: r.code, customer_name: r.customer_name, license_expiry: r.customer_license_expiry }));
  // Día libre del chofer (tarifas "opción 2"): hoy y mañana ese turno queda libre, para ponerle un cubre.
  const weekday = (n) => (parseLocal(`${today}T12:00`).getDay() + n) % 7;
  const rest_days = [0, 1].flatMap((n) =>
    rentals.filter((r) => restDayOf(r) === weekday(n)).map((r) => ({ id: r.id, customer_name: r.customer_name, vehicle_plate: r.vehicle_plate, shift: r.shift, when: n ? 'mañana' : 'hoy' })),
  );
  return { owing, license_expired, rest_days, service_due: serviceDue(db, branch) };
}

module.exports = { HOURS, isDue, chargedDays, dueToday, coverRef, firstPeriod, isCredit, syncReservation, chargeClock, PERIODS, SHIFTS, isChoferes, periodOf, carPeriod, rentalPeriod, rentalRate, normTerms, addPeriod, isRestDay, periodsBetween, periodRate, carRate, lateFee, rentalExtras, planPeriods, openPeriods, renew, renewDue, restart, kmReading, kmJump, chargeKmWeeks, chargeKmReturn, discountOffers, addDiscount, discountRef, addCharge, addPlan, syncPlans, cancelPlan, freeDays, restoreDays, repriceDays, dashboardChoferes, serviceDue };
