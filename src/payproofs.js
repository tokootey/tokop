'use strict';

const crypto = require('node:crypto');
const { getSettings } = require('./db');
const { fail, nowLocal, round2 } = require('./util');
const R = require('./reservations');
const choferes = require('./choferes');

/**
 * Link de pagos del chofer (modo choferes): el chofer ve lo que debe y sube el comprobante de su transferencia.
 * El pago no cuenta hasta que la agencia lo confirma en la pantalla Hoy; recién ahí queda registrado.
 * Es un solo link por alquiler: lo que muestra se renueva solo (después de cada confirmación pasa al período siguiente).
 */
const MAX_PENDING = 5; // comprobantes sin revisar por alquiler: frena a quien suba de más

const rowByToken = (db, token) => db.prepare('SELECT reservation_id FROM delivery_links WHERE pay_token = ?').get(String(token || ''));

/** El link de un alquiler en curso; lo crea la primera vez. */
function link(db, id) {
  const r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (!choferes.isChoferes(getSettings(db))) fail(409, 'El link de pagos es para alquileres a choferes');
  if (r.status !== 'en_curso') fail(409, 'El link de pagos se manda con el auto entregado');
  const row = db.prepare('SELECT pay_token FROM delivery_links WHERE reservation_id = ?').get(r.id);
  if (row && row.pay_token) return { pay_token: row.pay_token };
  const token = crypto.randomBytes(18).toString('base64url');
  if (row) db.prepare('UPDATE delivery_links SET pay_token = ? WHERE reservation_id = ?').run(token, r.id);
  // Las demás columnas de la fila son links que se crean cuando se piden; acá alcanza con una llave propia.
  else db.prepare('INSERT INTO delivery_links (reservation_id, token, photos_token, card_token, pay_token) VALUES (?, ?, ?, ?, ?)').run(r.id, crypto.randomBytes(18).toString('base64url'), crypto.randomBytes(18).toString('base64url'), crypto.randomBytes(18).toString('base64url'), token);
  return { pay_token: token };
}

/** Medios para elegir en el link: los propios de la agencia (sus cuentas); si no cargó ninguno, transferencia. */
const methodsOf = (s) => {
  const own = String(s.extra_pay_methods || '').split('\n').map((m) => m.trim().slice(0, 40)).filter(Boolean);
  return own.length ? own : ['transferencia'];
};

function reservationOf(db, token) {
  const row = rowByToken(db, token);
  const r = row && R.getReservation(db, row.reservation_id);
  // Cerrado el alquiler, el link deja de mostrar datos.
  if (!r || r.status !== 'en_curso') fail(404, 'Este link ya no está disponible');
  return r;
}

/** Lo que debe hasta hoy: el saldo sin los días que todavía no empezaron (se cargan por adelantado al entregar el auto). */
/** La primera jornada se debe desde la entrega; las demás, desde que se suman (ajuste charge_delay_hours). `at`: chargeClock. */
const isDue = (p, now, at) => p.start_at <= (p.n > 1 ? at : now);
const dueToday = (r, now = nowLocal(), at = now) =>
  Math.max(0, Math.min(r.balance.pending, round2(r.balance.pending - r.periods.filter((p) => !isDue(p, now, at)).reduce((a, p) => a + p.amount, 0))));

/**
 * De qué se compone lo que debe hasta hoy: lo pagado (y los descuentos) cubre primero lo más viejo,
 * así que lo que queda son los días y cargos más nuevos. Agrupado: alquiler, km de más, multas, cuotas…
 */
const LABELS = { alquiler: 'Alquiler', km: 'Km de más', multa: 'Multas', otro: 'Otros cargos', cuota: 'Cuota del plan de pagos', atraso: 'Recargo por atraso' };
function breakdown(r, now = nowLocal(), at = now) {
  const items = [
    ...r.periods.filter((p) => isDue(p, now, at) && p.amount > 0).map((p) => ({ at: p.start_at, key: 'alquiler', amount: p.amount })),
    ...r.charges.filter((c) => !choferes.isCredit(c)).map((c) => ({ at: c.date || '', key: LABELS[c.kind] ? c.kind : 'otro', amount: c.amount, km: c.km || 0 })),
    ...(r.late_fee.total ? [{ at: now, key: 'atraso', amount: r.late_fee.total }] : []),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  let credit = r.balance.paid - r.charges.filter(choferes.isCredit).reduce((a, c) => a + c.amount, 0);
  const groups = {};
  for (const it of items) {
    const used = Math.min(Math.max(credit, 0), it.amount);
    credit -= used;
    const left = round2(it.amount - used);
    if (left <= 0.005) continue;
    const g = (groups[it.key] ||= { key: it.key, label: LABELS[it.key], amount: 0, km: 0 });
    g.amount = round2(g.amount + left);
    g.km += it.km && left === it.amount ? it.km : 0; // km de un cargo pagado en parte: no se puede decir cuántos quedan
  }
  const order = Object.keys(LABELS);
  return Object.values(groups).sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
}

/** Planes de pagos vigentes: cuántas cuotas van y cuántas faltan. */
const plansOf = (r) =>
  (r.plans || []).filter((p) => !p.cancelled_at && p.charged < p.installments).map((p) => ({ description: p.description, each: round2(p.total / p.installments), charged: p.charged, installments: p.installments }));

const proofsOf = (db, id) =>
  db.prepare('SELECT id, amount, method, status, reason, created_at, decided_at FROM pay_proofs WHERE reservation_id = ? ORDER BY id DESC LIMIT 10').all(id);

/** Lo que ve el chofer. */
const view = (db, token) => viewOf(db, reservationOf(db, token));

/** Lo mismo para la agencia, también con el alquiler terminado: de ahí sale el resumen en PDF (pedido de César, 25/12). */
function status(db, id) {
  const r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  if (!choferes.isChoferes(getSettings(db))) fail(409, 'El resumen de pagos es para alquileres a choferes');
  return viewOf(db, r);
}

function viewOf(db, r) {
  const s = getSettings(db);
  const now = nowLocal();
  const at = choferes.chargeClock(s, now);
  const last = r.periods[r.periods.length - 1];
  const week = (r.discount_offers || []).find((o) => o.key === 'semana');
  const period = choferes.rentalPeriod(db, r, s);
  // Al día: lo cobrado cubre el último período que ya se sumó y, si sobra, los que vienen (a su precio de ahora).
  // shortcut: estima los próximos al precio del último (con día libre o fin de semana a otro precio es aproximado).
  let paidUntil = r.balance.pending <= 0.005 && last ? last.end_at : null;
  for (let left = -r.balance.pending; paidUntil && last.amount > 0 && left >= last.amount - 0.005; left -= last.amount) paidUntil = choferes.addPeriod(paidUntil, period);
  return {
    company: s.company_name || '',
    currency: s.currency,
    locale: s.locale,
    first_name: String(r.customer_name || '').split(' ')[0],
    code: r.code,
    plate: r.vehicle_plate,
    period,
    rate: last ? last.amount : 0,
    pending: r.balance.pending,
    due_today: dueToday(r, now, at),
    breakdown: breakdown(r, now, at),
    due_periods: r.periods.filter((p) => isDue(p, now, at)).map((p) => p.n), // para el resumen en PDF: las jornadas que ya se deben
    plans: plansOf(r),
    paid_until: paidUntil,
    week: week ? { pct: week.pct, net: week.net, from: week.from } : null,
    methods: methodsOf(s),
    proofs: proofsOf(db, r.id),
  };
}

/** Antes de leer la foto: el link sirve y el importe y el medio están bien. */
function uploadTarget(db, token, query) {
  const r = reservationOf(db, token);
  const amount = round2(Number(query.amount));
  if (!(amount > 0) || amount > 100000000) fail(400, 'Escribí el importe que transferiste');
  const method = String(query.method || '').trim();
  if (!methodsOf(getSettings(db)).includes(method)) fail(400, 'Elegí a qué cuenta transferiste');
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM pay_proofs WHERE reservation_id = ? AND status = 'pendiente'").get(r.id).n;
  if (waiting >= MAX_PENDING) fail(429, 'Ya tenés comprobantes esperando que la agencia los revise. Esperá a que los confirme.');
  return { r, amount, method };
}

/** userId vacío: lo subió el chofer con su link. */
function addProof(db, r, { amount, method, fileId, userId }) {
  const id = Number(
    db.prepare("INSERT INTO pay_proofs (reservation_id, amount, method, file_id, status, created_at) VALUES (?, ?, ?, ?, 'pendiente', ?)").run(r.id, amount, method, fileId, nowLocal()).lastInsertRowid,
  );
  db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'comprobante_subido', ?)").run(r.id, userId || null, `${method} ${amount}`);
  return id;
}

/** Para la pantalla Hoy: los comprobantes que esperan a la agencia. */
const pending = (db) =>
  db
    .prepare(
      `SELECT p.id, p.reservation_id, p.amount, p.method, p.file_id, p.created_at, c.full_name AS customer_name, v.plate AS vehicle_plate
       FROM pay_proofs p JOIN reservations r ON r.id = p.reservation_id JOIN customers c ON c.id = r.customer_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
       WHERE p.status = 'pendiente' ORDER BY p.id`,
    )
    .all();

function proofOf(db, id) {
  const p = db.prepare('SELECT * FROM pay_proofs WHERE id = ?').get(Number(id));
  if (!p) fail(404, 'Comprobante inexistente');
  if (p.status !== 'pendiente') fail(409, 'Ese comprobante ya se revisó');
  return p;
}

/**
 * Confirmar: queda registrado el pago con su medio. Si el importe es el de la semana adelantada con descuento, el descuento se aplica solo.
 * `amount` permite corregir el importe si el comprobante dice otra cosa.
 */
function confirm(db, id, input, userId) {
  const p = proofOf(db, id);
  const amount = input.amount !== undefined && input.amount !== '' ? round2(Number(input.amount)) : p.amount;
  if (!(amount > 0)) fail(400, 'Importe inválido');
  const r = R.getReservation(db, p.reservation_id);
  const week = (r.discount_offers || []).find((o) => o.key === 'semana');
  const discount = week && amount >= week.net - 0.005 && amount < week.gross - 0.005 ? 'semana' : undefined;
  const reference = `Comprobante #${p.id}`;
  const updated = R.addPayment(db, r.id, { kind: 'pago', amount, method: p.method, reference, discount }, userId);
  const pay = db.prepare("SELECT id FROM payments WHERE reservation_id = ? AND reference = ? AND kind = 'pago' ORDER BY id DESC").get(r.id, reference);
  db.prepare("UPDATE pay_proofs SET status = 'confirmado', amount = ?, payment_id = ?, decided_at = ?, decided_by = ? WHERE id = ?").run(amount, pay ? pay.id : null, nowLocal(), userId || null, p.id);
  return updated;
}

function reject(db, id, input, userId) {
  const p = proofOf(db, id);
  const reason = String(input.reason || '').trim().slice(0, 300) || null;
  db.prepare("UPDATE pay_proofs SET status = 'rechazado', reason = ?, decided_at = ?, decided_by = ? WHERE id = ?").run(reason, nowLocal(), userId || null, p.id);
  db.prepare("INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, 'comprobante_rechazado', ?)").run(p.reservation_id, userId || null, `${p.method} ${p.amount}${reason ? ` · ${reason}` : ''}`);
  return { ok: true };
}

module.exports = { MAX_PENDING, dueToday, breakdown, plansOf, link, view, status, uploadTarget, addProof, pending, confirm, reject };
