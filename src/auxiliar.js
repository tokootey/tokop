'use strict';

const { HttpError, pick } = require('./util');
const { proOn, getSetting } = require('./db');

const ROLES = ['admin', 'operador', 'auxiliar', 'contable'];

/**
 * Auxiliar de flota: saca las fotos de entrega y devolución, carga km y combustible, mueve autos de sucursal
 * y ve qué sale y vuelve hoy, el calendario y los vencimientos. No entra a las reservas ni ve precios.
 * Lista cerrada: lo que no está acá, no lo puede hacer.
 */
const ALLOWED = [
  ['GET', /^\/(settings|branches|categories|extras|vehicles|dashboard|planning)$/],
  ['GET', /^\/vehicles\/\d+$/],
  ['PUT', /^\/vehicles\/\d+$/],
  ['GET', /^\/reservations\/\d+\/files$/],
  ['POST', /^\/reservations\/\d+\/files$/],
  ['POST', /^\/reservations\/\d+\/note$/],
  ['GET', /^\/reservations\/\d+\/chat$/],
  ['GET', /^\/files\/\d+$/],
];
// Funciones en prueba: también manda autos al taller y los saca. Costos no ve ni carga.
// shortcut: no reasigna las reservas que tenía ese auto; eso lo hace un operador desde Autos.
const SHOP = [
  ['GET', /^\/maintenance$/],
  ['POST', /^\/maintenance$/],
  ['PUT', /^\/maintenance\/\d+$/],
];
// Ajuste aux_assign: le pone la placa a una reserva (un auto libre de su misma categoría) para cargarle km y combustible.
const ASSIGN = [
  ['GET', /^\/reservations\/\d+\/available-vehicles$/],
  ['POST', /^\/reservations\/\d+\/assign$/],
];
// Ajuste aux_send_photos: pide el link de las fotos del auto para mandárselo al cliente.
const PHOTOS_LINK = [['POST', /^\/reservations\/\d+\/photos-link$/]];
const SHOP_FIELDS = ['vehicle_id', 'kind', 'description', 'start_date', 'end_date', 'km', 'status'];
const PHOTO_STAGES = ['entrega', 'devolucion'];
// De un auto solo cambia dónde está y cómo está.
const VEHICLE_FIELDS = ['branch_id', 'km', 'fuel', 'panapass'];
// Todo lo que sea plata se saca de lo que recibe, esté donde esté.
const MONEY = new Set([
  'total', 'paid', 'pricing', 'deposit', 'discount_pct', 'discount_amount', 'final_total', 'charges', 'balance', 'payments', 'amount', 'cost', 'discount_offers',
  'month_revenue', 'owing', 'daily_rate', 'weekly_rate', 'monthly_rate', 'rest_day_rate', 'period_rate', 'extra_km_rate', 'price', 'max_price', 'one_day_price',
  'deductible', 'insurance_cost', 'rate_1', 'rate_6', 'rate_10', 'young_rate', 'no_deposit_fee', 'fuel_charge', 'fee_by_category', 'weekend_rate', 'holiday_rate', 'fee',
]);
const strip = (v) =>
  Array.isArray(v) ? v.map(strip) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !MONEY.has(k)).map(([k, x]) => [k, strip(x)])) : v;

function auxiliarGuard(db) {
  return (req, res, next) => {
    if (!req.user || req.user.role !== 'auxiliar') return next();
    const deny = () => next(new HttpError(403, 'Tu usuario no tiene permiso para eso'));
    const is = (list) => list.some(([method, path]) => method === req.method && path.test(req.path));
    const shop = proOn(db) && is(SHOP);
    const assign = getSetting(db, 'aux_assign') === '1' && is(ASSIGN);
    const photosLink = getSetting(db, 'aux_send_photos') === '1' && is(PHOTOS_LINK);
    if (!is(ALLOWED) && !shop && !assign && !photosLink) return deny();
    const assigning = assign && req.method === 'POST';
    if (assigning) {
      // Sólo pone un auto (no lo saca) y de la categoría reservada: cambiar de categoría es cosa del operador.
      req.body = { vehicle_id: Number((req.body || {}).vehicle_id) || 0 };
      const same = db.prepare('SELECT 1 FROM reservations r JOIN vehicles v ON v.category_id = r.category_id WHERE r.id = ? AND v.id = ?').get(Number(req.path.split('/')[2]), req.body.vehicle_id);
      if (!same) return deny();
    }
    if (shop && req.method !== 'GET') req.body = pick(req.body, SHOP_FIELDS);
    else if (req.method === 'PUT') req.body = pick(req.body, VEHICLE_FIELDS);
    if (req.method === 'POST' && /\/files$/.test(req.path) && !PHOTO_STAGES.includes(req.query.stage)) return deny();
    const file = req.path.match(/^\/files\/(\d+)$/);
    if (file && !PHOTO_STAGES.includes((db.prepare('SELECT stage FROM reservation_files WHERE id = ?').get(Number(file[1])) || {}).stage)) return deny();
    const listing = /\/files$/.test(req.path) && req.method === 'GET';
    const json = res.json.bind(res);
    // Al asignar no le vuelve la reserva entera (no entra a las reservas): sólo qué auto quedó.
    res.json = (body) => json(strip(listing && Array.isArray(body) ? body.filter((f) => PHOTO_STAGES.includes(f.stage)) : assigning ? pick(body, ['id', 'vehicle_id', 'vehicle_plate', 'error']) : body));
    next();
  };
}

/**
 * Contabilidad: consulta todo lo que ve un operador más las estadísticas (caja, pagos, contratos, autos, gastos),
 * y lo único que carga son gastos de los autos. No crea ni cambia reservas, contratos, autos ni clientes.
 * Lista cerrada, como la del auxiliar: lo que no está acá, no lo puede hacer.
 */
const CONTABLE_WRITE = [
  ['POST', /^\/expenses$/],
  ['PUT', /^\/expenses\/\d+$/],
];
function contableGuard() {
  return (req, _res, next) => {
    if (!req.user || req.user.role !== 'contable') return next();
    if (req.method === 'GET' || CONTABLE_WRITE.some(([method, p]) => method === req.method && p.test(req.path))) return next();
    next(new HttpError(403, 'Tu usuario es de consulta: lo único que puede cargar son gastos de los autos'));
  };
}

/**
 * Notas internas del cliente (ajuste customer_notes_docs): las ven y las cargan sólo administrador y operador.
 * A los demás el dato no les llega, venga en la respuesta que venga, y lo que manden en ese campo se descarta.
 */
const NOTES_ROLES = ['admin', 'operador'];
const INTERNAL = new Set(['internal_notes', 'customer_internal_notes']);
const seesInternal = (db, user) => Boolean(user) && NOTES_ROLES.includes(user.role) && getSetting(db, 'customer_notes_docs') === '1';
const hide = (v) =>
  Array.isArray(v) ? v.map(hide) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([k]) => !INTERNAL.has(k)).map(([k, x]) => [k, hide(x)])) : v;
function notesGuard(db) {
  return (req, res, next) => {
    if (seesInternal(db, req.user)) return next();
    if (req.body && typeof req.body === 'object') delete req.body.internal_notes;
    const json = res.json.bind(res);
    res.json = (body) => json(hide(body));
    next();
  };
}

module.exports = { auxiliarGuard, contableGuard, notesGuard, seesInternal, ROLES };
