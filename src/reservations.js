'use strict';

const { computeQuote, computeReturnCharges, youngRules } = require('./pricing');
const { byBranch, categoryAvailability, isVehicleFree, notReceived, paddedRange, pendingFree } = require('./availability');
const { emit } = require('./webhooks');
const { getSettings, proOn } = require('./db');
const { refundFor } = require('./refunds');
const { fail, normDateTime, nowLocal, round2, toStamp, tx, parseLocal, fmtLocal, toAgency } = require('./util');
const { placeSql, saveHotel, hotelMissing, normalizeHotel, withHotelExtra } = require('./hotel');
const choferes = require('./choferes');

const STATUSES = ['pendiente', 'confirmada', 'en_curso', 'finalizada', 'cancelada', 'no_show'];
// Para los mensajes de error: "Una reserva cancelada no puede pasar a confirmada".
const STATUS_TEXT = { pendiente: 'pendiente', confirmada: 'confirmada', en_curso: 'en curso', finalizada: 'finalizada', cancelada: 'cancelada', no_show: 'marcada como no show' };

function log(db, reservationId, userId, action, detail) {
  db.prepare('INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, ?, ?)').run(
    reservationId,
    userId || null,
    action,
    detail ? (typeof detail === 'string' ? detail : JSON.stringify(detail)) : null,
  );
}

function getReservation(db, id) {
  const r = db
    .prepare(
      `SELECT r.*, c.full_name AS customer_name, c.doc_number AS customer_doc, c.email AS customer_email, c.phone AS customer_phone,
              c.doc_type AS customer_doc_type, c.address AS customer_address, c.birth_date AS customer_birth_date, c.notes AS customer_notes,
              c.license_number AS customer_license, c.license_expiry AS customer_license_expiry, c.license_class AS customer_license_class,
              c.work_apps AS customer_work_apps, c.workplace AS customer_workplace, c.alt_contact AS customer_alt_contact, c.guarantor_name, c.guarantor_doc, c.guarantor_phone, c.guarantor_address,
              cat.code AS category_code, cat.name AS category_name, cat.km_per_day AS category_km_per_day, cat.extra_km_rate AS category_extra_km_rate, cat.km_per_period AS category_km_per_period,
              v.plate AS vehicle_plate, v.brand AS vehicle_brand, v.model AS vehicle_model, v.color AS vehicle_color, v.year AS vehicle_year,
              v.km AS vehicle_km, v.fuel AS vehicle_fuel, v.panapass AS vehicle_panapass, v.panapass_number AS vehicle_panapass_number,
              ${placeSql('deliver', 'pb')} AS pickup_branch_name, ${placeSql('return', 'rb')} AS return_branch_name, pb.hours AS pickup_branch_hours
       FROM reservations r
       JOIN customers c ON c.id = r.customer_id
       JOIN categories cat ON cat.id = r.category_id
       LEFT JOIN vehicles v ON v.id = r.vehicle_id
       LEFT JOIN branches pb ON pb.id = r.pickup_branch_id
       LEFT JOIN branches rb ON rb.id = r.return_branch_id
       WHERE r.id = ? OR r.code = ?`,
    )
    .get(Number(id) || 0, String(id));
  if (!r) return null;
  if (getSettings(db).customer_notes_docs !== '1') r.customer_notes = null;
  r.pricing = r.pricing ? JSON.parse(r.pricing) : null;
  r.hotel = r.hotel ? JSON.parse(r.hotel) : null;
  r.holder = r.holder ? JSON.parse(r.holder) : null;
  r.drivers = r.drivers ? JSON.parse(r.drivers) : [];
  r.hotel_missing = hotelMissing(r.hotel);
  r.extras = db
    .prepare('SELECT re.extra_id, re.quantity, e.name, e.kind, e.deductible, e.km_free FROM reservation_extras re JOIN extras e ON e.id = re.extra_id WHERE re.reservation_id = ?')
    .all(r.id);
  // Seguro con kilometraje libre: vale también para las reservas cargadas antes de marcarlo en el seguro.
  if (r.pricing && r.extras.some((x) => x.kind === 'seguro' && x.km_free)) r.pricing.km_included = null;
  r.contract = db.prepare('SELECT * FROM contracts WHERE reservation_id = ?').get(r.id) || null;
  if (r.contract) {
    r.contract.damages = r.contract.damages ? JSON.parse(r.contract.damages) : null;
    r.contract.charges = r.contract.charges ? JSON.parse(r.contract.charges) : null;
  }
  r.payments = db.prepare('SELECT * FROM payments WHERE reservation_id = ? ORDER BY created_at, id').all(r.id);
  r.voided_payments = db.prepare('SELECT v.*, u.name AS voided_by_name FROM payments_voided v LEFT JOIN users u ON u.id = v.voided_by WHERE v.reservation_id = ? ORDER BY v.id').all(r.id);
  r.files = db
    .prepare(
      `SELECT f.id, f.stage, f.name, f.mime, f.size, f.created_at, u.name AS user_name
       FROM reservation_files f LEFT JOIN users u ON u.id = f.created_by WHERE f.reservation_id = ? ORDER BY f.id`,
    )
    .all(r.id);
  Object.assign(r, choferes.rentalExtras(db, r));
  // Reservada sin entregar: los días que abarca, para verlos antes de que empiece a cobrar.
  r.planned_periods = r.status === 'confirmada' && !r.periods.length && choferes.isChoferes(getSettings(db)) ? choferes.planPeriods(db, r, r.pickup_at) : [];
  if (r.source === 'cubre' && r.status === 'finalizada' && !r.periods.length) {
    // Cubre: sus jornadas, y las fotos de los cambios de turno de ese auto mientras lo manejó (están en el alquiler del titular).
    // shortcut: busca por el auto que tiene hoy la reserva del titular; si después lo cambiaron de auto, esas fotos no salen acá.
    r.cover_days = require('./turnos').coverDays(getSettings(db), r); // acá adentro: turnos.js ya requiere este archivo
    const until = fmtLocal(new Date(parseLocal(r.return_at).getTime() + 3 * 3600000)).replace('T', ' ');
    const shared = db
      .prepare(
        `SELECT f.id, f.stage, f.name, f.mime, f.size, f.created_at, u.name AS user_name, 1 AS shared
         FROM reservation_files f JOIN reservations x ON x.id = f.reservation_id LEFT JOIN users u ON u.id = f.created_by
         WHERE x.vehicle_id = ? AND f.reservation_id <> ? AND f.stage = 'turno' AND f.created_at >= ? AND f.created_at <= ? GROUP BY f.path ORDER BY f.id`,
      )
      .all(r.vehicle_id, r.id, r.pickup_at.replace('T', ' '), until);
    r.files.push(...shared);
  }
  r.balance = balance(r);
  // Alquiler a chofer en curso o cubre: lo que debe hasta hoy, sin los días que todavía no se sumaron.
  const now = nowLocal();
  r.balance.due_today = (r.status === 'en_curso' && r.periods && r.periods.length) || r.cover_days ? choferes.dueToday(r, now, choferes.chargeClock(getSettings(db), now, r)) : r.balance.pending;
  r.discount_offers = choferes.discountOffers(db, r);
  r.log = db
    .prepare('SELECT l.*, u.name AS user_name FROM reservation_log l LEFT JOIN users u ON u.id = l.user_id WHERE reservation_id = ? ORDER BY l.id')
    .all(r.id);
  return r;
}

/**
 * Saldo pendiente: total final (o total de la reserva) menos pagos netos. Los depósitos en garantía van aparte.
 * Modo choferes: se suman las multas, los km extra y el recargo por atraso (en turismo no hay).
 */
function balance(r) {
  const extra = (r.charges || []).reduce((a, c) => a + c.amount, 0) + (r.late_fee ? r.late_fee.total : 0);
  const due = (r.contract && r.contract.final_total !== null && r.contract.final_total !== undefined ? r.contract.final_total : r.total) + extra;
  let paid = 0;
  let deposit = 0;
  let checkin = 0; // la parte de la garantía que es un check-in con tarjeta de crédito
  for (const p of r.payments) {
    if (p.checkin === 1) checkin += p.kind === 'garantia' ? p.amount : -p.amount;
    if (p.kind === 'pago') paid += p.amount;
    else if (p.kind === 'devolucion') paid -= p.amount;
    else if (p.kind === 'garantia') deposit += p.amount;
    else if (p.kind === 'devolucion_garantia') deposit -= p.amount;
  }
  return { due: round2(due), paid: round2(paid), pending: round2(due - paid), deposit_held: round2(deposit), deposit_checkin: round2(checkin) };
}

function nextCode(db, prefix) {
  const year = new Date().getFullYear();
  const like = `${prefix}-${year}-%`;
  const table = prefix === 'R' ? 'reservations' : 'contracts';
  const col = prefix === 'R' ? 'code' : 'number';
  const row = db.prepare(`SELECT ${col} AS c FROM ${table} WHERE ${col} LIKE ? ORDER BY id DESC LIMIT 1`).get(like);
  const n = row ? Number(row.c.split('-').pop()) + 1 : 1;
  return `${prefix}-${year}-${String(n).padStart(5, '0')}`;
}

function normalizeInput(input) {
  const pickup_at = normDateTime(input.pickup_at);
  const return_at = normDateTime(input.return_at);
  if (!pickup_at || !return_at) fail(400, 'Fechas de retiro y devolución obligatorias');
  if (return_at <= pickup_at) fail(400, 'La devolución debe ser posterior al retiro');
  return { ...input, pickup_at, return_at };
}

/**
 * Ajuste fleet_by_branch: el auto que se asigna tiene que estar en la sucursal del usuario que opera.
 * El retiro puede ser en otro lado (un aeropuerto no tiene autos propios); un usuario sin sucursal usa cualquiera.
 */
function assertBranch(db, userId, vehicleId) {
  if (!byBranch(db) || !vehicleId || !userId) return;
  const u = db.prepare('SELECT branch_id FROM users WHERE id = ?').get(userId);
  if (!u || !u.branch_id) return;
  const v = db.prepare('SELECT v.plate, v.branch_id, b.name FROM vehicles v LEFT JOIN branches b ON b.id = v.branch_id WHERE v.id = ?').get(vehicleId);
  if (v && v.branch_id !== u.branch_id) fail(409, `El vehículo ${v.plate} está en otra sucursal (${v.name || 'sin sucursal'}). Elegí uno de tu sucursal.`);
}

function assertAvailability(db, data, excludeId = 0) {
  const cat = categoryAvailability(db, { ...data, exclude_reservation_id: excludeId }).find((c) => c.id === Number(data.category_id));
  if (!cat) fail(400, 'Categoría inexistente o inactiva');
  if (cat.available <= 0 && !data.allow_overbooking) {
    fail(409, `Sin disponibilidad en la categoría ${cat.name} para esas fechas`);
  }
  if (data.vehicle_id && !isVehicleFree(db, { ...data, exclude_reservation_id: excludeId })) {
    fail(409, 'El vehículo seleccionado no está disponible en esas fechas');
  }
  if (data.vehicle_id) {
    const v = db.prepare('SELECT category_id FROM vehicles WHERE id = ?').get(data.vehicle_id);
    if (!v) fail(400, 'Vehículo inexistente');
    if (v.category_id !== Number(data.category_id)) fail(400, 'El vehículo no pertenece a la categoría de la reserva');
  }
}

/**
 * Con "Las reservas sin confirmar no bloquean el auto": cuando `r` queda firme (confirmada o entregada),
 * se cancelan las cotizaciones pendientes que se quedaron sin auto en esas fechas. Devuelve sus códigos.
 * Se llama después de todo lo que deja firme una reserva o le cambia el auto o las fechas.
 */
function dropOutbid(db, r, userId) {
  if (!r || !pendingFree(db) || !['confirmada', 'en_curso'].includes(r.status)) return [];
  const [from, to] = paddedRange(db, r.pickup_at, r.return_at);
  const rivals = db
    .prepare("SELECT id FROM reservations WHERE status = 'pendiente' AND id <> ? AND (category_id = ? OR vehicle_id = ?) AND pickup_at < ? AND return_at > ?")
    .all(r.id, r.category_id, r.vehicle_id || 0, to, from);
  const dropped = [];
  for (const { id } of rivals) {
    const p = getReservation(db, id);
    try {
      assertAvailability(db, p, p.id);
    } catch (e) {
      if (e.status !== 409) continue; // otro problema de esa cotización: no es por esta reserva, se deja como está
      changeStatus(db, p.id, 'cancelada', userId, `Se confirmó la reserva ${r.code} para esas fechas`);
      dropped.push(p.code);
    }
  }
  if (dropped.length) log(db, r.id, userId, 'cotizaciones_canceladas', dropped.join(', '));
  return dropped;
}

/** Categorías para las que vale un adicional (códigos en mayúscula); vacío = todas. */
const extraCodes = (x) => String(x.categories || '').toUpperCase().split(',').map((c) => c.trim()).filter(Boolean);
const extraFits = (x, cat) => !extraCodes(x).length || Boolean(cat && extraCodes(x).includes(String(cat.code).toUpperCase()));
const categoryOf = (db, data) => db.prepare('SELECT code, name FROM categories WHERE id = ?').get(data.category_id);

/** Un adicional cargado sólo para otras categorías no se puede sumar a esta reserva. */
function assertExtrasFit(db, data) {
  const cat = categoryOf(db, data);
  for (const e of data.extras || []) {
    const x = db.prepare('SELECT name, categories FROM extras WHERE id = ?').get(e.extra_id);
    if (x && cat && !extraFits(x, cat)) fail(400, `"${x.name}" no corresponde a la categoría ${cat.name}`);
  }
}

/** Conductor menor (con recargo o tarifa propia cargados): lleva sí o sí el seguro de menor franquicia de su categoría, en lugar del que tenga elegido. */
function withYoungInsurance(db, data) {
  if (!youngRules(db, getSettings(db), data)) return data.extras;
  const cat = categoryOf(db, data);
  const best = db.prepare("SELECT id, categories FROM extras WHERE kind = 'seguro' AND active = 1 ORDER BY COALESCE(deductible, 0), price DESC").all().find((x) => extraFits(x, cat));
  if (!best) return data.extras;
  const insurances = new Set(db.prepare("SELECT id FROM extras WHERE kind = 'seguro'").all().map((x) => x.id));
  return [...(data.extras || []).filter((e) => !insurances.has(Number(e.extra_id))), { extra_id: best.id, quantity: 1 }];
}

/**
 * Crea una reserva. Si `price_override` viene definido (por ejemplo, el total que ya cotizó
 * el cotizador externo) se respeta ese total en lugar del calculado.
 */
/** Choferes: turno, precio por día, precio de fin de semana y día libre del alquiler (ya pasados por choferes.normTerms). */
function saveTerms(db, id, t) {
  db.prepare('UPDATE reservations SET shift = ?, day_rate = ?, weekend_rate = ?, weekend_from = ?, rest_weekday = ? WHERE id = ?').run(t.shift, t.day_rate, t.weekend_rate, t.weekend_from, t.rest_weekday, id);
}

// Agente que vendió la cobertura: se guarda sólo si viene en el pedido (vacío = ninguno).
function saveAgent(db, rid, input) {
  if (input.insurance_agent_id === undefined) return;
  const agent = Number(input.insurance_agent_id) || null;
  if (agent && !db.prepare('SELECT 1 FROM users WHERE id = ?').get(agent)) fail(400, 'Agente inexistente');
  db.prepare('UPDATE reservations SET insurance_agent_id = ? WHERE id = ?').run(agent, rid);
}

function createReservation(db, input, userId) {
  const data = normalizeInput(input);
  if (!data.customer_id) fail(400, 'Cliente obligatorio');
  const customer = db.prepare('SELECT blocked_reason FROM customers WHERE id = ?').get(data.customer_id);
  if (!customer) fail(400, 'Cliente inexistente');
  // Cliente bloqueado: el motivo lo ve la agencia; a quien reserva por la web no se le muestra.
  const blocked = String(customer.blocked_reason || '').trim();
  if (blocked) fail(409, userId ? `Este cliente está bloqueado: ${blocked}` : 'No pudimos tomar tu reserva por acá. Escribinos y la vemos.');
  if (!data.category_id) fail(400, 'Categoría obligatoria');
  Object.assign(data, choferes.normTerms(data, getSettings(db)));
  const status = data.status && ['pendiente', 'confirmada'].includes(data.status) ? data.status : 'pendiente';
  // Entrega en hotel: se suma sola su tarifa (adicional "Entrega en hotel"), si la agencia le puso precio.
  const place = normalizeHotel(data.hotel);
  if (place) data.extras = withHotelExtra(db, data.extras, place, (categoryOf(db, data) || {}).code);
  data.extras = withYoungInsurance(db, data);
  assertExtrasFit(db, data);

  const id = tx(db, () => {
    assertAvailability(db, data);
    assertBranch(db, userId, data.vehicle_id);
    const quote = computeQuote(db, { ...data, dynamic_pct: undefined });
    let pricing = quote;
    let total = quote.total;
    if (data.price_override !== undefined && data.price_override !== null && data.price_override !== '') {
      if (!(Number(data.price_override) >= 0) || !Number.isFinite(Number(data.price_override))) fail(400, 'El precio final tiene que ser un número mayor o igual a 0');
      total = round2(data.price_override);
      pricing = { ...quote, source: data.source && data.source !== 'manual' ? data.source : 'acordado', calculated_total: quote.total, total };
    }
    const code = nextCode(db, 'R');
    const res = db
      .prepare(
        `INSERT INTO reservations (code, customer_id, category_id, vehicle_id, pickup_branch_id, return_branch_id, pickup_at, return_at,
          status, source, external_id, days, pricing, total, deposit, discount_pct, discount_amount, flight, notes, created_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        code,
        data.customer_id,
        data.category_id,
        data.vehicle_id || null,
        data.pickup_branch_id || null,
        data.return_branch_id || data.pickup_branch_id || null,
        data.pickup_at,
        data.return_at,
        status,
        data.source || 'manual',
        data.external_id ? String(data.external_id) : null,
        quote.days,
        JSON.stringify(pricing),
        total,
        quote.deposit,
        quote.discount_pct,
        quote.discount_amount,
        data.flight || null,
        data.notes || null,
        userId || null,
        nowLocal(),
      );
    const rid = Number(res.lastInsertRowid);
    const insExtra = db.prepare('INSERT INTO reservation_extras (reservation_id, extra_id, quantity) VALUES (?, ?, ?)');
    for (const e of data.extras || []) insExtra.run(rid, e.extra_id, Math.max(1, Number(e.quantity) || 1));
    if (input.express) db.prepare('UPDATE reservations SET express = 1 WHERE id = ?').run(rid); // entrega no presencial
    saveTerms(db, rid, data);
    saveAgent(db, rid, input);
    log(db, rid, userId, 'creada', { status, source: data.source || 'manual' });
    if (data.hotel) saveHotel(db, rid, data.hotel, userId, log);
    return rid;
  });
  const r = getReservation(db, id);
  r.dropped = dropOutbid(db, r, userId);
  emit(db, 'reservation.created', publicView(r));
  return r;
}

function updateReservation(db, id, input, userId) {
  const current = getReservation(db, id);
  if (!current) fail(404, 'Reserva inexistente');
  if (!['pendiente', 'confirmada'].includes(current.status)) fail(409, 'Sólo se pueden modificar reservas pendientes o confirmadas');
  const merged = {
    customer_id: current.customer_id,
    category_id: current.category_id,
    vehicle_id: current.vehicle_id,
    pickup_branch_id: current.pickup_branch_id,
    return_branch_id: current.return_branch_id,
    pickup_at: current.pickup_at,
    return_at: current.return_at,
    discount_pct: current.discount_pct,
    discount_amount: current.discount_amount,
    no_deposit: !!(current.pricing && current.pricing.no_deposit),
    flight: current.flight,
    notes: current.notes,
    extras: current.extras,
    shift: current.shift,
    day_rate: current.day_rate,
    weekend_rate: current.weekend_rate,
    weekend_from: current.weekend_from,
    rest_weekday: current.rest_weekday,
    ...input,
  };
  const data = normalizeInput(merged);
  Object.assign(data, choferes.normTerms(data, getSettings(db)));
  data.extras = withYoungInsurance(db, data);
  // Sólo si se tocan los adicionales o la categoría: una reserva vieja se puede seguir editando.
  if (input.extras || input.category_id) assertExtrasFit(db, data);
  tx(db, () => {
    assertAvailability(db, data, current.id);
    if (Number(data.vehicle_id) !== Number(current.vehicle_id)) assertBranch(db, userId, data.vehicle_id);
    const sameTrip = data.pickup_at === current.pickup_at && data.return_at === current.return_at && Number(data.category_id) === current.category_id;
    const quote = computeQuote(db, { ...data, exclude_reservation_id: current.id, dynamic_pct: sameTrip ? (current.pricing && current.pricing.dynamic_pct) || 0 : undefined });
    const agreed = input.price_override;
    const hasAgreed = agreed !== undefined && agreed !== null && agreed !== '';
    if (hasAgreed && (!(Number(agreed) >= 0) || !Number.isFinite(Number(agreed)))) fail(400, 'El precio final tiene que ser un número mayor o igual a 0');
    const keepExternalPrice = current.pricing && current.pricing.calculated_total !== undefined && input.recalculate !== true;
    const total = hasAgreed ? round2(agreed) : keepExternalPrice ? current.total : quote.total;
    const pricing = hasAgreed
      ? { ...quote, source: 'acordado', calculated_total: quote.total, total }
      : keepExternalPrice
        ? { ...quote, source: current.pricing.source, calculated_total: quote.total, total }
        : quote;
    db.prepare(
      `UPDATE reservations SET customer_id=?, category_id=?, vehicle_id=?, pickup_branch_id=?, return_branch_id=?, pickup_at=?, return_at=?,
        days=?, pricing=?, total=?, deposit=?, discount_pct=?, discount_amount=?, flight=?, notes=?, updated_at=? WHERE id=?`,
    ).run(
      data.customer_id,
      data.category_id,
      data.vehicle_id || null,
      data.pickup_branch_id || null,
      data.return_branch_id || null,
      data.pickup_at,
      data.return_at,
      quote.days,
      JSON.stringify(pricing),
      total,
      quote.deposit,
      quote.discount_pct,
      quote.discount_amount,
      data.flight || null,
      data.notes || null,
      nowLocal(),
      current.id,
    );
    // Se guardan los del cálculo (data.extras): si el conductor es joven ya traen su seguro obligatorio, igual que el precio.
    {
      db.prepare('DELETE FROM reservation_extras WHERE reservation_id = ?').run(current.id);
      const ins = db.prepare('INSERT INTO reservation_extras (reservation_id, extra_id, quantity) VALUES (?, ?, ?)');
      for (const e of data.extras || []) ins.run(current.id, e.extra_id, Math.max(1, Number(e.quantity) || 1));
    }
    // Entrega no presencial (express): con ella aparece la pre-entrega en Documentación.
    if (input.express !== undefined) db.prepare('UPDATE reservations SET express = ? WHERE id = ?').run(input.express ? 1 : 0, current.id);
    saveAgent(db, current.id, input);
    saveTerms(db, current.id, data);
    log(db, current.id, userId, 'modificada', hasAgreed ? { precio_final: total, antes: current.total } : undefined);
  });
  const r = getReservation(db, current.id);
  r.dropped = dropOutbid(db, r, userId);
  emit(db, 'reservation.updated', publicView(r));
  return r;
}

function changeStatus(db, id, status, userId, detail) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const allowed = {
    confirmada: ['pendiente'],
    cancelada: ['pendiente', 'confirmada'],
    no_show: ['pendiente', 'confirmada'],
    pendiente: ['cancelada', 'no_show'],
  };
  if (!allowed[status] || !allowed[status].includes(r.status)) fail(409, `Una reserva ${STATUS_TEXT[r.status] || r.status} no puede pasar a ${STATUS_TEXT[status] || status}`);
  // "No se presentó" recién tiene sentido cuando pasó la hora de retiro; antes, es una cancelación.
  if (status === 'no_show' && r.pickup_at > nowLocal()) fail(409, 'Todavía no llegó la hora de retiro: si el cliente avisó que no viene, cancelá la reserva');
  // Con las cotizaciones sin bloquear, el lugar se pelea al confirmar: si ya lo tiene otra reserva firme, no se puede.
  if (status === 'pendiente' || (status === 'confirmada' && pendingFree(db))) assertAvailability(db, r, r.id);
  db.prepare('UPDATE reservations SET status = ?, updated_at = ? WHERE id = ?').run(status, nowLocal(), r.id);
  log(db, r.id, userId, status, detail);
  // El link de pago del banco deja de servir: si no, el cliente todavía podría pagar una reserva cancelada.
  // shortcut: se anula sin esperar al banco; si falla (lo están pagando, banco caído) queda en el registro del servidor y el pago, si entra, se anota igual.
  if ((status === 'cancelada' || status === 'no_show') && r.pay_slug) {
    require('./neopayment') // acá y no arriba: neopayment usa este módulo
      .cancelLink(db, r)
      .catch((e) => console.error(`No se pudo anular el link de pago de ${r.code}:`, e.message));
  }
  // Al cancelar (o si no se presentó) queda registrado cuánto corresponde devolver según la política de la empresa.
  let refund = null;
  if (status === 'cancelada' || status === 'no_show') {
    refund = refundFor(r, getSettings(db), new Date(), status);
    log(db, r.id, userId, 'devolucion_calculada', { porcentaje: refund.percent, devolver: refund.amount, pagado: refund.paid, regla: refund.rule });
  }
  const updated = getReservation(db, r.id);
  if (refund) updated.refund = refund;
  if (status === 'confirmada') updated.dropped = dropOutbid(db, updated, userId);
  const event = { confirmada: 'reservation.confirmed', cancelada: 'reservation.cancelled', no_show: 'reservation.no_show', pendiente: 'reservation.reopened' };
  emit(db, event[status], publicView(updated));
  return updated;
}

/** Pasó a un auto de otra categoría: el precio se mantiene como acordado, así una modificación o extensión posterior no lo recalcula. */
const keepPrice = (r) => ({ ...(r.pricing || {}), source: (r.pricing && r.pricing.calculated_total !== undefined && r.pricing.source) || 'acordado', calculated_total: (r.pricing && r.pricing.calculated_total) ?? r.total, total: r.total });

function assignVehicle(db, id, vehicleId, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (!['pendiente', 'confirmada'].includes(r.status)) fail(409, 'Sólo se asigna vehículo a reservas pendientes o confirmadas');
  const v = vehicleId ? db.prepare('SELECT plate, category_id FROM vehicles WHERE id = ?').get(vehicleId) : null;
  if (vehicleId && !v) fail(400, 'Vehículo inexistente');
  assertBranch(db, userId, vehicleId);
  const otherCategory = v && v.category_id !== r.category_id;
  if (otherCategory) {
    if (!isVehicleFree(db, { ...r, vehicle_id: Number(vehicleId), exclude_reservation_id: r.id })) fail(409, 'El vehículo seleccionado no está disponible en esas fechas');
    db.prepare('UPDATE reservations SET category_id = ?, pricing = ? WHERE id = ?').run(v.category_id, JSON.stringify(keepPrice(r)), r.id);
  } else if (vehicleId) {
    assertAvailability(db, { ...r, vehicle_id: Number(vehicleId) }, r.id);
  }
  db.prepare('UPDATE reservations SET vehicle_id = ?, updated_at = ? WHERE id = ?').run(vehicleId || null, nowLocal(), r.id);
  log(db, r.id, userId, 'vehiculo_asignado', v ? `${v.plate}${otherCategory ? ' (otra categoría, se mantiene el precio)' : ''}` : 'sin asignar');
  const out = getReservation(db, r.id);
  out.dropped = dropOutbid(db, out, userId);
  return out;
}

const MOVABLE = ['pendiente', 'confirmada'];
const swapPlate = (db, id) => db.prepare('SELECT plate FROM vehicles WHERE id = ?').get(id).plate;

/** Por qué no se pueden intercambiar los autos de dos reservas (null si se puede). */
function swapProblem(db, a, b) {
  if (a.id === b.id) return 'Elegí otra reserva para intercambiar';
  if (![a, b].every((r) => MOVABLE.includes(r.status))) return 'Sólo se intercambian reservas pendientes o confirmadas: el auto ya entregado no se puede cambiar';
  if (!a.vehicle_id || !b.vehicle_id) return 'Las dos reservas tienen que tener un auto asignado';
  if (a.vehicle_id === b.vehicle_id) return 'Las dos reservas ya usan el mismo auto';
  if (a.category_id !== b.category_id) return 'Sólo se pueden intercambiar autos de la misma categoría';
  const ids = [a.id, b.id];
  if (!isVehicleFree(db, { vehicle_id: b.vehicle_id, pickup_at: a.pickup_at, return_at: a.return_at, exclude_reservation_id: ids })) return `${swapPlate(db, b.vehicle_id)} no está libre en las fechas de ${a.code}`;
  if (!isVehicleFree(db, { vehicle_id: a.vehicle_id, pickup_at: b.pickup_at, return_at: b.return_at, exclude_reservation_id: ids })) return `${swapPlate(db, a.vehicle_id)} no está libre en las fechas de ${b.code}`;
  return null;
}

/** Intercambia los autos de dos reservas; las fechas y los precios no cambian. */
function swapVehicles(db, idA, idB, userId) {
  const a = getReservation(db, idA);
  const b = getReservation(db, idB);
  if (!a || !b) fail(404, 'Reserva inexistente');
  const problem = swapProblem(db, a, b);
  if (problem) fail(409, problem);
  tx(db, () => {
    const set = db.prepare('UPDATE reservations SET vehicle_id = ?, updated_at = ? WHERE id = ?');
    set.run(b.vehicle_id, nowLocal(), a.id);
    set.run(a.vehicle_id, nowLocal(), b.id);
    log(db, a.id, userId, 'vehiculo_intercambiado', `${b.vehicle_plate}, antes en ${b.code}`);
    log(db, b.id, userId, 'vehiculo_intercambiado', `${a.vehicle_plate}, antes en ${a.code}`);
  });
  dropOutbid(db, getReservation(db, b.id), userId);
  const out = getReservation(db, a.id);
  out.dropped = dropOutbid(db, out, userId);
  return out;
}

/** A qué autos se puede mover una reserva: los libres en sus fechas y los ocupados por una sola reserva con la que se puede intercambiar. */
function moveOptions(db, id) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const cars = db
    .prepare(
      `SELECT v.id, v.plate, v.brand, v.model, v.km, v.fuel, b.name AS branch_name FROM vehicles v LEFT JOIN branches b ON b.id = v.branch_id
       WHERE v.category_id = ? AND v.status NOT IN ('mantenimiento', 'fuera_servicio') AND v.id <> ? ORDER BY v.plate`,
    )
    .all(r.category_id, r.vehicle_id || 0);
  const [from, to] = paddedRange(db, r.pickup_at, r.return_at);
  const hits = db.prepare(
    `SELECT id FROM reservations WHERE vehicle_id = ? AND status IN ('pendiente', 'confirmada', 'en_curso') AND pickup_at < ? AND return_at > ? AND id <> ? AND ${notReceived()}`,
  );
  const free = [];
  const swaps = [];
  for (const car of cars) {
    const hit = hits.all(car.id, to, from, r.id);
    if (!hit.length) free.push(car);
    else if (hit.length === 1) {
      const other = getReservation(db, hit[0].id);
      if (!swapProblem(db, r, other)) swaps.push({ ...car, reservation_id: other.id, code: other.code, customer_name: other.customer_name });
    }
  }
  // También los autos libres de otras categorías (el precio de la reserva no cambia).
  const others = db
        .prepare(
          `SELECT v.id, v.plate, v.brand, v.model, v.km, v.fuel, b.name AS branch_name, c.name AS category_name FROM vehicles v JOIN categories c ON c.id = v.category_id
           LEFT JOIN branches b ON b.id = v.branch_id WHERE v.category_id <> ? AND v.status NOT IN ('mantenimiento', 'fuera_servicio') ORDER BY c.daily_rate, v.plate`,
        )
        .all(r.category_id)
        .filter((car) => !hits.all(car.id, to, from, r.id).length);
  return { free, swaps, others };
}

// Saldo de Panapass: vacío = no se cargó.
const balanceOf = (v) => {
  if (v === undefined || v === null || v === '') return null;
  if (!Number.isFinite(Number(v))) fail(400, 'El saldo de Panapass tiene que ser un número');
  return round2(v);
};

const text = (v, max = 120) => String(v ?? '').trim().slice(0, max);
const MAX_DRIVERS = 5;
const driverOf = (d) => ({ full_name: text(d.full_name), doc_type: text(d.doc_type, 20), doc_number: text(d.doc_number, 40), license_number: text(d.license_number, 40), license_expiry: normDateTime(d.license_expiry) ? normDateTime(d.license_expiry).slice(0, 10) : '', birth_date: normDateTime(d.birth_date) ? normDateTime(d.birth_date).slice(0, 10) : '' });

/** Titular del contrato (si no es quien maneja) y hasta 5 conductores adicionales. */
function setParties(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (['finalizada', 'cancelada', 'no_show'].includes(r.status)) fail(409, 'La reserva ya terminó: no se cambian el titular ni los conductores');
  const h = input.holder || {};
  const holder = text(h.full_name)
    ? { full_name: text(h.full_name), doc_type: text(h.doc_type, 20), doc_number: text(h.doc_number, 40), phone: text(h.phone, 40), address: text(h.address, 200) }
    : null;
  const drivers = (Array.isArray(input.drivers) ? input.drivers : [])
    .filter((d) => d && text(d.full_name))
    .map(driverOf);
  if (drivers.length > MAX_DRIVERS) fail(400, `Se pueden cargar hasta ${MAX_DRIVERS} conductores adicionales`);
  const expired = drivers.find((d) => d.license_expiry && d.license_expiry < r.return_at.slice(0, 10));
  if (expired) fail(400, `La licencia de ${expired.full_name} vence antes de la devolución`);
  // El cliente no maneja: conducen sólo los conductores cargados, así que tiene que haber al menos uno.
  const noDrive = input.customer_no_drive ? 1 : 0;
  if (noDrive && !drivers.length) fail(400, 'Si el cliente no maneja, cargá al menos un conductor');
  db.prepare('UPDATE reservations SET holder = ?, drivers = ?, customer_no_drive = ?, updated_at = ? WHERE id = ?').run(holder && JSON.stringify(holder), drivers.length ? JSON.stringify(drivers) : null, noDrive, nowLocal(), r.id);
  log(db, r.id, userId, 'titular_conductores', `${holder ? `Titular: ${holder.full_name}. ` : ''}${drivers.length} conductor(es) adicional(es)`);
  // Ajuste driver_charges: el conductor que se quita se lleva su cargo (el que se sumó al agregarlo, operations.js).
  if (getSettings(db).driver_charges === '1') {
    for (const d of r.drivers.filter((x) => !drivers.some((y) => y.full_name === x.full_name))) {
      const gone = db.prepare('DELETE FROM rental_charges WHERE reservation_id = ? AND description = ?').run(r.id, `Conductor adicional: ${d.full_name}`);
      if (gone.changes) log(db, r.id, userId, 'cargo_borrado', `Conductor adicional: ${d.full_name}`);
    }
  }
  return getReservation(db, r.id);
}

/** Suma un conductor adicional a la reserva, sin tocar los que ya están. Si se cobra, el cargo lo registra quien llama. */
function addDriver(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (['finalizada', 'cancelada', 'no_show'].includes(r.status)) fail(409, 'La reserva ya terminó: no se le agregan conductores');
  const d = driverOf(input || {});
  if (!d.full_name) fail(400, 'Escribí el nombre y apellido del conductor');
  if (r.drivers.length >= MAX_DRIVERS) fail(400, `Se pueden cargar hasta ${MAX_DRIVERS} conductores adicionales`);
  if (d.license_expiry && d.license_expiry < r.return_at.slice(0, 10)) fail(400, `La licencia de ${d.full_name} vence antes de la devolución`);
  db.prepare('UPDATE reservations SET drivers = ?, updated_at = ? WHERE id = ?').run(JSON.stringify([...r.drivers, d]), nowLocal(), r.id);
  log(db, r.id, userId, 'conductor_adicional', d.full_name);
  return d;
}

/**
 * Extiende un alquiler en curso hasta una nueva fecha de devolución. El auto tiene que estar libre esos días.
 * Con precio del sistema se recalcula todo el alquiler con las tarifas; con precio acordado, los días nuevos valen lo mismo que los del contrato.
 * `extra_amount` (opcional): lo que se cobra por la extensión, si se acordó otro importe.
 */
function extendReservation(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || r.periods.length) fail(409, 'Solo se extiende un alquiler en curso');
  const return_at = normDateTime(input.return_at);
  // Una fecha anterior corrige una extensión hecha de más (o acorta el alquiler): nunca antes del retiro.
  if (!return_at || return_at === r.return_at) fail(400, 'Poné una fecha de devolución distinta de la actual');
  if (return_at <= r.pickup_at) fail(400, 'La devolución tiene que ser posterior al retiro');
  const shorter = return_at < r.return_at;
  if (!shorter && !isVehicleFree(db, { vehicle_id: r.vehicle_id, pickup_at: r.return_at, return_at, exclude_reservation_id: r.id })) {
    fail(409, 'El auto ya está reservado en esos días: cambiá de auto la otra reserva antes de extender');
  }
  const quote = computeQuote(db, { ...r, no_deposit: r.pricing && r.pricing.no_deposit, return_at, exclude_reservation_id: r.id, dynamic_pct: (r.pricing && r.pricing.dynamic_pct) || 0 }, { rate: r.pricing && r.pricing.corrected_rate });
  const { days } = quote;
  const agreed = r.pricing && r.pricing.calculated_total !== undefined;
  const given = input.extra_amount !== undefined && input.extra_amount !== null && input.extra_amount !== '';
  if (given && !(Number(input.extra_amount) >= 0)) fail(400, 'El importe de la extensión tiene que ser un número mayor o igual a 0');
  const prev = (r.pricing && r.pricing.extensions) || [];
  // Volver justo a la fecha que había antes de una extensión la deshace tal cual se cobró.
  const undo = shorter ? prev.findIndex((e) => e.from === return_at) : -1;
  const extra =
    undo >= 0
      ? -round2(prev.slice(undo).reduce((sum, e) => sum + e.amount, 0))
      : given && !shorter
        ? round2(input.extra_amount)
        : agreed
          ? round2((days - r.days) * (r.days ? r.total / r.days : 0))
          : round2(quote.total - r.total);
  const total = round2(r.total + extra);
  const extensions = undo >= 0 ? prev.slice(0, undo) : [...prev, { from: r.return_at, to: return_at, days: days - r.days, amount: extra }];
  const pricing = agreed || given ? { ...quote, source: (agreed && r.pricing.source) || 'acordado', calculated_total: quote.total, total, extensions } : { ...quote, extensions };
  db.prepare('UPDATE reservations SET return_at = ?, days = ?, total = ?, pricing = ?, updated_at = ? WHERE id = ?').run(return_at, days, total, JSON.stringify(pricing), nowLocal(), r.id);
  log(db, r.id, userId, 'extendida', { hasta: return_at, dias: days - r.days, importe: extra });
  const updated = getReservation(db, r.id);
  updated.dropped = dropOutbid(db, updated, userId);
  emit(db, 'reservation.updated', publicView(updated));
  return updated;
}

const contractFixes = (db) => getSettings(db).contract_fixes === '1';

/** Corrige un precio mal cargado con el contrato abierto (ajuste contract_fixes): la tarifa por día (recalcula con seguro y adicionales) o directamente el precio final. */
function correctRate(db, id, input, userId) {
  if (!contractFixes(db)) fail(403, 'Esta agencia no tiene activado corregir la tarifa');
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.contract || r.periods.length) fail(409, 'La tarifa se corrige con el contrato abierto');
  const given = (v) => v !== undefined && v !== null && v !== '';
  if (given(input.rate) === given(input.total)) fail(400, 'Completá una de las dos: la tarifa por día o el precio final');
  const value = round2(Number(given(input.rate) ? input.rate : input.total));
  if (!(value > 0)) fail(400, 'El importe tiene que ser un número mayor a 0');
  const old = r.pricing || {};
  const pricing = given(input.rate)
    ? computeQuote(db, { ...r, no_deposit: old.no_deposit, exclude_reservation_id: r.id }, { rate: value })
    : { ...old, source: 'acordado', calculated_total: old.calculated_total === undefined ? r.total : old.calculated_total, total: value };
  delete pricing.extensions; // los importes de las extensiones eran los de la tarifa anterior
  db.prepare('UPDATE reservations SET total = ?, pricing = ?, updated_at = ? WHERE id = ?').run(pricing.total, JSON.stringify(pricing), nowLocal(), r.id);
  log(db, r.id, userId, 'tarifa_corregida', `Total: ${r.total} → ${pricing.total}${given(input.rate) ? ` (tarifa por día ${value})` : ''}`);
  const updated = getReservation(db, r.id);
  emit(db, 'reservation.updated', publicView(updated));
  return updated;
}

/** Corrige o quita (importe 0) un cargo de la devolución, hasta que el contrato se cierra (ajuste contract_fixes). `concept` es el que se veía: si ya cambió, no se toca otro renglón. */
function editReturnCharge(db, id, index, input, userId) {
  if (!contractFixes(db)) fail(403, 'Esta agencia no tiene activado corregir los cargos');
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const k = r.contract;
  const line = k && k.charges && k.charges.lines[Number(index)];
  if (!line || line.concept !== input.concept) fail(404, 'Ese cargo ya cambió: recargá la página');
  if (k.closed_at) fail(409, 'El contrato ya está cerrado: los cargos no se cambian');
  const amount = input.amount === undefined || input.amount === null || input.amount === '' ? NaN : round2(Number(input.amount));
  if (!(amount >= 0)) fail(400, 'Importe inválido');
  const diff = round2(amount - line.amount);
  const lines = k.charges.lines.map((l) => (l === line ? { ...l, amount } : l)).filter((l) => l !== line && l.amount !== 0);
  const charges = { ...k.charges, lines, total: round2(k.charges.total + diff) };
  db.prepare('UPDATE contracts SET charges = ?, final_total = ? WHERE id = ?').run(JSON.stringify(charges), round2(k.final_total + diff), k.id);
  log(db, r.id, userId, amount ? 'cargo_editado' : 'cargo_borrado', `${line.concept}: ${line.amount}${amount ? ` → ${amount}` : ''}`);
  return getReservation(db, r.id);
}

/** Cambia el lugar de retiro y de devolución de un alquiler en curso (el contrato ya está hecho). No toca el precio. */
function changePlaces(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso') fail(409, 'Solo se cambian los lugares de un alquiler en curso');
  const branch = (v) => db.prepare('SELECT id, name FROM branches WHERE id = ? AND active = 1').get(Number(v));
  const pickup = branch(input.pickup_branch_id);
  const back = branch(input.return_branch_id);
  if (!pickup || !back) fail(400, 'Elegí el lugar de retiro y el de devolución');
  if (pickup.id === r.pickup_branch_id && back.id === r.return_branch_id) fail(400, 'Elegí un lugar distinto del actual');
  db.prepare('UPDATE reservations SET pickup_branch_id = ?, return_branch_id = ?, updated_at = ? WHERE id = ?').run(pickup.id, back.id, nowLocal(), r.id);
  log(db, r.id, userId, 'lugares_cambiados', `Retiro: ${r.pickup_branch_name || '—'} → ${pickup.name} · Devolución: ${r.return_branch_name || '—'} → ${back.name}`);
  const updated = getReservation(db, r.id);
  emit(db, 'reservation.updated', publicView(updated));
  return updated;
}

/** ¿Se puede entregar? Lo comprueba la entrega y también la pre-entrega, para no enterarse recién cuando firma el cliente. */
// Sin estos datos del cliente no se entrega el vehículo (ni se guarda la pre-entrega).
const CUSTOMER_REQUIRED = [
  ['doc_number', 'documento'],
  ['phone', 'teléfono'],
  ['address', 'domicilio'],
  ['birth_date', 'fecha de nacimiento'],
  ['license_expiry', 'vencimiento de la licencia'],
];

/** Choferes con turnos: el auto sigue en la calle con el chofer del otro turno (no se libera al devolver uno). */
const otherShiftOut = (db, vehicleId, reservationId) =>
  db.prepare("SELECT id FROM reservations WHERE vehicle_id = ? AND id <> ? AND status = 'en_curso' AND shift IS NOT NULL").get(vehicleId, reservationId);

/** Ajuste quick_delivery (solo choferes): se larga sin controlar datos del cliente ni licencia, y las fotos son opcionales al entregar y al recibir. */
const quickDelivery = (settings) => choferes.isChoferes(settings) && settings.quick_delivery === '1';

function checkoutCheck(db, r, input, userId) {
  if (!['pendiente', 'confirmada'].includes(r.status)) fail(409, 'La reserva no está en condiciones de ser entregada');
  const vehicleId = Number(input.vehicle_id || r.vehicle_id);
  if (!vehicleId) fail(400, 'Asigná un vehículo antes de entregar');
  const vehicle = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!vehicle) fail(400, 'Vehículo inexistente');
  if (r.status === 'pendiente' && pendingFree(db)) assertAvailability(db, { ...r, vehicle_id: vehicleId }, r.id); // sin confirmar no tenia el lugar guardado
  // Con turnos, el chofer de la noche sale con el auto que tiene el de la mañana (isVehicleFree ya controló que sean turnos distintos).
  if (vehicle.status === 'alquilado' && !(r.shift && otherShiftOut(db, vehicleId, r.id))) fail(409, `El vehículo ${vehicle.plate} figura como alquilado`);
  assertBranch(db, userId, vehicleId);
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(r.customer_id);
  // Si el cliente no maneja, su licencia no se pide: se pide la de un conductor.
  const noDrive = Boolean(r.customer_no_drive);
  const quick = quickDelivery(getSettings(db));
  const missing = quick ? [] : CUSTOMER_REQUIRED.filter(([f]) => !(noDrive && f === 'license_expiry') && !String(customer[f] || '').trim()).map(([, label]) => label);
  if (missing.length) fail(400, `Completá los datos del cliente antes de entregar. Falta: ${missing.join(', ')}`);
  if (!quick && !noDrive && customer.license_expiry && customer.license_expiry < r.return_at.slice(0, 10)) {
    fail(400, 'La licencia del cliente vence antes de la devolución');
  }
  if (!quick && noDrive && !(r.drivers || []).some((d) => d.license_expiry && d.license_expiry >= r.return_at.slice(0, 10))) {
    fail(400, 'El cliente no maneja: cargá un conductor con su licencia vigente en "Titular y conductores"');
  }

  const outKm = input.out_km !== undefined && input.out_km !== '' ? Number(input.out_km) : vehicle.km;
  const outFuel = input.out_fuel !== undefined && input.out_fuel !== '' ? Number(input.out_fuel) : vehicle.fuel;
  if (!(outKm >= vehicle.km) || !Number.isFinite(outKm)) fail(400, `El km de salida tiene que ser un número, no menor al registrado (${vehicle.km})`);
  if (r.shift) choferes.kmJump(vehicle.km, outKm);
  if (!(outFuel >= 0 && outFuel <= 8)) fail(400, 'Combustible: valor entre 0 y 8 (octavos)');
  return { vehicleId, outKm, outFuel };
}

/** Entrega del vehículo al cliente (check-out): abre el contrato. */
function checkout(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const { vehicleId, outKm, outFuel } = checkoutCheck(db, r, input, userId);
  if (r.express && getSettings(db).express_requires_payment === '1' && r.balance.pending > 0.005) fail(409, `Reserva express: se entrega con todo pago. Falta cobrar ${r.balance.pending}`);
  const outPanapass = balanceOf(input.out_panapass) ?? db.prepare('SELECT panapass FROM vehicles WHERE id = ?').get(vehicleId).panapass;

  tx(db, () => {
    if (vehicleId !== r.vehicle_id) assertAvailability(db, { ...r, vehicle_id: vehicleId }, r.id);
    const number = nextCode(db, 'C');
    db.prepare(
      `INSERT INTO contracts (reservation_id, number, out_at, out_km, out_fuel, out_panapass, out_notes, out_user, damages)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(r.id, number, normDateTime(input.out_at) || nowLocal(), outKm, outFuel, outPanapass, input.out_notes || null, userId || null, JSON.stringify({ out: input.damages || [] }));
    db.prepare("UPDATE reservations SET status = 'en_curso', vehicle_id = ?, updated_at = ? WHERE id = ?").run(vehicleId, nowLocal(), r.id);
    if (choferes.isChoferes(getSettings(db))) choferes.openPeriods(db, r, normDateTime(input.out_at) || nowLocal());
    // Con turnos, lo que anduvo el auto desde la última lectura es del chofer que ya lo tenía.
    const other = r.shift && outKm > db.prepare('SELECT km FROM vehicles WHERE id = ?').get(vehicleId).km && otherShiftOut(db, vehicleId, r.id);
    if (other) choferes.kmReading(db, getReservation(db, other.id), outKm, userId, normDateTime(input.out_at) || nowLocal());
    db.prepare("UPDATE vehicles SET status = 'alquilado', km = ?, fuel = ?, panapass = ? WHERE id = ?").run(outKm, outFuel, outPanapass, vehicleId);
    log(db, r.id, userId, 'entregado', { contrato: number, km: outKm, combustible: outFuel });
  });
  const updated = getReservation(db, r.id);
  updated.dropped = dropOutbid(db, updated, userId);
  emit(db, 'reservation.checked_out', publicView(updated));
  return updated;
}

/**
 * No se entrega ni se recibe un auto sin al menos una foto de esa etapa (subida recién o antes por el auxiliar).
 * Se pide en las rutas del panel, no en `checkout`, que también corre solo cuando el cliente firma una pre-entrega.
 * El km y el combustible los exige el formulario.
 */
function requireHandover(db, id, stage) {
  if (quickDelivery(getSettings(db))) return;
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM reservation_files WHERE reservation_id = ? AND stage = ? AND mime LIKE 'image/%'").get(Number(id), stage);
  if (!n) fail(400, `Faltan las fotos del auto: subí al menos una de la ${stage === 'entrega' ? 'entrega' : 'devolución'}`);
}

/**
 * Ajuste quick_return: el auto ya volvió y queda disponible, pero la inspección (km, combustible, fotos) se hace después.
 * El contrato sigue abierto; no se cobra ni se factura nada todavía.
 */
function receive(db, id, userId) {
  const r = getReservation(db, id);
  if (!r || getSettings(db).quick_return !== '1') fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.contract) fail(409, 'La reserva no tiene un contrato abierto');
  if (r.contract.received_at) fail(409, 'El auto ya figura recibido: falta completar la inspección');
  tx(db, () => {
    db.prepare('UPDATE contracts SET received_at = ? WHERE id = ?').run(nowLocal(), r.contract.id);
    if (!otherShiftOut(db, r.vehicle_id, r.id)) db.prepare("UPDATE vehicles SET status = 'disponible' WHERE id = ? AND status = 'alquilado'").run(r.vehicle_id);
  });
  log(db, r.id, userId, 'recibido_sin_inspeccion');
  return getReservation(db, r.id);
}

/** Los datos de una devolución, revisados: reserva con contrato abierto, km no menor al de salida y combustible entre 0 y 8. */
function checkinInput(db, id, input) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.contract) fail(409, 'La reserva no tiene un contrato abierto');
  const inKm = Number(input.in_km);
  if (!(inKm >= r.contract.out_km)) fail(400, `El km de devolución debe ser mayor o igual al de salida (${r.contract.out_km})`);
  const inFuel = Number(input.in_fuel);
  if (!(inFuel >= 0 && inFuel <= 8)) fail(400, 'Combustible: valor entre 0 y 8 (octavos)');
  // Ajuste return_now: vale el momento en que entra el auto (o en que se recibió sin inspección), no la fecha que se escriba.
  const inAt = getSettings(db).return_now === '1' ? r.contract.received_at || nowLocal() : normDateTime(input.in_at) || nowLocal();
  return { r, inKm, inFuel, inAt };
}

/** Antes de cerrar la devolución: km recorridos, km de más, combustible faltante y los cargos que saldrían. No guarda nada. */
function checkinPreview(db, id, input) {
  const { r, inKm, inFuel, inAt } = checkinInput(db, id, input);
  return computeReturnCharges(db, r, r.contract, { ...input, in_km: inKm, in_fuel: inFuel, in_at: inAt }, { byPeriods: r.periods.length > 0 });
}

/** Devolución del vehículo (check-in): cierra el contrato y calcula cargos adicionales. */
function checkin(db, id, input, userId) {
  const checked = checkinInput(db, id, input);
  const { inKm, inFuel, inAt } = checked;
  let { r } = checked;
  // Choferes: el período en que lo devuelve se cobra entero, y los km se controlan contra los de todos los períodos.
  const byPeriods = r.periods.length > 0;
  // Todo o nada: si la devolución falla (Panapass mal escrito, auto que ya salió), los períodos renovados y los km cobrados también se deshacen.
  const charges = tx(db, () => {
    if (byPeriods) {
      // Con la misma tolerancia de horas que el alquiler por días: devolverlo un rato tarde no abre otra semana.
      const grace = Number(getSettings(db).grace_hours) || 0;
      choferes.renew(db, r.id, fmtLocal(new Date(parseLocal(inAt).getTime() - grace * 3600000)), userId);
      choferes.kmReading(db, r, inKm, userId, inAt);
      if (r.shift) choferes.chargeKmReturn(db, r, inAt);
      r = getReservation(db, r.id);
    }
    const charges = computeReturnCharges(db, r, r.contract, { ...input, in_km: inKm, in_fuel: inFuel, in_at: inAt }, { byPeriods });
    if (r.shift_km) charges.km_driven = r.shift_km.total; // con turnos, los del chofer y no los del auto
    const finalTotal = round2(r.total + charges.total);
    const inPanapass = balanceOf(input.in_panapass);
    const returnBranch = input.return_branch_id || r.return_branch_id || r.pickup_branch_id;

    tx(db, () => {
      const damages = { ...(r.contract.damages || {}), in: input.damages || [] };
      db.prepare(
        `UPDATE contracts SET in_at=?, in_km=?, in_fuel=?, in_panapass=?, in_notes=?, in_user=?, damages=?, charges=?, final_total=? WHERE id=?`,
      ).run(inAt, inKm, inFuel, inPanapass, input.in_notes || null, userId || null, JSON.stringify(damages), JSON.stringify(charges), finalTotal, r.contract.id);
      db.prepare("UPDATE reservations SET status = 'finalizada', return_branch_id = ?, updated_at = ? WHERE id = ?").run(returnBranch, nowLocal(), r.id);
      // Recibido sin inspección y ya entregado a otro cliente (siga afuera o haya vuelto, con más km): la inspección tardía no pisa el km ni el estado del auto.
      const now = db.prepare('SELECT status, km FROM vehicles WHERE id = ?').get(r.vehicle_id);
      const outAgain = Boolean(r.contract.received_at) && (now.status === 'alquilado' || now.km > inKm);
      if (outAgain && input.send_to_maintenance) fail(409, 'El auto ya salió con otro contrato: no se puede mandar al taller desde acá');
      if (!outAgain) {
        // Con turnos, si el otro chofer sigue con el auto, queda alquilado.
        const nextStatus = statusOnReturn(db, r.vehicle_id, r.id, input.send_to_maintenance, inAt);
        // Devuelto en un punto de entrega (aeropuerto): el auto no queda ahí, sigue en su sucursal.
        const stays = (db.prepare('SELECT pickup_only FROM branches WHERE id = ?').get(returnBranch) || {}).pickup_only ? null : returnBranch;
        db.prepare('UPDATE vehicles SET status = ?, km = ?, fuel = ?, branch_id = COALESCE(?, branch_id), panapass = COALESCE(?, panapass) WHERE id = ?').run(nextStatus, inKm, inFuel, stays, inPanapass, r.vehicle_id);
      }
      if (input.send_to_maintenance) {
        db.prepare("INSERT INTO maintenance (vehicle_id, kind, description, start_date, km, status) VALUES (?, 'reparacion', ?, ?, ?, 'abierto')").run(
          r.vehicle_id,
          input.in_notes || `Ingreso a taller tras devolución ${r.code}`,
          inAt.slice(0, 10),
          inKm,
        );
      }
      log(db, r.id, userId, 'devuelto', { km: inKm, combustible: inFuel, cargos: charges.total });
    });
    return charges;
  });
  let updated = getReservation(db, r.id);
  // Agencias con contratos pendientes (funciones en prueba o controles estrictos): con saldo sin cobrar, o si el operador lo deja pendiente (daños, faltantes), el contrato no se cierra todavía.
  const note = String(input.pending_note || '').trim().slice(0, 300);
  // Días o km de más: queda en suspenso aunque no generen cargo (por ejemplo, sin tarifa de km excedente), hasta que la agencia lo resuelva.
  const over = [charges.late_days > 0 && 'Días de más', charges.km_excess > 0 && 'Km de más'].filter(Boolean).join(' y ');
  const why = note || (updated.balance.pending > 0.005 ? 'Saldo sin cobrar' : over);
  const pending = (proOn(db) || getSettings(db).strict_contract === '1') && Boolean(why);
  db.prepare('UPDATE contracts SET closed_at = ?, pending_note = ? WHERE id = ?').run(pending ? null : inAt, pending ? why : null, r.contract.id);
  if (pending) log(db, r.id, userId, 'contrato_pendiente', why);
  updated = getReservation(db, r.id);
  emit(db, 'reservation.checked_in', publicView(updated));
  return updated;
}

/**
 * Cómo queda un auto cuando un chofer lo devuelve o lo cambia: al taller si lo mandan, alquilado si lo sigue usando el del otro turno, o libre.
 * Si ya estaba en el taller (lo mandó el chofer del otro turno) se queda ahí: antes volvía a figurar libre (Rental Driver, 26/12).
 */
function statusOnReturn(db, vehicleId, id, toShop, at = nowLocal()) {
  if (toShop) return 'mantenimiento';
  const now = (db.prepare('SELECT status FROM vehicles WHERE id = ?').get(vehicleId) || {}).status;
  if (now === 'mantenimiento' || now === 'fuera_servicio') return now;
  if (otherShiftOut(db, vehicleId, id)) return 'alquilado';
  // Lo mandaron al taller estando alquilado: al devolverlo sigue en el taller (una devolución cargada con fecha anterior al taller no cuenta).
  return db.prepare("SELECT 1 FROM maintenance WHERE vehicle_id = ? AND status = 'abierto' AND start_date <= ? LIMIT 1").get(vehicleId, at.slice(0, 10)) ? 'mantenimiento' : 'disponible';
}

/**
 * Cambio de turno (choferes): el auto pasa al chofer del otro turno sin cerrar ningún alquiler.
 * La lectura de km cierra los km del que entrega; las fotos quedan en los dos alquileres como el estado del auto al pasar de mano.
 */
function shiftChange(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.shift) fail(409, 'Finalizar turno es para un alquiler por turno en curso');
  const km = Number(input.km);
  const vehicle = db.prepare('SELECT km, fuel FROM vehicles WHERE id = ?').get(r.vehicle_id);
  if (!Number.isFinite(km) || km < vehicle.km) fail(400, `El auto ya tiene cargados ${vehicle.km} km: la lectura no puede ser menor`);
  const fuel = input.fuel === undefined || input.fuel === null || input.fuel === '' ? vehicle.fuel : Number(input.fuel);
  if (!(fuel >= 0 && fuel <= 8)) fail(400, 'Combustible inválido');
  const other = otherShiftOut(db, r.vehicle_id, r.id);
  const files = (input.file_ids || []).map(Number);
  let charge;
  tx(db, () => {
    charge = choferes.kmReading(db, r, km, userId);
    db.prepare('UPDATE vehicles SET fuel = ? WHERE id = ?').run(fuel, r.vehicle_id);
    // Las fotos se suben una vez al alquiler del que entrega; el del otro turno apunta al mismo archivo.
    for (const f of db.prepare(`SELECT * FROM reservation_files WHERE reservation_id = ? AND stage = 'turno' AND id IN (${files.map(() => '?').join(',') || 'NULL'})`).all(r.id, ...files))
      if (other) db.prepare('INSERT INTO reservation_files (reservation_id, stage, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(other.id, 'turno', f.name, f.mime, f.size, f.path, f.created_by, f.created_at);
    const to = other ? db.prepare('SELECT code FROM reservations WHERE id = ?').get(other.id).code : null;
    log(db, r.id, userId, 'cambio_turno', { km, combustible: fuel, entrega_a: to, fotos: files.length });
    if (other) log(db, other.id, userId, 'cambio_turno', { km, combustible: fuel, recibe_de: r.code, fotos: files.length });
  });
  return { ...getReservation(db, r.id), km_charge: charge, other_id: other ? other.id : null };
}

/**
 * Cambio de auto con el alquiler en curso (se rompió, o cambio entre compañeros): el chofer devuelve un auto y se lleva otro
 * sin cerrar el contrato ni su cuenta. Los km que hizo con el anterior pasan a km_before, así el control de km sigue sumando los de los dos.
 */
function changeVehicle(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'en_curso' || !r.contract) fail(409, 'El cambio de auto es para un alquiler en curso');
  if (r.contract.received_at) fail(409, 'El auto ya figura recibido: completá primero la inspección');
  const vehicleId = Number(input.vehicle_id);
  if (!vehicleId || vehicleId === r.vehicle_id) fail(400, 'Elegí el auto nuevo');
  const v = db.prepare('SELECT * FROM vehicles WHERE id = ?').get(vehicleId);
  if (!v) fail(400, 'Vehículo inexistente');
  // Con turnos alcanza con que esté libre el turno que va a manejar (el otro puede tenerlo otro chofer).
  const shift = input.shift || r.shift || null;
  const from = nowLocal();
  const until = r.return_at > from ? r.return_at : from; // vencido: su devolución ya pasó, se mira quién tiene el auto ahora
  if ((!shift && v.status === 'alquilado') || !isVehicleFree(db, { vehicle_id: vehicleId, pickup_at: from, return_at: until, exclude_reservation_id: r.id, shift })) fail(409, `El vehículo ${v.plate} no está libre`);
  assertBranch(db, userId, vehicleId);
  const old = db.prepare('SELECT km FROM vehicles WHERE id = ?').get(r.vehicle_id);
  const inKm = Number(input.in_km);
  const minIn = Math.max(r.contract.out_km || 0, old.km || 0);
  if (!(inKm >= minIn)) fail(400, `El km del auto que devuelve tiene que ser mayor o igual a ${minIn}`);
  const inFuel = Number(input.in_fuel);
  if (!(inFuel >= 0 && inFuel <= 8)) fail(400, 'Combustible: valor entre 0 y 8 (octavos)');
  const outKm = input.out_km !== undefined && input.out_km !== '' ? Number(input.out_km) : v.km;
  if (!(outKm >= v.km)) fail(400, `El km del auto nuevo no puede ser menor al registrado (${v.km})`);
  if (r.shift) choferes.kmJump(v.km, outKm);
  const outFuel = input.out_fuel !== undefined && input.out_fuel !== '' ? Number(input.out_fuel) : v.fuel;
  if (!(outFuel >= 0 && outFuel <= 8)) fail(400, 'Combustible: valor entre 0 y 8 (octavos)');
  const at = nowLocal();
  const oldPlate = swapPlate(db, r.vehicle_id);
  let charge = null;
  tx(db, () => {
    // Choferes: se cierran los km del auto que devuelve (los de más se cobran ahora, como en cualquier lectura).
    if (r.periods.length) charge = choferes.kmReading(db, r, inKm, userId, at);
    const kmBefore = (r.contract.km_before || 0) + (inKm - r.contract.out_km);
    db.prepare('UPDATE contracts SET out_km = ?, out_fuel = ?, km_before = ? WHERE id = ?').run(outKm, outFuel, kmBefore, r.contract.id);
    // El auto que devuelve: libre, en el taller si se rompió, o sigue alquilado si lo usa el chofer del otro turno.
    const oldStatus = statusOnReturn(db, r.vehicle_id, r.id, input.send_to_maintenance);
    db.prepare('UPDATE vehicles SET status = ?, km = MAX(km, ?), fuel = ? WHERE id = ?').run(oldStatus, inKm, inFuel, r.vehicle_id);
    if (input.send_to_maintenance) {
      db.prepare("INSERT INTO maintenance (vehicle_id, kind, description, start_date, km, status) VALUES (?, 'reparacion', ?, ?, ?, 'abierto')").run(
        r.vehicle_id,
        String(input.notes || '').trim().slice(0, 2000) || `Ingreso a taller por cambio de auto en ${r.code}`,
        at.slice(0, 10),
        inKm,
      );
    }
    db.prepare("UPDATE vehicles SET status = 'alquilado', km = ?, fuel = ? WHERE id = ?").run(outKm, outFuel, vehicleId);
    // Otra categoría: el precio ya cobrado no cambia; las renovaciones siguientes (y con turnos, los días que faltan de la semana) van con el precio del auto nuevo.
    db.prepare('UPDATE reservations SET vehicle_id = ?, category_id = ?, updated_at = ? WHERE id = ?').run(vehicleId, v.category_id, at, r.id);
    if (v.category_id !== r.category_id && !r.periods.length) db.prepare('UPDATE reservations SET pricing = ? WHERE id = ?').run(JSON.stringify(keepPrice(r)), r.id);
    if (r.shift && r.periods.length) choferes.repriceDays(db, r, vehicleId, v.category_id, at);
    const fotos = (input.file_ids || []).length;
    log(db, r.id, userId, 'cambio_auto', { devuelve: oldPlate, km_devuelto: inKm, combustible_devuelto: inFuel, taller: input.send_to_maintenance ? 'sí' : undefined, lleva: v.plate, km_salida: outKm, combustible_salida: outFuel, fotos, notas: String(input.notes || '').trim().slice(0, 300) || undefined });
  });
  return { ...getReservation(db, r.id), km_charge: charge };
}

/**
 * Deshace una devolución cargada por error (por ejemplo, en un cambio de turno): el alquiler vuelve a estar en curso con el contrato abierto.
 * Los pagos, cargos y lecturas de km quedan como estaban.
 */
function undoReturn(db, id, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (r.status !== 'finalizada' || !r.contract || !r.contract.in_at) fail(409, 'La reserva no tiene una devolución para deshacer');
  // Con turnos, el auto puede seguir con el chofer del otro turno; con otro alquiler del mismo turno, no.
  const busy = db
    .prepare("SELECT code FROM reservations WHERE vehicle_id = ? AND id <> ? AND status = 'en_curso' AND (shift IS NULL OR ? IS NULL OR shift = ?)")
    .get(r.vehicle_id, r.id, r.shift || null, r.shift || null);
  if (busy) fail(409, `El auto ya salió con ${busy.code}`);
  tx(db, () => {
    const damages = { ...(r.contract.damages || {}) };
    delete damages.in;
    db.prepare(
      'UPDATE contracts SET in_at=NULL, in_km=NULL, in_fuel=NULL, in_panapass=NULL, in_notes=NULL, in_user=NULL, charges=NULL, final_total=NULL, closed_at=NULL, pending_note=NULL, received_at=NULL, damages=? WHERE id=?',
    ).run(JSON.stringify(damages), r.contract.id);
    db.prepare("UPDATE reservations SET status = 'en_curso', updated_at = ? WHERE id = ?").run(nowLocal(), r.id);
    db.prepare("UPDATE vehicles SET status = 'alquilado' WHERE id = ? AND status = 'disponible'").run(r.vehicle_id);
    log(db, r.id, userId, 'devolucion_deshecha', { km: r.contract.in_km });
  });
  return getReservation(db, r.id);
}

/** Nota suelta en el historial de la reserva (por ejemplo, la del auxiliar de flota al entregar o recibir el auto). */
function addNote(db, id, input, userId) {
  if (!db.prepare('SELECT 1 FROM reservations WHERE id = ?').get(id)) fail(404, 'Reserva inexistente');
  const note = String((input && input.note) || '').trim().slice(0, 500);
  if (!note) fail(400, 'Escribí la nota');
  log(db, Number(id), userId, 'nota', note);
  return { ok: true };
}

/**
 * Cierra un contrato que quedó pendiente después de la devolución. Con saldo o cargos sin cobrar no se puede,
 * salvo `withDebt` (ajuste receivables, sólo administrador): se cierra igual y la deuda queda en Cuentas por cobrar.
 */
function closeContract(db, id, userId, withDebt = false) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (!r.contract || !r.contract.in_at) fail(409, 'El auto todavía no fue devuelto');
  if (r.contract.closed_at) fail(409, 'El contrato ya está cerrado');
  const owes = r.balance.pending > 0.005;
  if (owes && !withDebt) fail(409, `No se puede cerrar el contrato: hay ${r.balance.pending} sin cobrar. Cobralo o corregí los cargos primero.`);
  db.prepare('UPDATE contracts SET closed_at = ?, pending_note = NULL WHERE id = ?').run(nowLocal(), r.contract.id);
  log(db, r.id, userId, 'contrato_cerrado', owes ? `Con saldo pendiente: ${r.balance.pending}` : null);
  return getReservation(db, r.id);
}

/** Cuándo pagó, si se carga con una fecha anterior (solo choferes). null = ahora. */
function paidAt(db, value) {
  if (!value) return null;
  if (!choferes.isChoferes(getSettings(db))) fail(400, 'Esta agencia no carga pagos con fecha anterior');
  const at = normDateTime(value);
  const now = nowLocal();
  if (!at) fail(400, 'Fecha del pago inválida');
  if (at > now) fail(400, 'La fecha del pago no puede ser futura');
  if (parseLocal(now) - parseLocal(at) > 366 * 86400000) fail(400, 'La fecha del pago es de hace más de un año: revisala');
  return at === now ? null : at;
}

/** Descuentos que le correspondían en la fecha en que pagó. */
function discountOffersAt(db, id, value) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const at = paidAt(db, value);
  return at ? choferes.discountOffers(db, r, at) : r.discount_offers;
}

function addPayment(db, id, input, userId) {
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const at = paidAt(db, input.paid_at);
  const amount = Number(input.amount);
  if (!(amount > 0) || !Number.isFinite(amount)) fail(400, 'Importe inválido'); // "1e999" es Infinity: rompía el saldo
  // Ajuste split_payments: el check-in con tarjeta de crédito es una garantía aparte, que no es plata cobrada.
  const auto = paymentTools(db) && getSettings(db).split_payments === '1' && !r.periods.length;
  const checkin = auto && [true, 1, '1'].includes(input.checkin);
  let kind = ['pago', 'devolucion', 'garantia', 'devolucion_garantia'].includes(input.kind) ? input.kind : 'pago';
  if (checkin && kind === 'devolucion') fail(400, 'Para soltar un check-in elegí "Devolución de garantía"');
  if (checkin && kind === 'pago') kind = 'garantia';
  if (checkin && kind === 'devolucion_garantia' && amount > r.balance.deposit_checkin + 0.005) fail(400, `El check-in retenido es ${r.balance.deposit_checkin}`);
  const notes = input.notes ? String(input.notes).trim().slice(0, 500) : null;
  const method = input.method || 'efectivo';
  const branch = Number(input.branch_id) || r.pickup_branch_id || null;
  // Pago repartido (ajuste payment_tools): de un solo cobro, una parte es garantía. Quedan dos movimientos con el mismo medio y comprobante.
  const given = input.deposit_part !== undefined && input.deposit_part !== null && input.deposit_part !== '';
  // Con el ajuste, lo que pasa del saldo del alquiler queda de garantía sin que nadie lo reparta a mano.
  const spare = auto && !input.discount && input.method !== 'repuesto' ? Math.max(0, round2(amount - Math.max(0, r.balance.pending))) : 0;
  const part = kind !== 'pago' ? 0 : given && paymentTools(db) ? Number(input.deposit_part) : spare;
  if (!(part >= 0) || part > amount + 0.005) fail(400, 'La parte de garantía tiene que ser un importe entre 0 y el total cobrado');
  const rent = round2(amount - part);
  // Descuento por forma de pago (choferes): lo calcula el sistema; el que cobra solo elige cuál.
  const offer = input.discount ? (at ? choferes.discountOffers(db, r, at) : r.discount_offers).find((o) => o.key === input.discount) : null;
  if (input.discount) {
    if (kind !== 'pago' || !offer) fail(409, 'Ese descuento no corresponde: el alquiler cambió. Recargá la página.');
    if (offer.key === 'dia' && method !== 'efectivo') fail(400, 'El descuento por día es solo pagando en efectivo');
    // En efectivo puede pagar una parte: el descuento es sobre lo que pagó. La semana adelantada se paga entera.
    if (offer.key !== 'dia' && rent < offer.net - 0.005) fail(400, `Para ese descuento tiene que pagar ${offer.net}`);
  }
  // En efectivo el % es sobre lo que paga (César, 20/12): si paga de más, lo que sobra queda a favor y también lleva el %.
  const discount = offer && offer.key === 'dia' ? { ...offer, discount: Math.max(rent < offer.net - 0.005 ? 0 : offer.discount, round2((rent * offer.pct) / 100)) } : offer;
  // Una garantía de antes del ajuste no entró en la caja: su devolución tampoco sale (salvo en efectivo, como siempre).
  const counted = r.payments.reduce((a, p) => a + (p.checkin !== 0 ? 0 : p.kind === 'garantia' ? p.amount : -p.amount), 0);
  const mark = (k) => (!auto || !k.includes('garantia') ? null : checkin ? 1 : k === 'garantia' || counted >= amount - 0.005 ? 0 : null);
  const put = (k, a) =>
    db
      .prepare('INSERT INTO payments (reservation_id, kind, method, amount, reference, created_by, notes, branch_id, checkin, created_at, loaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), CASE WHEN ? THEN CURRENT_TIMESTAMP END)')
      .run(r.id, k, method, a, input.reference || null, userId || null, [notes, part > 0 ? `Parte de un cobro de ${round2(amount)}` : null].filter(Boolean).join(' · ') || null, branch, mark(k), at && toStamp(at), at ? 1 : 0);
  const when = at ? ` · pagado el ${at.slice(8, 10)}/${at.slice(5, 7)}/${at.slice(0, 4)} ${at.slice(11)}` : '';
  tx(db, () => {
    const paid = rent > 0 ? put(kind, rent) : null;
    if (discount && discount.discount > 0 && paid) choferes.addDiscount(db, r, discount, Number(paid.lastInsertRowid), userId, at);
    if (part > 0) put('garantia', round2(part));
    // Recargo de PayPal: se anota aparte, entra a caja y no descuenta de la deuda.
    const pct = Number(getSettings(db).paypal_surcharge_pct) || 0;
    if (kind === 'pago' && rent > 0 && input.method === 'paypal' && pct > 0) {
      db.prepare("INSERT INTO payments (reservation_id, kind, method, amount, created_by, notes, branch_id, created_at, loaded_at) VALUES (?, 'recargo', 'paypal', ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), CASE WHEN ? THEN CURRENT_TIMESTAMP END)").run(
        r.id,
        round2((rent * pct) / 100),
        userId || null,
        `Recargo PayPal ${pct}%`,
        branch,
        at && toStamp(at),
        at ? 1 : 0,
      );
    }
    // Pagó con un repuesto o un arreglo del auto: cuenta como pago y también como gasto del auto (la plata no entró a caja).
    if (kind === 'pago' && rent > 0 && input.method === 'repuesto' && r.vehicle_id) {
      db.prepare("INSERT INTO expenses (vehicle_id, date, kind, description, amount) VALUES (?, ?, 'repuestos', ?, ?)").run(
        r.vehicle_id,
        (at || nowLocal()).slice(0, 10),
        `${notes || 'Repuesto o arreglo'} (lo pagó el chofer, ${r.code})`,
        rent,
      );
    }
    if (rent > 0) log(db, r.id, userId, kind, `${method} ${rent}${when}`);
    if (part > 0) log(db, r.id, userId, 'garantia', `${method} ${round2(part)}${when}`);
  });
  let updated = getReservation(db, r.id);
  emit(db, 'reservation.payment', publicView(updated));
  // Reserva pendiente que queda paga entera: se confirma sola. Una seña o la garantía no alcanzan.
  if (updated.status === 'pendiente' && kind === 'pago' && updated.balance.pending <= 0.005) {
    try {
      updated = changeStatus(db, r.id, 'confirmada', userId, 'pago completo');
    } catch (e) {
      if (e.status !== 409) throw e;
      // El pago ya quedó guardado: si acá saliera el error, lo cargarían de nuevo.
      log(db, r.id, userId, 'nota', `Quedó paga, pero no se confirmó sola: ${e.message}`);
      updated = getReservation(db, r.id);
    }
  }
  return updated;
}

const paymentTools = (db) => getSettings(db).payment_tools === '1';

/**
 * Descuenta un cargo de la garantía retenida (ajuste payment_tools): Panapass, daños, gastos legales...
 * Son dos movimientos con medio "garantía": baja la garantía retenida y entra como pago (no pasan por la caja: esa plata ya se contó al recibirla).
 * `existing`: el cargo ya figura en el saldo de la reserva y no se vuelve a sumar, así no se cuenta dos veces.
 */
function chargeDeposit(db, id, input, userId) {
  if (!paymentTools(db)) fail(403, 'Esta agencia no tiene activado el descuento de la garantía');
  const r = getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const amount = round2(Number(input.amount));
  if (!(amount > 0)) fail(400, 'Importe inválido');
  const concept = [input.concept, input.detail]
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .join(': ')
    .slice(0, 200);
  if (!concept) fail(400, 'Indicá el concepto del descuento');
  const held = round2(r.balance.deposit_held - r.balance.deposit_checkin);
  if (amount > held + 0.005)
    fail(400, `La garantía retenida es ${held}: no alcanza para descontar ${amount}${r.balance.deposit_checkin > 0 ? '. El check-in con tarjeta no es plata cobrada: cobralo en la tarjeta y registralo como pago' : ''}`);
  const existing = input.existing === true || input.existing === 1 || input.existing === '1';
  if (existing && amount > r.balance.pending + 0.005) fail(400, `El saldo que figura en la reserva es ${r.balance.pending}: es menor que ese importe`);
  tx(db, () => {
    if (!existing) choferes.addCharge(db, r, { kind: 'otro', description: concept, amount }, userId);
    const put = db.prepare("INSERT INTO payments (reservation_id, kind, method, amount, created_by, notes, branch_id) VALUES (?, ?, 'garantía', ?, ?, ?, ?)");
    for (const kind of ['devolucion_garantia', 'pago']) put.run(r.id, kind, amount, userId || null, `Descontado de la garantía: ${concept}`, Number(input.branch_id) || r.pickup_branch_id || null);
    log(db, r.id, userId, 'garantia_descontada', `${concept} ${amount}`);
  });
  return getReservation(db, r.id);
}

/** Anula un movimiento mal cargado (ajuste payment_tools; quién puede, lo decide la ruta): sale de payments y queda en payments_voided con el motivo. */
function voidPayment(db, id, paymentId, input, userId, anyDay = false) {
  if (!paymentTools(db) && !anyDay) fail(403, 'Esta agencia no tiene activado anular movimientos');
  const p = db.prepare('SELECT * FROM payments WHERE id = ? AND reservation_id = ?').get(Number(paymentId), Number(id));
  if (!p) fail(404, 'Movimiento inexistente');
  const reason = String((input && input.reason) || '').trim().slice(0, 300);
  if (!reason) fail(400, 'Escribí el motivo de la anulación');
  // El cierre de caja no queda guardado: anular un movimiento viejo cambiaría una caja ya impresa. Los de otros días se corrigen con un movimiento contrario.
  const day = fmtLocal(toAgency(new Date(`${String(p.loaded_at || p.created_at).replace(' ', 'T')}Z`))).slice(0, 10);
  if (!anyDay && day !== nowLocal().slice(0, 10)) fail(409, 'Sólo se anulan movimientos de hoy. Los de días anteriores se corrigen con un movimiento contrario (por ejemplo, una devolución de dinero).');
  // Lo que anotó el banco no se anula: al consultar el link, el cobro volvería a entrar (neopayment.js).
  if (/^neopayment /.test(p.reference || '')) fail(409, 'Ese cobro lo anotó el banco: no se anula desde acá');
  // Un descuento de la garantía son dos movimientos gemelos (baja la garantía y entra como pago): se anulan juntos. El cargo, si se había sumado, queda en la reserva.
  const twin =
    p.method === 'garantía' && /^Descontado de la garantía: /.test(p.notes || '')
      ? db
          .prepare("SELECT * FROM payments WHERE reservation_id = ? AND id <> ? AND method = 'garantía' AND notes = ? AND amount = ? AND kind <> ? ORDER BY ABS(id - ?) LIMIT 1")
          .all(p.reservation_id, p.id, p.notes, p.amount, p.kind, p.id)
      : [];
  tx(db, () => {
    for (const x of [p, ...twin]) {
      db.prepare(
        'INSERT INTO payments_voided (payment_id, reservation_id, kind, method, amount, reference, notes, branch_id, created_by, created_at, loaded_at, voided_by, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(x.id, x.reservation_id, x.kind, x.method, x.amount, x.reference, x.notes, x.branch_id, x.created_by, x.created_at, x.loaded_at, userId || null, reason);
      db.prepare('DELETE FROM payments WHERE id = ?').run(x.id);
      db.prepare("DELETE FROM rental_charges WHERE reservation_id = ? AND kind = 'descuento' AND reference = ?").run(x.reservation_id, choferes.discountRef(x.id));
    }
    log(db, p.reservation_id, userId, 'pago_anulado', `${p.kind} ${p.method || 'efectivo'} ${p.amount}: ${reason}`);
  });
  return getReservation(db, p.reservation_id);
}

/** Vista reducida que se expone a sistemas externos (cotizador / webhooks). */
function publicView(r) {
  if (!r) return null;
  return {
    id: r.id,
    code: r.code,
    external_id: r.external_id,
    source: r.source,
    status: r.status,
    customer: { name: r.customer_name, doc_number: r.customer_doc, email: r.customer_email, phone: r.customer_phone },
    category: { code: r.category_code, name: r.category_name },
    vehicle: r.vehicle_plate ? { plate: r.vehicle_plate, brand: r.vehicle_brand, model: r.vehicle_model } : null,
    pickup: { at: r.pickup_at, branch: r.pickup_branch_name },
    return: { at: r.return_at, branch: r.return_branch_name },
    days: r.days,
    total: r.total,
    final_total: r.contract ? r.contract.final_total : null,
    balance: r.balance,
  };
}

module.exports = {
  receive,
  extraCodes,
  extraFits,
  withYoungInsurance,
  balanceOf,
  driverOf,
  addDriver,
  STATUSES,
  getReservation,
  createReservation,
  updateReservation,
  changeStatus,
  assignVehicle,
  swapVehicles,
  changeVehicle,
  moveOptions,
  setParties,
  extendReservation,
  changePlaces,
  correctRate,
  editReturnCharge,
  addNote,
  checkoutCheck,
  requireHandover,
  checkout,
  checkin,
  undoReturn,
  shiftChange,
  checkinPreview,
  closeContract,
  addPayment,
  chargeDeposit,
  discountOffersAt,
  voidPayment,
  publicView,
  nextCode,
  log,
};
