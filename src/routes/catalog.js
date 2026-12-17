'use strict';

const express = require('express');
const { requireAdmin, audit } = require('../auth');
const { fail, pick, normDate, nowLocal, fmtLocal, compactDoc, docSql, toCsv, dmy } = require('../util');

// Nombres de los tipos de gasto para la planilla (los mismos de la pantalla Gastos, public/app.js).
const EXPENSE_KINDS = { taller: 'Taller / mecánico', repuestos: 'Repuestos', combustible: 'Combustible', seguro: 'Seguro', patente: 'Impuestos del auto', lavado: 'Lavado', peajes: 'Peajes / Panapass', estacionamiento: 'Estacionamiento', legales: 'Gastos legales', otro: 'Otro' };
const { removeCustomerDocuments, removeVehicleFiles } = require('./files');
const { notReceived } = require('../availability');
const { getSetting, phoneHint, proOn } = require('../db');

/**
 * CRUD genérico para tablas maestras.
 * `adminWrite`: sólo administradores pueden crear/editar/borrar (tarifas, sucursales).
 */
function crud(db, { table, fields, required = [], order = 'id', search = [], compact = [], adminWrite = false, listSql, dateFields = [], afterWrite, afterDelete, adminDelete = false, needOnCreate = {} }) {
  const router = express.Router();
  const guard = adminWrite ? [requireAdmin] : [];
  const deleteGuard = adminWrite || adminDelete ? [requireAdmin] : [];

  // Un campo vacío en el formulario llega como null: en las columnas NOT NULL va su valor por defecto
  // (por ejemplo el costo del taller, que es opcional), en vez de fallar con "Error interno".
  let defaults;
  const defaultsOf = () =>
    (defaults ??= Object.fromEntries(
      db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .filter((c) => c.notnull && c.dflt_value !== null)
        .map((c) => [c.name, /^'.*'$/.test(c.dflt_value) ? c.dflt_value.slice(1, -1) : Number(c.dflt_value)]),
    ));
  const clean = (body) => {
    const data = pick(body, fields);
    for (const f of dateFields) if (f in data && data[f]) data[f] = normDate(data[f]);
    for (const [f, v] of Object.entries(defaultsOf())) if (f in data && (data[f] === null || data[f] === '')) data[f] = v;
    return data;
  };

  router.get('/', (req, res) => {
    let sql = listSql || `SELECT * FROM ${table}`;
    const params = [];
    const where = [];
    if (req.query.q && search.length) {
      // ?by=campo,campo: buscar sólo en esos (el buscador de la reserva nueva no mira el teléfono).
      const by = String(req.query.by || '').split(',');
      const cols = search.some((f) => by.includes(f)) ? search.filter((f) => by.includes(f)) : search;
      const ors = cols.map((f) => `${f} LIKE ?`);
      for (let i = 0; i < cols.length; i++) params.push(`%${req.query.q}%`);
      // `compact`: campos que se encuentran aunque se escriban con otros guiones, puntos o espacios (el documento).
      const key = compactDoc(req.query.q);
      for (const f of key ? compact : []) {
        ors.push(`${docSql(f)} LIKE ?`);
        params.push(`%${key}%`);
      }
      where.push(`(${ors.join(' OR ')})`);
    }
    // Los autos de una sucursal (selector de sucursal).
    if (req.query.branch && fields.includes('branch_id')) {
      where.push('branch_id = ?');
      params.push(req.query.branch);
    }
    if (where.length) sql = `SELECT * FROM (${sql}) WHERE ${where.join(' AND ')}`;
    // ?limit=N: sólo los primeros N (la lista de clientes de una agencia grande no se dibuja entera).
    const limit = Math.min(parseInt(req.query.limit, 10) || 0, 5000);
    res.json(db.prepare(`${sql} ORDER BY ${order}${limit ? ' LIMIT ?' : ''}`).all(...params, ...(limit ? [limit] : [])));
  });

  router.get('/:id', (req, res) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
    if (!row) fail(404, 'No encontrado');
    res.json(row);
  });

  router.post('/', ...guard, (req, res) => {
    const data = clean(req.body);
    for (const f of required) if (data[f] === undefined || data[f] === null) fail(400, `Campo obligatorio: ${f}`);
    // Textos que no pueden faltar al crear (los registros viejos sin ese dato se siguen pudiendo editar).
    for (const [f, message] of Object.entries(needOnCreate)) if (!String(data[f] ?? '').trim()) fail(400, message);
    const keys = Object.keys(data);
    const r = db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => data[k]));
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(r.lastInsertRowid);
    if (afterWrite) afterWrite(row);
    res.status(201).json(row);
  });

  router.put('/:id', ...guard, (req, res) => {
    const data = clean(req.body);
    const keys = Object.keys(data);
    if (!keys.length) fail(400, 'Nada para actualizar');
    for (const f of required) if (f in data && (data[f] === null || data[f] === undefined)) fail(400, `Campo obligatorio: ${f}`);
    const r = db.prepare(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => data[k]), req.params.id);
    if (!r.changes) fail(404, 'No encontrado');
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(req.params.id);
    if (afterWrite) afterWrite(row);
    res.json(row);
  });

  router.delete('/:id', ...deleteGuard, (req, res) => {
    try {
      const r = db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(req.params.id);
      if (!r.changes) fail(404, 'No encontrado');
      audit(db, req, 'registro_borrado', `${table} #${req.params.id}`);
      if (afterDelete) afterDelete(req.params.id);
    } catch (err) {
      if (/FOREIGN KEY/i.test(err.message)) fail(409, 'No se puede borrar: tiene registros asociados. Podés desactivarlo.');
      throw err;
    }
    res.status(204).end();
  });

  return router;
}

/** Un vehículo con mantenimientos abiertos pasa a "mantenimiento"; al cerrarlos vuelve a "disponible". */
function syncVehicleMaintenance(db, vehicleId) {
  const open = db.prepare("SELECT 1 FROM maintenance WHERE vehicle_id = ? AND status = 'abierto' LIMIT 1").get(vehicleId);
  if (open) db.prepare("UPDATE vehicles SET status = 'mantenimiento' WHERE id = ? AND status = 'disponible'").run(vehicleId);
  else db.prepare("UPDATE vehicles SET status = 'disponible' WHERE id = ? AND status = 'mantenimiento'").run(vehicleId);
}

/**
 * Cuota mensual del seguro de cada auto: se carga sola como gasto del auto el día 1 de cada mes (desde que se pone la cuota).
 * Se llama al abrir Hoy y la lista de gastos; la clave por auto y mes evita repetirla.
 */
function chargeInsurance(db, today) {
  const month = String(today).slice(0, 7);
  const ins = db.prepare("INSERT OR IGNORE INTO expenses (vehicle_id, date, kind, description, amount, auto_key) VALUES (?, ?, 'seguro', ?, ?, ?)");
  for (const v of db.prepare('SELECT id, insurance_company, insurance_policy, insurance_cost FROM vehicles WHERE insurance_cost > 0').all()) {
    const what = ['Cuota del seguro', v.insurance_company, v.insurance_policy && `póliza ${v.insurance_policy}`].filter(Boolean).join(' · ');
    ins.run(v.id, `${month}-01`, what, v.insurance_cost, `seguro:${v.id}:${month}`);
  }
}

function catalogRoutes(db, { uploadsDir } = {}) {
  // Carnet y DNI del cliente: se borran con sus datos personales (también los archivos del disco).
  const dropDocuments = (id) => uploadsDir && removeCustomerDocuments(db, uploadsDir, id);
  const router = express.Router();

  /**
   * Anonimizar un cliente (pedido de baja de datos personales): se borran sus datos personales
   * pero se conservan las reservas y los importes para la contabilidad.
   */
  router.post('/customers/:id/anonymize', requireAdmin, (req, res) => {
    const c = db.prepare('SELECT id FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) fail(404, 'Cliente inexistente');
    db.prepare(
      `UPDATE customers SET full_name = ?, doc_type = NULL, doc_number = NULL, email = NULL, phone = NULL, address = NULL,
        birth_date = NULL, license_number = NULL, license_expiry = NULL, notes = NULL, license_class = NULL, work_apps = NULL,
        guarantor_name = NULL, guarantor_doc = NULL, guarantor_phone = NULL, guarantor_address = NULL, workplace = NULL, alt_contact = NULL, anonymized_at = ? WHERE id = ?`,
    ).run(`Cliente anonimizado #${c.id}`, new Date().toISOString(), c.id);
    db.prepare("UPDATE reservations SET notes = NULL, flight = NULL, holder = NULL, drivers = NULL WHERE customer_id = ?").run(c.id);
    db.prepare('DELETE FROM delivery_links WHERE reservation_id IN (SELECT id FROM reservations WHERE customer_id = ?)').run(c.id);
    dropDocuments(c.id);
    // Las solicitudes del sitio web guardan el formulario original, que también tiene sus datos.
    db.prepare(
      "UPDATE quote_inbox SET payload = '{}', message = 'Datos anonimizados' WHERE reservation_id IN (SELECT id FROM reservations WHERE customer_id = ?)",
    ).run(c.id);
    audit(db, req, 'cliente_anonimizado', `cliente #${c.id}`);
    res.json(db.prepare('SELECT * FROM customers WHERE id = ?').get(c.id));
  });

  router.use(
    '/branches',
    crud(db, { table: 'branches', fields: ['code', 'name', 'address', 'phone', 'aliases', 'active', 'pickup_from', 'late_after', 'late_pickup_from', 'express_24h', 'fee', 'fee_free_days', 'fee_by_category', 'hours', 'pickup_only'], required: ['code', 'name'], order: 'pickup_only, name', adminWrite: true }), // las sucursales de verdad van primero: son la opción que viene elegida
  );
  router.use(
    '/categories',
    crud(db, {
      table: 'categories',
      fields: ['code', 'name', 'description', 'daily_rate', 'weekly_rate', 'rate_1', 'rate_6', 'rate_10', 'weekend_rate', 'weekend_from', 'holiday_rate', 'young_rate', 'no_deposit_fee', 'fuel_charge', 'monthly_rate', 'deposit', 'km_per_day', 'km_per_period', 'rest_day_rate', 'extra_km_rate', 'seats', 'transmission', 'aliases', 'active'],
      required: ['code', 'name'],
      order: 'daily_rate',
      adminWrite: true,
    }),
  );
  router.use(
    '/extras',
    crud(db, { table: 'extras', fields: ['code', 'name', 'price', 'charge_type', 'max_price', 'aliases', 'active', 'kind', 'deductible', 'one_day_price', 'categories', 'km_free', 'delivery_zone'], required: ['name'], order: 'name', adminWrite: true }),
  );
  router.use('/seasons', (req, _res, next) => {
    const m = (req.body || {}).multiplier;
    if (['POST', 'PUT'].includes(req.method) && m !== undefined && !(Number(m) >= 1)) fail(400, 'Una temporada solo sube el precio: para bajarlo, cargá una promoción');
    next();
  });
  // La promo se carga por cantidad de días o por fechas fijas; se guarda siempre como fechas.
  router.use('/promotions', (req, _res, next) => {
    if (!['POST', 'PUT'].includes(req.method)) return next();
    const b = req.body || {};
    const start = normDate(b.start_date);
    if (Number(b.days) > 0) {
      const d = new Date(`${start}T12:00`);
      d.setDate(d.getDate() + Math.floor(Number(b.days)) - 1);
      b.end_date = fmtLocal(d).slice(0, 10);
    }
    if (!b.end_date) fail(400, 'Poné la cantidad de días o hasta qué fecha dura la promo');
    if (normDate(b.end_date) < start) fail(400, 'La promo termina antes de empezar');
    // Días mínimos: sólo en agencias con funciones en prueba; en las demás queda en 0.
    b.min_days = proOn(db) ? Math.max(0, Math.floor(Number(b.min_days) || 0)) : 0;
    const category = db.prepare('SELECT daily_rate FROM categories WHERE id = ?').get(Number(b.category_id));
    if (!category) fail(400, 'Elegí el auto de la promo');
    if (!(Number(b.promo_rate) > 0) || Number(b.promo_rate) >= category.daily_rate) fail(400, `El precio de promo tiene que ser mayor que 0 y menor que la tarifa del auto (${category.daily_rate})`);
    next();
  });
  router.use(
    '/promotions',
    crud(db, {
      table: 'promotions',
      fields: ['name', 'category_id', 'start_date', 'end_date', 'promo_rate', 'active', 'min_days'],
      required: ['name', 'category_id', 'start_date', 'end_date', 'promo_rate'],
      order: 'start_date DESC',
      adminWrite: true,
      dateFields: ['start_date', 'end_date'],
    }),
  );
  router.use(
    '/seasons',
    crud(db, {
      table: 'seasons',
      fields: ['name', 'start_date', 'end_date', 'multiplier'],
      required: ['name', 'start_date', 'end_date'],
      order: 'start_date',
      adminWrite: true,
      dateFields: ['start_date', 'end_date'],
    }),
  );
  // "Alquilado" lo manejan la entrega y la devolución de una reserva, no la ficha del auto:
  // así un auto no figura alquilado sin contrato, ni libre mientras lo tiene un cliente.
  router.use('/vehicles', (req, _res, next) => {
    const status = (req.body || {}).status;
    if (!['POST', 'PUT'].includes(req.method) || status === undefined) return next();
    const id = Number((req.path.match(/^\/(\d+)$/) || [])[1]) || null;
    const current = id ? (db.prepare('SELECT status FROM vehicles WHERE id = ?').get(id) || {}).status : null;
    const rented = id && db.prepare(`SELECT 1 FROM reservations WHERE vehicle_id = ? AND status = 'en_curso' AND ${notReceived()}`).get(id);
    if (status === 'alquilado' && current !== 'alquilado') fail(409, 'Un auto pasa a "Alquilado" solo al entregarlo desde una reserva');
    if (rented && status !== 'alquilado') fail(409, 'Este auto lo tiene un cliente: vuelve a "Disponible" al registrar la devolución');
    next();
  });
  // Traslados entre sucursales: cada cambio queda anotado para el historial del auto.
  router.put('/vehicles/:id', (req, res, next) => {
    const at = () => db.prepare('SELECT branch_id FROM vehicles WHERE id = ?').get(req.params.id);
    const before = at();
    res.on('finish', () => {
      const after = before && res.statusCode < 400 && at();
      if (after && after.branch_id !== before.branch_id)
        db.prepare('INSERT INTO vehicle_moves (vehicle_id, at, from_branch_id, to_branch_id, user_id) VALUES (?, ?, ?, ?, ?)').run(req.params.id, nowLocal(), before.branch_id, after.branch_id, req.user ? req.user.id : null);
    });
    next();
  });
  // Agentes para elegir quién vendió la cobertura: los usuarios activos que atienden (no el auxiliar ni contabilidad).
  router.get('/agents', (_req, res) => res.json(db.prepare("SELECT id, name FROM users WHERE active = 1 AND role IN ('admin', 'operador') ORDER BY name").all()));

  router.get('/vehicles/:id/moves', (req, res) =>
    res.json(
      db
        .prepare(
          `SELECT m.at, f.name AS from_name, t.name AS to_name, u.name AS user_name FROM vehicle_moves m
           LEFT JOIN branches f ON f.id = m.from_branch_id LEFT JOIN branches t ON t.id = m.to_branch_id LEFT JOIN users u ON u.id = m.user_id
           WHERE m.vehicle_id = ? ORDER BY m.id DESC`,
        )
        .all(req.params.id),
    ),
  );
  router.use(
    '/vehicles',
    crud(db, {
      table: 'vehicles',
      fields: ['plate', 'brand', 'model', 'year', 'color', 'category_id', 'branch_id', 'status', 'km', 'fuel', 'insurance_expiry', 'vtv_expiry', 'service_every_km', 'notes', 'web_inquiry', 'period_rate', 'rest_day_rate', 'rest_day_free', 'pay_every',
        'insurance_company', 'insurance_policy', 'insurance_cost', 'permit_number', 'permit_expiry', 'registration_expiry', 'service_due', 'panapass', 'panapass_number'],
      required: ['plate', 'category_id'],
      order: 'plate',
      search: ['plate', 'brand', 'model'],
      dateFields: ['insurance_expiry', 'vtv_expiry', 'permit_expiry', 'registration_expiry', 'service_due'],
      adminDelete: true,
      afterDelete: (id) => uploadsDir && removeVehicleFiles(uploadsDir, id),
      // Con su próximo movimiento (la próxima salida y, si está alquilado, cuándo vuelve) y su trabajo abierto en el taller.
      listSql: `SELECT v.*, c.name AS category_name, c.code AS category_code, b.name AS branch_name,
                  (SELECT MIN(r.pickup_at) FROM reservations r WHERE r.vehicle_id = v.id AND r.status IN ('pendiente','confirmada')) AS next_out,
                  (SELECT r.return_at FROM reservations r WHERE r.vehicle_id = v.id AND r.status = 'en_curso' AND NOT EXISTS (SELECT 1 FROM rental_periods rp WHERE rp.reservation_id = r.id) ORDER BY r.return_at LIMIT 1) AS back_at,
                  (SELECT m.kind FROM maintenance m WHERE m.vehicle_id = v.id AND m.status = 'abierto' ORDER BY m.start_date LIMIT 1) AS shop_kind,
                  (SELECT m.start_date FROM maintenance m WHERE m.vehicle_id = v.id AND m.status = 'abierto' ORDER BY m.start_date LIMIT 1) AS shop_since
                FROM vehicles v JOIN categories c ON c.id = v.category_id LEFT JOIN branches b ON b.id = v.branch_id`,
    }),
  );
  // Al editar, un dato que ya estaba guardado no se vuelve a controlar: un cliente importado con el teléfono o la licencia
  // viejos se tiene que poder completar igual. El control vale cuando se escribe un dato nuevo.
  const saved = (req, field, value) =>
    req.method === 'PUT' && String(db.prepare(`SELECT ${field} AS v FROM customers WHERE id = ?`).get(Number(req.path.slice(1)) || 0)?.v ?? '').trim() === value;
  // WhatsApp del cliente: un número de 8 a 15 dígitos, para que el voucher no se mande a un número mal cargado.
  router.use('/customers', (req, _res, next) => {
    const phone = String((req.body || {}).phone || '').trim();
    if (!['POST', 'PUT'].includes(req.method) || !phone || saved(req, 'phone', phone)) return next();
    const digits = phone.replace(/\D/g, '').length;
    if (!/^[+\d\s().-]+$/.test(phone) || digits < 8 || digits > 15) fail(400, `El WhatsApp tiene que ser un número con código de país, por ejemplo ${phoneHint(getSetting(db, 'country'))}`);
    next();
  });
  // Funciones en prueba: un cliente por documento. No se crea otro con el mismo número ni se le pone a otro cliente.
  router.use('/customers', (req, _res, next) => {
    const doc = compactDoc((req.body || {}).doc_number);
    if (!proOn(db) || !['POST', 'PUT'].includes(req.method) || !doc) return next();
    const id = Number(req.path.slice(1)) || 0;
    const same = db.prepare(`SELECT * FROM customers WHERE ${docSql('doc_number')} = ? AND anonymized_at IS NULL`).all(doc);
    // Los repetidos que ya venían cargados se pueden seguir editando sin cambiarles el documento.
    const other = same.some((c) => c.id === id) ? null : same[0];
    // Va la ficha del que ya está, para que la pantalla lo pueda ofrecer en vez de cargarlo de nuevo.
    if (other) fail(409, `Ya hay un cliente con ese documento: ${other.full_name}. Buscalo por nombre o por documento.`, { customer: other });
    next();
  });
  // Licencia vencida: no se guarda, así no queda un cliente que después no puede retirar el auto.
  router.use('/customers', (req, _res, next) => {
    const expiry = ['POST', 'PUT'].includes(req.method) ? normDate((req.body || {}).license_expiry) : null;
    if (expiry && expiry < nowLocal().slice(0, 10) && !saved(req, 'license_expiry', expiry)) fail(400, 'La licencia está vencida: cargá una vigente');
    next();
  });
  router.use(
    '/customers',
    crud(db, {
      table: 'customers',
      fields: ['full_name', 'doc_type', 'doc_number', 'email', 'phone', 'address', 'birth_date', 'license_number', 'license_expiry', 'notes', 'internal_notes',
        'license_class', 'work_apps', 'guarantor_name', 'guarantor_doc', 'guarantor_phone', 'guarantor_address', 'workplace', 'alt_contact', 'blocked_reason'],
      required: ['full_name'],
      order: 'full_name',
      search: ['full_name', 'doc_number', 'email', 'phone'],
      compact: ['doc_number'],
      dateFields: ['birth_date', 'license_expiry'],
      adminDelete: true,
      afterDelete: dropDocuments,
    }),
  );
  router.use(
    '/maintenance',
    crud(db, {
      table: 'maintenance',
      fields: ['vehicle_id', 'kind', 'description', 'start_date', 'end_date', 'km', 'cost', 'status'],
      required: ['vehicle_id'],
      // Sin justificación no se manda un auto al taller.
      needOnCreate: { description: 'Escribí la justificación: por qué va al taller' },
      order: 'start_date DESC',
      search: ['plate', 'description'],
      dateFields: ['start_date', 'end_date'],
      listSql: `SELECT m.*, v.plate, v.brand, v.model FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id`,
      afterWrite: (m) => syncVehicleMaintenance(db, m.vehicle_id),
      adminDelete: true,
    }),
  );
  // Gastos de cada auto (taller, repuestos, combustible, seguro…): entran en las ganancias y gastos del mes.
  router.get('/expenses', (req, res, next) => {
    chargeInsurance(db, nowLocal().slice(0, 10));
    if (req.query.format !== 'csv') return next();
    // Planilla para Excel: los gastos de un mes (?month=2026-11) o todos, con el total al final.
    const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : null;
    const rows = db
      .prepare(`SELECT e.date, e.kind, e.description, e.amount, v.plate FROM expenses e LEFT JOIN vehicles v ON v.id = e.vehicle_id ${month ? 'WHERE substr(e.date, 1, 7) = ?' : ''} ORDER BY e.date, e.id`)
      .all(...(month ? [month] : []));
    const sep = req.query.sep === ';' ? ';' : ',';
    // Con ';' la compu usa coma decimal: el importe va con coma para que Excel lo lea como número.
    const num = (n) => (sep === ';' ? Number(n || 0).toFixed(2).replace('.', ',') : Math.round(Number(n || 0) * 100) / 100);
    res.type('text/csv').send(
      toCsv(
        ['Fecha', 'Auto', 'Tipo', 'Detalle', 'Importe'],
        [...rows.map((e) => [dmy(e.date), e.plate || 'General', EXPENSE_KINDS[e.kind] || e.kind || '', e.description || '', num(e.amount)]), ['', '', '', 'Total', num(rows.reduce((a, e) => a + Number(e.amount || 0), 0))]],
        sep,
      ),
    );
  });
  router.use(
    '/expenses',
    crud(db, {
      table: 'expenses',
      fields: ['vehicle_id', 'date', 'kind', 'description', 'amount'],
      required: ['date', 'amount'],
      order: 'date DESC, id DESC',
      search: ['plate', 'description', 'kind'],
      dateFields: ['date'],
      listSql: `SELECT e.*, v.plate, v.brand, v.model FROM expenses e LEFT JOIN vehicles v ON v.id = e.vehicle_id`,
      adminDelete: true,
    }),
  );

  return router;
}

module.exports = { catalogRoutes, crud, chargeInsurance, EXPENSE_KINDS };
