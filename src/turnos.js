'use strict';

const { OUT_OF_FLEET, isVehicleFree, notReceived } = require('./availability');
const choferes = require('./choferes');
const { getSettings } = require('./db');
const R = require('./reservations');
const { fail, fmtLocal, nowLocal, parseLocal, round2, toStamp, tx } = require('./util');

/**
 * Calendario de asignaciones (ajuste shift_board, choferes por turnos): quién tiene cada auto de día y de noche,
 * con lo que se hace desde ahí: pasar a un chofer de turno, ponerle un cubre y darlo de baja.
 */
const HOURS = { manana: ['07:00', '19:00'], noche: ['19:00', '07:00'] }; // [empieza, termina] (de noche termina al día siguiente)
const SHIFT_TEXT = { manana: 'día', noche: 'noche' };
const addDay = (day, n = 1) => {
  const d = parseLocal(`${day}T00:00`);
  return fmtLocal(new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)).slice(0, 10);
};
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && addDay(s, 0) === s;
const dmy = (day) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
const slot = (shift, day) => ({ start: `${day}T${HOURS[shift][0]}`, end: `${shift === 'noche' ? addDay(day) : day}T${HOURS[shift][1]}` });
/** Día de la jornada que corre: a la madrugada, la del turno noche es todavía la de ayer. */
const currentDay = (shift, now = nowLocal()) => (shift === 'noche' && now.slice(11) < HOURS.noche[1] ? addDay(now.slice(0, 10), -1) : now.slice(0, 10));

const enabled = (s) => s.shift_board === '1' && choferes.isChoferes(s) && choferes.periodOf(s) === 'dia' && String(s.pay_modes) === '1';
function assertOn(db) {
  const s = getSettings(db);
  if (!enabled(s)) fail(403, 'Esta agencia no tiene activado el calendario de asignaciones');
  return s;
}
function running(db, id) {
  const r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.contract || !r.periods.length) fail(409, 'El alquiler no está en curso');
  return r;
}

/** Los autos con su chofer de día y de noche en una fecha. */
/** Cubres sin titular: una reserva 'cubre' ya finalizada que no está atada a ningún alquiler. */
const ALONE = "FROM reservations r JOIN customers c ON c.id = r.customer_id WHERE r.source = 'cubre' AND r.status = 'finalizada' AND r.vehicle_id IS NOT NULL AND r.shift IS NOT NULL AND NOT EXISTS (SELECT 1 FROM shift_covers k WHERE k.cover_id = r.id)";
/** Último día que cubre: el turno noche termina a la mañana siguiente. */
const lastDay = (r) => (r.shift === 'noche' ? addDay(r.return_at.slice(0, 10), -1) : r.return_at.slice(0, 10));

function board(db, { date, branch = null }, now = nowLocal()) {
  assertOn(db);
  const today = now.slice(0, 10);
  const day = isDay(date) ? date : today;
  const from = slot('manana', day).start;
  const to = slot('noche', day).end;
  const vehicles = db
    .prepare(
      `SELECT v.id, v.plate, v.brand, v.model, v.status, v.km, c.name AS category_name, EXISTS (SELECT 1 FROM maintenance m WHERE m.vehicle_id = v.id AND m.status = 'abierto') AS shop FROM vehicles v JOIN categories c ON c.id = v.category_id
       WHERE ? IS NULL OR v.branch_id = ? ORDER BY c.daily_rate, c.code, v.plate`,
    )
    .all(branch, branch);
  // Un alquiler en curso sigue hasta que lo devuelven: en los días que vienen también ocupa su turno. Los terminados solo se ven en los días pasados.
  const rentals = db
    .prepare(
      `SELECT r.id, r.code, r.status, r.shift, r.vehicle_id, r.pickup_at, r.return_at, r.rest_weekday, k.in_at, c.full_name AS name
       FROM reservations r JOIN customers c ON c.id = r.customer_id LEFT JOIN contracts k ON k.reservation_id = r.id
       WHERE r.vehicle_id IS NOT NULL AND r.pickup_at < ? AND (
         (r.status = 'en_curso' AND ${notReceived('r')})
         OR (r.status IN ('pendiente', 'confirmada') AND r.return_at > ?)
         OR (r.status = 'finalizada' AND r.source <> 'cubre' AND ? AND COALESCE(k.in_at, r.return_at) > ?))
       ORDER BY CASE r.status WHEN 'en_curso' THEN 0 WHEN 'confirmada' THEN 1 WHEN 'pendiente' THEN 2 ELSE 3 END, r.pickup_at DESC`,
    )
    .all(to, from, day < today ? 1 : 0, from);
  const covers = db
    .prepare(
      `SELECT s.id, s.reservation_id, s.cover_id, s.from_date, s.to_date, c.full_name AS name FROM shift_covers s
       JOIN reservations r ON r.id = s.cover_id JOIN customers c ON c.id = r.customer_id WHERE s.from_date <= ? AND s.to_date >= ?`,
    )
    .all(day, day);
  // Cubres en un turno libre (sin titular): ocupan el turno los días que cubren.
  const alone = db.prepare(`SELECT r.id, r.code, r.shift, r.vehicle_id, r.pickup_at, r.return_at, c.full_name AS name ${ALONE} AND r.pickup_at < ? AND r.return_at > ?`).all(to, from);
  // "Finalizar turno" no cierra el alquiler: el chofer sigue con su turno, pero ese día ya entregó el auto (pedido de César, 24/12).
  const ended = db
    .prepare(`SELECT reservation_id, at FROM reservation_log WHERE action = 'cambio_turno' AND detail LIKE '%"entrega_a"%' AND at >= ? AND at < ? ORDER BY id DESC`)
    .all(toStamp(from), toStamp(choferes.addPeriod(slot('noche', day).start, 'dia')));
  const cell = (v, shift) => {
    const { start, end } = slot(shift, day);
    const r = rentals.find((x) => x.vehicle_id === v.id && (!x.shift || x.shift === shift) && x.pickup_at < end && (x.status === 'en_curso' || (x.in_at || x.return_at) > start));
    if (r) {
      const cover = covers.find((c) => c.reservation_id === r.id) || null;
      // Su día libre (tarifas "opción 2"): ese día no paga y el turno queda libre (pedido de Fede, 21/12).
      const rest = !cover && r.status === 'en_curso' && r.rest_weekday !== null && r.rest_weekday === parseLocal(`${day}T12:00`).getDay();
      // La jornada va desde que empieza el turno hasta que empieza el del día siguiente: entregar unos minutos tarde sigue siendo de hoy.
      const fin = r.shift && ended.find((x) => x.reservation_id === r.id && x.at >= toStamp(start) && x.at < toStamp(choferes.addPeriod(start, 'dia')));
      return { state: cover ? 'cubre' : r.status === 'en_curso' || r.status === 'finalizada' ? 'asignado' : 'reservado', id: r.id, code: r.code, name: r.name, status: r.status, shift: r.shift, rest_weekday: r.rest_weekday, cover, rest, ended: fin ? fin.at : null };
    }
    const a = alone.find((x) => x.vehicle_id === v.id && x.shift === shift && x.pickup_at < end && x.return_at > start);
    if (a) return { state: 'cubre', id: a.id, code: a.code, name: a.name, status: 'finalizada', shift, rest: false, cover: { alone: true, cover_id: a.id, name: a.name, from_date: a.pickup_at.slice(0, 10), to_date: lastDay(a) } };
    return { state: OUT_OF_FLEET.includes(v.status) || v.shop ? 'taller' : 'libre' };
  };
  return { date: day, today, vehicles: vehicles.map((v) => ({ ...v, manana: cell(v, 'manana'), noche: cell(v, 'noche') })) };
}

/** Pasa a un chofer de un turno al otro en el mismo auto, desde hoy o desde mañana: desde ese día se cobra con el horario y la tarifa nuevos. */
function moveShift(db, id, input, userId, now = nowLocal()) {
  const s = assertOn(db);
  const r = running(db, id);
  if (!r.shift) fail(409, 'Este alquiler es por el auto entero: no tiene turno para cambiar');
  const shift = r.shift === 'manana' ? 'noche' : 'manana';
  const today = now.slice(0, 10);
  const day = input.from;
  if (day !== today && day !== addDay(today)) fail(400, 'El turno se cambia desde hoy o desde mañana');
  const start = slot(shift, day).start;
  const taken = db
    .prepare("SELECT c.full_name AS name FROM reservations r JOIN customers c ON c.id = r.customer_id WHERE r.vehicle_id = ? AND r.id <> ? AND r.status = 'en_curso' AND (r.shift IS NULL OR r.shift = ?)")
    .get(r.vehicle_id, r.id, shift);
  if (taken || !isVehicleFree(db, { vehicle_id: r.vehicle_id, pickup_at: start, return_at: choferes.addPeriod(start, 'semana'), shift, exclude_reservation_id: r.id }))
    fail(409, `El turno ${SHIFT_TEXT[shift]} de ese auto ya lo tiene ${taken ? taken.name : 'otra reserva'}`);
  if (db.prepare('SELECT 1 FROM shift_covers WHERE reservation_id = ? AND to_date >= ?').get(r.id, day)) fail(409, 'Tiene un cubre para esos días: quitalo primero');
  const terms = choferes.normTerms({ shift, day_rate: input.day_rate, weekend_rate: input.weekend_rate, weekend_from: input.weekend_from, rest_weekday: r.rest_weekday }, s);
  tx(db, () => {
    db.prepare('UPDATE reservations SET shift = ?, day_rate = ?, weekend_rate = ?, weekend_from = ? WHERE id = ?').run(terms.shift, terms.day_rate, terms.weekend_rate, terms.weekend_from, r.id);
    // Las jornadas de ese día en adelante eran del turno de antes: se rearman con el nuevo. Entre la última y la nueva no se cobra nada.
    db.prepare('DELETE FROM rental_periods WHERE reservation_id = ? AND substr(start_at, 1, 10) >= ?').run(r.id, day);
    const last = db.prepare('SELECT id, n FROM rental_periods WHERE reservation_id = ? ORDER BY n DESC LIMIT 1').get(r.id);
    if (last) db.prepare('UPDATE rental_periods SET end_at = ? WHERE id = ?').run(start, last.id);
    else choferes.firstPeriod(db, r.id, start);
    choferes.syncReservation(db, r.id);
    R.log(db, r.id, userId, 'turno_cambiado', `Pasa al turno ${SHIFT_TEXT[shift]} desde el ${dmy(day)}`);
  });
  choferes.renew(db, r.id, choferes.chargeClock(s, now), userId);
  return R.getReservation(db, r.id);
}

const WEEKDAYS = ['domingos', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábados'];
/** Pedido de Fede (26/12): cambiar el día libre de un alquiler en curso. Vale para las jornadas que todavía no se sumaron. */
function setRestDay(db, id, input, userId) {
  const r = running(db, id);
  const terms = choferes.normTerms({ shift: r.shift, day_rate: r.day_rate, weekend_rate: r.weekend_rate, weekend_from: r.weekend_from, rest_weekday: (input || {}).rest_weekday }, getSettings(db));
  db.prepare('UPDATE reservations SET rest_weekday = ?, updated_at = ? WHERE id = ?').run(terms.rest_weekday, nowLocal(), r.id);
  R.log(db, r.id, userId, 'dia_libre_cambiado', terms.rest_weekday === null ? 'Sin día libre' : `Libre los ${WEEKDAYS[terms.rest_weekday]}`);
  return R.getReservation(db, r.id);
}

/** Las jornadas de un cubre (su reserva no tiene períodos): una por día, a la tarifa de cubre; si no suman su total, se reparte parejo. */
function coverDays(s, r) {
  if (r.source !== 'cubre' || !HOURS[r.shift]) return [];
  const list = [];
  for (let d = r.pickup_at.slice(0, 10), n = 1; d <= lastDay(r) && n <= 61; d = addDay(d), n++) list.push({ n, start_at: slot(r.shift, d).start, end_at: slot(r.shift, d).end, amount: coverRate(s, d) });
  if (Math.abs(list.reduce((a, p) => a + p.amount, 0) - r.total) > 0.005) for (const p of list) p.amount = round2(r.total / list.length);
  return list;
}

/** Lo que paga un cubre por un día: de lunes a jueves una tarifa y de viernes a domingo otra. */
function coverRate(s, day) {
  const base = Number(s.cover_rate) || 0;
  return [0, 5, 6].includes(parseLocal(`${day}T12:00`).getDay()) ? Number(s.cover_weekend_rate) || base : base;
}
function coverTotal(s, from, to) {
  let total = 0;
  let days = 0;
  for (let d = from; d <= to; d = addDay(d), days++) total += coverRate(s, d);
  return { total: round2(total), days };
}

/**
 * Un cubre maneja en lugar del titular por unos días. Paga su tarifa y el titular, la diferencia con el precio del día.
 * Lo que debe el cubre queda en una reserva propia ya finalizada (source 'cubre'): no ocupa el auto y se cobra como cualquier otra.
 * Al titular se le descuenta cada día cuando se le suma la jornada (choferes.syncCovers).
 */
function addCover(db, id, input, userId) {
  const s = assertOn(db);
  if (!(Number(s.cover_rate) > 0)) fail(403, 'Cargá en Configuración cuánto paga un cubre por día');
  const r = running(db, id);
  if (!r.shift) fail(409, 'El cubre es para un alquiler por turno');
  const { from, to } = input;
  if (!isDay(from) || !isDay(to) || to < from) fail(400, 'Elegí desde y hasta qué día cubre');
  if (from < r.pickup_at.slice(0, 10)) fail(400, 'El cubre no puede empezar antes que el alquiler');
  if (to > addDay(from, 60)) fail(400, 'Un cubre se carga por 60 días como mucho');
  const c = db.prepare('SELECT id, full_name, blocked_reason FROM customers WHERE id = ?').get(Number(input.customer_id));
  if (!c) fail(400, 'Elegí quién cubre');
  // El titular puede cubrir su propio día libre: ese día no le corre el alquiler y paga la tarifa de cubre (pedido de Rental Driver, 28/12).
  const own = c.id === r.customer_id;
  if (own && (from !== to || r.rest_weekday === null || r.rest_weekday !== parseLocal(`${from}T12:00`).getDay())) fail(400, 'El que cubre tiene que ser otro chofer, salvo en su día libre (un día por vez)');
  if (String(c.blocked_reason || '').trim()) fail(409, `Este cliente está bloqueado: ${c.blocked_reason}`);
  const clash = db.prepare('SELECT from_date, to_date FROM shift_covers WHERE reservation_id = ? AND from_date <= ? AND to_date >= ?').get(r.id, to, from);
  if (clash) fail(409, `Ya tiene un cubre del ${dmy(clash.from_date)} al ${dmy(clash.to_date)}`);
  // El mismo chofer no puede manejar dos autos en el mismo turno.
  const busy = db
    .prepare(
      `SELECT v.plate FROM reservations x JOIN vehicles v ON v.id = x.vehicle_id LEFT JOIN shift_covers k ON k.cover_id = x.id
       WHERE x.customer_id = ? AND x.id <> ? AND (x.shift IS NULL OR x.shift = ?) AND (x.status = 'en_curso' OR (k.from_date <= ? AND k.to_date >= ?) OR (x.source = 'cubre' AND x.status = 'finalizada' AND k.id IS NULL AND x.pickup_at < ? AND x.return_at > ?))`,
    )
    .get(c.id, r.id, r.shift, to, from, slot(r.shift, to).end, slot(r.shift, from).start);
  if (busy) fail(409, `${c.full_name} ya maneja ${busy.plate} en ese turno`);
  const { total, days } = coverTotal(s, from, to);
  tx(db, () => {
    const code = R.nextCode(db, 'R');
    const cover = Number(
      db
        .prepare(
          `INSERT INTO reservations (code, customer_id, category_id, vehicle_id, pickup_branch_id, return_branch_id, pickup_at, return_at, status, source, days, total, notes, shift, created_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'finalizada', 'cubre', ?, ?, ?, ?, ?, ?)`,
        )
        .run(code, c.id, r.category_id, r.vehicle_id, r.pickup_branch_id, r.return_branch_id, slot(r.shift, from).start, slot(r.shift, to).end, days, total, own ? `Maneja en su día libre (${r.code})` : `Cubre a ${r.customer_name} (${r.code})`, r.shift, userId || null, nowLocal()).lastInsertRowid,
    );
    db.prepare('INSERT INTO shift_covers (reservation_id, cover_id, from_date, to_date, created_by) VALUES (?, ?, ?, ?, ?)').run(r.id, cover, from, to, userId || null);
    const detail = `${c.full_name}, del ${dmy(from)} al ${dmy(to)}`;
    R.log(db, r.id, userId, 'cubre_asignado', `${detail} (${code})`);
    R.log(db, cover, userId, 'creada', `Cubre a ${r.customer_name} en ${r.vehicle_plate} (${r.code})`);
  });
  return R.getReservation(db, r.id);
}

/** Cubre en un turno libre (pedido de César, 24/12): maneja el auto unos días pagando la tarifa de cubre; no hay titular a quien descontarle. */
function addFreeCover(db, input, userId) {
  const s = assertOn(db);
  if (!(Number(s.cover_rate) > 0)) fail(403, 'Cargá en Configuración cuánto paga un cubre por día');
  const shift = choferes.SHIFTS[input.shift] ? input.shift : null;
  const v = db.prepare('SELECT id, plate, category_id, branch_id FROM vehicles WHERE id = ?').get(Number(input.vehicle_id));
  if (!v || !shift) fail(400, 'Elegí el auto y el turno');
  const { from, to } = input;
  if (!isDay(from) || !isDay(to) || to < from) fail(400, 'Elegí desde y hasta qué día cubre');
  if (to > addDay(from, 60)) fail(400, 'Un cubre se carga por 60 días como mucho');
  const c = db.prepare('SELECT id, full_name, blocked_reason FROM customers WHERE id = ?').get(Number(input.customer_id));
  if (!c) fail(400, 'Elegí quién cubre');
  if (String(c.blocked_reason || '').trim()) fail(409, `Este cliente está bloqueado: ${c.blocked_reason}`);
  const start = slot(shift, from).start;
  const end = slot(shift, to).end;
  const taken = db.prepare(`SELECT 1 ${ALONE} AND r.vehicle_id = ? AND r.shift = ? AND r.pickup_at < ? AND r.return_at > ?`).get(v.id, shift, end, start);
  if (taken || !isVehicleFree(db, { vehicle_id: v.id, pickup_at: start, return_at: end, shift })) fail(409, `${v.plate} no está libre en ese turno todos esos días`);
  // El mismo chofer no puede manejar dos autos en el mismo turno.
  const busy = db
    .prepare(
      `SELECT v.plate FROM reservations x JOIN vehicles v ON v.id = x.vehicle_id LEFT JOIN shift_covers k ON k.cover_id = x.id
       WHERE x.customer_id = ? AND (x.shift IS NULL OR x.shift = ?)
         AND (x.status = 'en_curso' OR (k.from_date <= ? AND k.to_date >= ?) OR (x.source = 'cubre' AND x.status = 'finalizada' AND k.id IS NULL AND x.pickup_at < ? AND x.return_at > ?))`,
    )
    .get(c.id, shift, to, from, end, start);
  if (busy) fail(409, `${c.full_name} ya maneja ${busy.plate} en ese turno`);
  const { total, days } = coverTotal(s, from, to);
  let id;
  tx(db, () => {
    const code = R.nextCode(db, 'R');
    id = Number(
      db
        .prepare(
          `INSERT INTO reservations (code, customer_id, category_id, vehicle_id, pickup_branch_id, return_branch_id, pickup_at, return_at, status, source, days, total, notes, shift, created_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'finalizada', 'cubre', ?, ?, ?, ?, ?, ?)`,
        )
        .run(code, c.id, v.category_id, v.id, v.branch_id, v.branch_id, start, end, days, total, `Cubre en ${v.plate}, turno sin chofer fijo`, shift, userId || null, nowLocal()).lastInsertRowid,
    );
    R.log(db, id, userId, 'creada', `Cubre en ${v.plate}, del ${dmy(from)} al ${dmy(to)}`);
  });
  return R.getReservation(db, id);
}

/** Termina hoy un cubre sin titular o, si se cargó por error (`remove`) o todavía no empezó, lo quita. */
function endFreeCover(db, coverId, { remove = false } = {}, userId = null, now = nowLocal()) {
  const s = assertOn(db);
  if (!db.prepare(`SELECT 1 ${ALONE} AND r.id = ?`).get(Number(coverId))) fail(404, 'Ese cubre ya no está');
  const cover = R.getReservation(db, coverId);
  const today = currentDay(cover.shift, now);
  const from = cover.pickup_at.slice(0, 10);
  const gone = remove || from > today;
  if (gone && Math.abs(cover.balance.paid) > 0.005) fail(409, `${cover.customer_name} ya pagó ${cover.balance.paid} de este cubre: anulá o devolvé ese pago primero`);
  if (!gone && lastDay(cover) <= today) fail(409, 'Ese cubre ya termina hoy');
  if (gone) db.prepare("UPDATE reservations SET status = 'cancelada', updated_at = ? WHERE id = ?").run(nowLocal(), cover.id);
  else {
    const { total, days } = coverTotal(s, from, today);
    db.prepare('UPDATE reservations SET total = ?, days = ?, return_at = ?, updated_at = ? WHERE id = ?').run(total, days, slot(cover.shift, today).end, nowLocal(), cover.id);
  }
  R.log(db, cover.id, userId, 'cubre_terminado', `${cover.customer_name}: ${gone ? 'se quitó' : `hasta el ${dmy(today)}`}`);
  return R.getReservation(db, cover.id);
}

/** Termina un cubre hoy o, si se cargó por error (`remove`) o todavía no empezó, lo borra. */
function endCover(db, id, coverId, { remove = false } = {}, userId = null, now = nowLocal()) {
  const s = assertOn(db);
  const k = db.prepare('SELECT * FROM shift_covers WHERE id = ? AND reservation_id = ?').get(Number(coverId), Number(id));
  if (!k) fail(404, 'Ese cubre ya no está');
  const cover = R.getReservation(db, k.cover_id);
  const today = currentDay(cover.shift, now);
  const gone = remove || k.from_date > today;
  if (gone && Math.abs(cover.balance.paid) > 0.005) fail(409, `${cover.customer_name} ya pagó ${cover.balance.paid} de este cubre: anulá o devolvé ese pago primero`);
  if (!gone && k.to_date <= today) fail(409, 'Ese cubre ya termina hoy');
  tx(db, () => {
    db.prepare("DELETE FROM rental_charges WHERE reservation_id = ? AND kind = 'cubre' AND reference = ? AND date > ?").run(k.reservation_id, choferes.coverRef(k.id), gone ? '' : today);
    if (gone) {
      db.prepare('DELETE FROM shift_covers WHERE id = ?').run(k.id);
      db.prepare("UPDATE reservations SET status = 'cancelada', updated_at = ? WHERE id = ?").run(nowLocal(), k.cover_id);
    } else {
      const { total, days } = coverTotal(s, k.from_date, today);
      db.prepare('UPDATE shift_covers SET to_date = ? WHERE id = ?').run(today, k.id);
      db.prepare('UPDATE reservations SET total = ?, days = ?, return_at = ?, updated_at = ? WHERE id = ?').run(total, days, slot(cover.shift, today).end, nowLocal(), k.cover_id);
    }
    for (const x of [k.reservation_id, k.cover_id]) R.log(db, x, userId, 'cubre_terminado', `${cover.customer_name}: ${gone ? 'se quitó' : `hasta el ${dmy(today)}`}`);
  });
  return R.getReservation(db, k.reservation_id);
}

/** Todos los choferes, con el auto y el turno que tienen ahora (o la reserva que todavía no se llevaron) y lo que deben. */
function drivers(db) {
  assertOn(db);
  const rentals = db
    .prepare(
      `SELECT r.id, r.customer_id, r.status, r.shift, r.vehicle_id, v.plate FROM reservations r LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE r.source <> 'cubre' AND ((r.status = 'en_curso' AND ${notReceived('r')}) OR r.status IN ('pendiente', 'confirmada')) ORDER BY r.status = 'en_curso' DESC, r.pickup_at`,
    )
    .all();
  // Pedido de César (24/12): al chofer dado de baja que quedó debiendo hay que poder cobrarle desde la lista.
  const ended = db.prepare("SELECT id FROM reservations WHERE customer_id = ? AND status = 'finalizada' AND source <> 'cubre' ORDER BY return_at DESC");
  const owed = (customerId) => {
    for (const e of ended.all(customerId)) {
      const pending = R.getReservation(db, e.id).balance.pending;
      if (pending > 0.005) return { id: e.id, pending };
    }
    return null;
  };
  // En curso: lo que debe hasta hoy (los días que faltan de la semana no son deuda todavía); si pagó de más, su saldo a favor.
  const liveOwed = (b) => (b.pending > 0 ? b.due_today : b.pending);
  return db
    .prepare("SELECT id, full_name, doc_number, phone, blocked_reason, paused_reason FROM customers WHERE anonymized_at IS NULL ORDER BY full_name COLLATE NOCASE")
    .all()
    .map((c) => {
      const r = rentals.find((x) => x.customer_id === c.id);
      const live = r && r.status === 'en_curso';
      return { ...c, rental: r ? { id: r.id, status: r.status, shift: r.shift, vehicle_id: r.vehicle_id, plate: r.plate, pending: live ? liveOwed(R.getReservation(db, r.id).balance) : null } : null, owed: r ? null : owed(c.id) };
    });
}

/**
 * Pedido de Fede (21/12): chofer "pausado" (morosidad, problemas personales). Es una marca con su motivo para filtrarlos:
 * no toca el alquiler ni la cuenta. Sin motivo (paused: false) lo reanuda.
 */
function pauseDriver(db, customerId, input) {
  assertOn(db);
  const reason = input.paused === false ? null : String(input.reason || '').trim().slice(0, 200);
  if (reason === '') fail(400, 'Escribí el motivo de la pausa');
  if (!db.prepare('UPDATE customers SET paused_reason = ? WHERE id = ? AND anonymized_at IS NULL').run(reason, Number(customerId)).changes) fail(404, 'No existe ese chofer');
  return { ok: true, paused_reason: reason };
}

/**
 * Pedido de Fede (21/12): pasar a un chofer a otro auto o turno desde Asignaciones, sin que quede en los dos.
 * Es el "Cambiar de auto" de su alquiler (mismo contrato, cuenta y pagos). Si el turno lo tiene otro chofer, ese pasa a baja.
 */
function reassign(db, input, userId, now = nowLocal()) {
  assertOn(db);
  const r = running(db, input.reservation_id);
  const shift = HOURS[input.shift] ? input.shift : null;
  const vehicleId = Number(input.vehicle_id);
  if (!shift || !vehicleId) fail(400, 'Elegí el auto y el turno');
  if (!r.shift) fail(409, `${r.customer_name} tiene el auto entero: cambiale el auto desde su alquiler`);
  if (vehicleId === r.vehicle_id && shift === r.shift) fail(400, `${r.customer_name} ya tiene ese auto en ese turno`);
  if (db.prepare('SELECT 1 FROM shift_covers WHERE reservation_id = ? AND to_date >= ?').get(r.id, currentDay(r.shift, now))) fail(409, `${r.customer_name} tiene un cubre: quitalo primero`);
  const taken = db
    .prepare(
      `SELECT r.id, c.full_name AS name FROM reservations r JOIN customers c ON c.id = r.customer_id
       WHERE r.vehicle_id = ? AND r.id <> ? AND r.status = 'en_curso' AND ${notReceived('r')} AND (r.shift IS NULL OR r.shift = ?)`,
    )
    .get(vehicleId, r.id, shift);
  const reason = String(input.replace_reason || '').trim();
  if (taken && !reason) fail(409, `Ese turno lo tiene ${taken.name}: escribí el motivo de su baja`);
  if (!isVehicleFree(db, { vehicle_id: vehicleId, pickup_at: now, return_at: choferes.addPeriod(now, 'dia'), shift, exclude_reservation_id: [r.id, ...(taken ? [taken.id] : [])] })) fail(409, 'Ese turno tiene otra reserva');
  if (taken) dropOut(db, taken.id, { reason, km: input.replace_km, fuel: input.replace_fuel }, userId, now);
  if (vehicleId !== r.vehicle_id) R.changeVehicle(db, r.id, { vehicle_id: vehicleId, shift, in_km: input.in_km, in_fuel: input.in_fuel, out_km: input.out_km, out_fuel: input.out_fuel }, userId);
  if (shift !== r.shift) moveShift(db, r.id, { from: now.slice(0, 10) }, userId, now);
  return R.getReservation(db, r.id);
}

/** Baja: el chofer deja el auto hoy. Con el auto en su poder se registra la devolución; si todavía no salió, se cancela la reserva. El turno queda libre. */
function dropOut(db, id, input, userId, now = nowLocal()) {
  assertOn(db);
  const reason = String(input.reason || '').trim().slice(0, 500);
  if (!reason) fail(400, 'Escribí el motivo de la baja');
  const r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  let out;
  if (['pendiente', 'confirmada'].includes(r.status)) out = R.changeStatus(db, r.id, 'cancelada', userId, `Baja: ${reason}`);
  else {
    running(db, id);
    R.requireHandover(db, r.id, 'devolucion');
    const today = currentDay(r.shift, now);
    for (const k of db.prepare('SELECT id FROM shift_covers WHERE reservation_id = ? AND to_date > ?').all(r.id, today)) endCover(db, r.id, k.id, {}, userId, now);
    out = R.checkin(db, r.id, { in_at: now, in_km: input.km, in_fuel: input.fuel, in_notes: `Baja: ${reason}` }, userId);
  }
  R.log(db, r.id, userId, 'baja', reason);
  return out;
}

module.exports = { coverDays, setRestDay, addCover, addFreeCover, endFreeCover, board, drivers, dropOut, enabled, endCover, moveShift, pauseDriver, reassign };
