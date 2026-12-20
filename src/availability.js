'use strict';

const { getSetting } = require('./db');
const { fmtLocal, parseLocal } = require('./util');

/** Estados de reserva que ocupan un vehículo / cupo de categoría. */
const BLOCKING = ['pendiente', 'confirmada', 'en_curso'];
/** Estados de vehículo que lo sacan de la flota operativa. */
const OUT_OF_FLEET = ['mantenimiento', 'fuera_servicio'];

/**
 * Con "Las reservas sin confirmar no bloquean el auto" (Configuración), una cotización pendiente no ocupa lugar:
 * varias pueden pedir el mismo auto y, al confirmarse una, las que se quedan sin auto se cancelan (reservations.dropOutbid).
 */
const pendingFree = (db) => getSetting(db, 'pending_free') === '1';
const blocking = (db) => (pendingFree(db) ? BLOCKING.filter((s) => s !== 'pendiente') : BLOCKING);

const byBranch = (db) => getSetting(db, 'fleet_by_branch') === '1';

const inList = (arr) => arr.map((s) => `'${s}'`).join(',');

/** Un auto ya recibido (ajuste quick_return) no ocupa lugar, aunque a su contrato le falte la inspección. `r`: alias de la tabla reservations. */
const notReceived = (r = 'reservations') => `NOT EXISTS (SELECT 1 FROM contracts k WHERE k.reservation_id = ${r}.id AND k.received_at IS NOT NULL)`;

/**
 * Hasta cuándo ocupa el auto una reserva (va con `> ?` de la fecha de retiro pedida). Con el calendario de asignaciones (shift_board)
 * los alquileres se renuevan solos: el que está en curso ocupa su turno hasta que lo devuelven, no hasta el fin de la jornada cargada.
 * shortcut: el cupo por categoría (categoryAvailability) sigue contando por fecha; qué auto está libre lo deciden las dos funciones que usan esto.
 */
const busyUntil = (db) => (getSetting(db, 'shift_board') === '1' ? "CASE WHEN status = 'en_curso' THEN '9999' ELSE return_at END" : 'return_at');

/**
 * Rango que hay que mirar para respetar el intervalo entre un alquiler y el siguiente (lavado, revisión):
 * se estira para los dos lados, así no se pega ni al alquiler anterior ni al siguiente.
 * shortcut: cuenta desde la devolución pactada, no desde la real. Si hace falta, sumar las devoluciones reales al control.
 */
function paddedRange(db, pickup_at, return_at) {
  const minutes = Math.max(0, Number(getSetting(db, 'turnaround_minutes')) || 0);
  if (!minutes) return [pickup_at, return_at];
  const shift = (s, m) => fmtLocal(new Date(parseLocal(s).getTime() + m * 60000));
  return [shift(pickup_at, -minutes), shift(return_at, minutes)];
}

/** Vehículos de una categoría libres en el rango (sin reservas solapadas). */
function availableVehicles(db, { category_id, pickup_at, return_at, exclude_reservation_id = 0, branch_id = 0, shift = null }) {
  const [from, to] = paddedRange(db, pickup_at, return_at);
  const here = byBranch(db) && Number(branch_id) ? Number(branch_id) : 0; // ajuste fleet_by_branch: sólo los autos de la sucursal del usuario (sin sucursal, todos)
  return db
    .prepare(
      `SELECT v.*, b.name AS branch_name FROM vehicles v
       LEFT JOIN branches b ON b.id = v.branch_id
       WHERE v.category_id = ? AND v.status NOT IN (${inList(OUT_OF_FLEET)}) AND (? = 0 OR v.branch_id = ?)
         AND v.id NOT IN (
           SELECT vehicle_id FROM reservations
           WHERE vehicle_id IS NOT NULL AND status IN (${inList(blocking(db))})
             AND pickup_at < ? AND ${busyUntil(db)} > ? AND id <> ? AND ${notReceived()}
             AND (? IS NULL OR shift IS NULL OR shift = ?)
         )
       ORDER BY v.plate`,
    )
    .all(category_id, here, here, to, from, exclude_reservation_id, shift || null, shift || null);
}

/** Verifica que un vehículo puntual esté libre en el rango. */
function isVehicleFree(db, { vehicle_id, pickup_at, return_at, exclude_reservation_id = 0, shift = null }) {
  const v = db.prepare('SELECT status FROM vehicles WHERE id = ?').get(vehicle_id);
  if (!v || OUT_OF_FLEET.includes(v.status)) return false;
  const [from, to] = paddedRange(db, pickup_at, return_at);
  const skip = [].concat(exclude_reservation_id); // una reserva o, para un intercambio, las dos
  const clash = db
    .prepare(
      `SELECT 1 FROM reservations WHERE vehicle_id = ? AND status IN (${inList(blocking(db))})
       AND pickup_at < ? AND ${busyUntil(db)} > ? AND id NOT IN (${skip.map(() => '?').join(',')}) AND ${notReceived()}
       AND (? IS NULL OR shift IS NULL OR shift = ?) LIMIT 1`, // con turnos, el de la mañana y el de la noche comparten el auto
    )
    .get(vehicle_id, to, from, ...skip, shift || null, shift || null);
  return !clash;
}

/**
 * Cupo por categoría en un rango: flota operativa menos reservas solapadas
 * (con o sin vehículo asignado).
 */
function categoryAvailability(db, { pickup_at, return_at, exclude_reservation_id = 0 }) {
  const [from, to] = paddedRange(db, pickup_at, return_at);
  return db
    .prepare(
      `SELECT c.*,
        (SELECT COUNT(*) FROM vehicles v WHERE v.category_id = c.id AND v.status NOT IN (${inList(OUT_OF_FLEET)})) AS fleet,
        (SELECT COALESCE(SUM(CASE WHEN r.shift IS NULL THEN 1 ELSE 0.5 END), 0) FROM reservations r WHERE r.category_id = c.id AND r.status IN (${inList(blocking(db))})
           AND r.pickup_at < ? AND r.return_at > ? AND r.id <> ? AND ${notReceived('r')}) AS booked
       FROM categories c WHERE c.active = 1 ORDER BY c.daily_rate`,
    )
    .all(to, from, exclude_reservation_id)
    // Un turno ocupa medio auto. shortcut: medio auto libre cuenta como uno; el auto puntual lo controla isVehicleFree.
    .map((c) => ({ ...c, available: Math.max(0, Math.ceil(c.fleet - c.booked)) }));
}

module.exports = { byBranch, BLOCKING, notReceived, pendingFree, OUT_OF_FLEET, paddedRange, availableVehicles, isVehicleFree, categoryAvailability };
