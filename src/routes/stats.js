'use strict';

const express = require('express');
const { requireAdmin } = require('../auth');
const { normDate, toAgency, nowLocal, toCsv, dmy } = require('../util');
const { cashRows, stampRange } = require('../cash');
const { chargeInsurance, EXPENSE_KINDS } = require('./catalog');

/**
 * Estadísticas de la agencia en un período (por fecha de retiro): qué autos y categorías se piden más,
 * cuánto se usa la flota, qué seguros y adicionales se llevan, de dónde vienen las reservas, daños y taller.
 * Sólo administradores: muestra lo cobrado, lo que falta cobrar y el resultado (cobrado menos taller).
 */
// La reserva de un cubre (turnos.js) es parte de lo que ya vale el alquiler del titular: no cuenta como otro alquiler.
const NOT_COVER = "r.source <> 'cubre'";
const ACTIVE = `r.status NOT IN ('cancelada','no_show') AND ${NOT_COVER}`;
// Lo cobrado de una reserva: pagos menos devoluciones de dinero (la garantía no es ingreso).
const PAID = `(SELECT COALESCE(SUM(CASE WHEN p.kind = 'pago' THEN p.amount WHEN p.kind = 'devolucion' THEN -p.amount ELSE 0 END), 0)
  FROM payments p WHERE p.reservation_id = r.id)`;
const pad2 = (n) => String(n).padStart(2, '0');

function statsRoutes(db) {
  const router = express.Router();
  // Las ven el administrador y contabilidad.
  const canSee = (req, res, next) => (req.user && req.user.role === 'contable' ? next() : requireAdmin(req, res, next));
  router.get('/stats', canSee, (req, res) => res.json(computeStats(db, req.query)));
  // Planilla para Excel: cada movimiento de plata del período, por la fecha en que se movió.
  router.get('/stats/movements', canSee, (req, res) => {
    const { from, to } = periodOf(req.query);
    const rows = moneyMovements(db, from, to);
    const sep = req.query.sep === ';' ? ';' : ',';
    // Con ';' la compu usa coma decimal: el importe va con coma para que Excel lo lea como número.
    const num = (n) => (sep === ';' ? Number(n).toFixed(2).replace('.', ',') : Math.round(Number(n) * 100) / 100);
    const sum = (f) => rows.filter(f).reduce((a, m) => a + Math.abs(m.amount), 0);
    const inSum = sum((m) => m.amount > 0);
    const outSum = sum((m) => m.amount < 0);
    res.type('text/csv').send(
      toCsv(
        ['Fecha', 'Movimiento', 'Detalle', 'Auto', 'Forma de pago', 'Entra', 'Sale'],
        [
          ...rows.map((m) => [dmy(m.date), m.label, m.detail, m.plate || '', m.method || '', m.amount > 0 ? num(m.amount) : '', m.amount < 0 ? num(-m.amount) : '']),
          ['', '', '', '', 'Totales', num(inSum), num(outSum)],
          ['', '', '', '', 'Resultado', num(inSum - outSum), ''],
        ],
        sep,
      ),
    );
  });
  return router;
}

/** El período pedido; sin fechas, el mes en curso (un período cerrado, sin mezclar lo pasado con lo que viene). */
function periodOf(query = {}) {
  const now = toAgency(new Date());
  return {
    from: normDate(query.from) || `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`,
    to: normDate(query.to) || `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate())}`,
  };
}

const PAYMENT_LABELS = { pago: 'Cobro', devolucion: 'Devolución', garantia: 'Garantía', devolucion_garantia: 'Devolución de garantía', recargo: 'Recargo' };

/**
 * Los movimientos de plata de un período, por fecha: lo que entró y salió por las reservas (la misma regla que la caja:
 * la garantía sólo en efectivo), los gastos de los autos y el taller (por fecha de entrada). `amount` positivo entra, negativo sale.
 */
function moneyMovements(db, from, to) {
  chargeInsurance(db, nowLocal().slice(0, 10)); // el seguro del mes se carga solo como gasto: que no falte si nadie abrió Gastos
  return [
    ...cashRows(db, from, to).map((p) => ({ date: p.at.slice(0, 10), label: PAYMENT_LABELS[p.kind] || p.kind, detail: [p.code, p.customer_name].filter(Boolean).join(' · '), plate: p.plate, method: p.method, amount: p.amount })),
    ...db
      .prepare('SELECT e.date, e.kind, e.description, e.amount, v.plate FROM expenses e LEFT JOIN vehicles v ON v.id = e.vehicle_id WHERE e.date BETWEEN ? AND ? AND e.amount <> 0 ORDER BY e.id')
      .all(from, to)
      .map((e) => ({ date: e.date, label: `Gasto · ${EXPENSE_KINDS[e.kind] || e.kind || 'Otro'}`, detail: e.description || '', plate: e.plate || 'General', amount: -e.amount })),
    ...db
      .prepare('SELECT m.start_date, m.kind, m.description, m.cost, v.plate FROM maintenance m LEFT JOIN vehicles v ON v.id = m.vehicle_id WHERE m.start_date BETWEEN ? AND ? AND m.cost <> 0 ORDER BY m.id')
      .all(from, to)
      .map((m) => ({ date: m.start_date, label: 'Taller', detail: m.description || m.kind || '', plate: m.plate, amount: -m.cost })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** Las estadísticas de una base: cada agencia ve las suyas y el dueño de Floty, las de cada agencia. */
function computeStats(db, query = {}) {
  const { from, to } = periodOf(query);
  chargeInsurance(db, nowLocal().slice(0, 10)); // el seguro del mes, antes de sumar los gastos (igual que en la planilla de movimientos)
  const periodDays = Math.max(1, Math.round((new Date(`${to}T12:00`) - new Date(`${from}T12:00`)) / 86400000) + 1);
  const inPeriod = 'substr(r.pickup_at, 1, 10) BETWEEN ? AND ?';
  const all = (sql, ...p) => db.prepare(sql).all(from, to, ...p);
  const one = (sql) => db.prepare(sql).get(from, to);

  const totals = one(`SELECT COUNT(*) AS requested,
      SUM(CASE WHEN ${ACTIVE} THEN 1 ELSE 0 END) AS rentals,
      SUM(CASE WHEN r.status IN ('cancelada','no_show') THEN 1 ELSE 0 END) AS cancelled,
      COALESCE(SUM(CASE WHEN ${ACTIVE} THEN COALESCE(c.final_total, r.total) ELSE 0 END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN ${ACTIVE} AND r.status IN ('pendiente','confirmada') THEN r.total ELSE 0 END), 0) AS booked_ahead,
      COALESCE(SUM(${PAID}), 0) AS collected,
      COALESCE(SUM(CASE WHEN ${ACTIVE} THEN r.days ELSE 0 END), 0) AS days
    FROM reservations r LEFT JOIN contracts c ON c.reservation_id = r.id WHERE ${inPeriod}`);
  // Taller del período (por fecha de entrada): lo que se resta para ver el resultado.
  const shopTotal = db.prepare('SELECT COALESCE(SUM(cost), 0) AS cost FROM maintenance WHERE start_date BETWEEN ? AND ?').get(from, to).cost;
  // Otros gastos cargados aparte (repuestos, combustible, seguro…), por fecha: también se restan.
  const expenseTotal = db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM expenses WHERE date BETWEEN ? AND ?').get(from, to).n;
  const vehicleExpenses = db.prepare('SELECT COALESCE(SUM(amount), 0) AS n FROM expenses WHERE vehicle_id = ? AND date BETWEEN ? AND ?');

  const categoryShop = db.prepare(
    'SELECT COALESCE(SUM(m.cost), 0) AS cost FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id WHERE v.category_id = ? AND m.start_date BETWEEN ? AND ?',
  );
  // Demanda por categoría, con la ocupación: días alquilados sobre los días que tenía la flota de esa categoría.
  const categories = all(
    `SELECT cat.id, cat.code, cat.name,
       COUNT(r.id) AS requested,
       SUM(CASE WHEN ${ACTIVE} THEN 1 ELSE 0 END) AS rentals,
       COALESCE(SUM(CASE WHEN ${ACTIVE} THEN r.days ELSE 0 END), 0) AS days,
       COALESCE(SUM(CASE WHEN ${ACTIVE} THEN r.total ELSE 0 END), 0) AS revenue,
       COALESCE(SUM(CASE WHEN r.id IS NOT NULL THEN ${PAID} ELSE 0 END), 0) AS collected,
       (SELECT COUNT(*) FROM vehicles v WHERE v.category_id = cat.id) AS fleet
     FROM categories cat LEFT JOIN reservations r ON r.category_id = cat.id AND ${inPeriod}
     GROUP BY cat.id`,
  )
    .map((c) => {
      const shop_cost = categoryShop.get(c.id, from, to).cost;
      return { ...c, shop_cost, net: c.collected - shop_cost, occupancy: c.fleet ? Math.min(100, Math.round((c.days / (c.fleet * periodDays)) * 100)) : null };
    })
    // Primero las que más dejan (resultado), no las que más se alquilan.
    .sort((a, b) => b.net - a.net || b.requested - a.requested || a.code.localeCompare(b.code));

  // Ganancias por sucursal: lo cobrado de las reservas que se retiran ahí, menos el taller y los gastos de los autos de esa sucursal.
  // "Sin sucursal" junta las entregas en hotel y los autos sin sucursal. Los gastos sin auto no son de ninguna sucursal.
  const branchCosts = db.prepare(
    `SELECT (SELECT COALESCE(SUM(m.cost), 0) FROM maintenance m JOIN vehicles v ON v.id = m.vehicle_id WHERE v.branch_id IS ? AND m.start_date BETWEEN ? AND ?)
          + (SELECT COALESCE(SUM(e.amount), 0) FROM expenses e JOIN vehicles v ON v.id = e.vehicle_id WHERE v.branch_id IS ? AND e.date BETWEEN ? AND ?) AS n`,
  );
  const branches = all(
    `SELECT b.id, b.name, COALESCE(SUM(CASE WHEN ${ACTIVE} THEN 1 ELSE 0 END), 0) AS rentals, COALESCE(SUM(CASE WHEN r.id IS NOT NULL THEN ${PAID} ELSE 0 END), 0) AS collected
     FROM (SELECT id, name FROM branches UNION ALL SELECT NULL, NULL) b
     LEFT JOIN reservations r ON r.pickup_branch_id IS b.id AND ${inPeriod}
     GROUP BY b.id`,
  )
    .map((b) => {
      const costs = branchCosts.get(b.id, from, to, b.id, from, to).n;
      return { ...b, costs, net: b.collected - costs };
    })
    .filter((b) => b.id || b.rentals || b.collected || b.costs)
    .sort((a, b) => b.net - a.net);

  const shopCost = db.prepare('SELECT COALESCE(SUM(cost), 0) AS cost FROM maintenance WHERE vehicle_id = ? AND start_date BETWEEN ? AND ?');
  // Modelos más pedidos (marca y modelo del auto asignado) y cada auto con lo que rindió.
  const models = all(
    `SELECT v.brand, v.model, COUNT(*) AS rentals, SUM(r.days) AS days, SUM(r.total) AS revenue
     FROM reservations r JOIN vehicles v ON v.id = r.vehicle_id WHERE ${inPeriod} AND ${ACTIVE}
     GROUP BY v.brand, v.model ORDER BY revenue DESC, rentals DESC LIMIT 10`,
  );
  const vehicles = all(
    `SELECT v.id, v.plate, v.brand, v.model, cat.code AS category_code,
       COUNT(CASE WHEN ${NOT_COVER} THEN 1 END) AS rentals, COALESCE(SUM(CASE WHEN ${NOT_COVER} THEN r.days END), 0) AS days, COALESCE(SUM(CASE WHEN ${NOT_COVER} THEN r.total END), 0) AS revenue,
       COALESCE(SUM(CASE WHEN r.id IS NOT NULL THEN ${PAID} ELSE 0 END), 0) AS collected
     FROM vehicles v JOIN categories cat ON cat.id = v.category_id
     LEFT JOIN reservations r ON r.vehicle_id = v.id AND ${inPeriod} AND r.status NOT IN ('cancelada','no_show')
     GROUP BY v.id`,
  )
    .map((v) => {
      const shop_cost = shopCost.get(v.id, from, to).cost;
      const expenses = vehicleExpenses.get(v.id, from, to).n;
      return { ...v, shop_cost, expenses, costs: shop_cost + expenses, net: v.collected - shop_cost - expenses, occupancy: Math.min(100, Math.round((v.days / periodDays) * 100)) };
    })
    .sort((a, b) => b.net - a.net || a.plate.localeCompare(b.plate));

  // Seguros y adicionales que se llevan (en reservas que se concretaron o están por concretarse).
  const addons = all(
    `SELECT e.name, e.kind, e.deductible, COUNT(*) AS times
     FROM reservation_extras re JOIN extras e ON e.id = re.extra_id JOIN reservations r ON r.id = re.reservation_id
     WHERE ${inPeriod} AND ${ACTIVE} GROUP BY e.id ORDER BY times DESC`,
  );
  const withInsurance = one(
    `SELECT COUNT(DISTINCT r.id) AS n FROM reservations r JOIN reservation_extras re ON re.reservation_id = r.id
     JOIN extras e ON e.id = re.extra_id AND e.kind = 'seguro' WHERE ${inPeriod} AND ${ACTIVE}`,
  ).n;

  const sources = all(
    `SELECT r.source, COUNT(*) AS requested, SUM(CASE WHEN ${ACTIVE} THEN 1 ELSE 0 END) AS rentals,
       COALESCE(SUM(CASE WHEN ${ACTIVE} THEN r.total ELSE 0 END), 0) AS revenue
     FROM reservations r WHERE ${inPeriod} GROUP BY r.source ORDER BY requested DESC`,
  );

  // Daños: devoluciones con cargo por daños o con daños anotados.
  const damages = all(
    `SELECT r.code, r.id, v.plate, v.brand, v.model, c.in_at, c.charges, c.damages
     FROM contracts c JOIN reservations r ON r.id = c.reservation_id LEFT JOIN vehicles v ON v.id = r.vehicle_id
     WHERE ${inPeriod} AND c.in_at IS NOT NULL`,
  )
    .map((c) => {
      const charges = c.charges ? JSON.parse(c.charges) : { lines: [] };
      const amount = (charges.lines || []).filter((l) => l.concept === 'Daños').reduce((a, l) => a + l.amount, 0);
      const noted = ((c.damages ? JSON.parse(c.damages) : {}).in || []).length;
      return { id: c.id, code: c.code, plate: c.plate, vehicle: [c.brand, c.model].filter(Boolean).join(' '), at: c.in_at, amount, noted };
    })
    .filter((d) => d.amount > 0 || d.noted > 0);

  const shop = db
    .prepare(
      `SELECT m.kind, COUNT(*) AS jobs, COALESCE(SUM(m.cost), 0) AS cost FROM maintenance m
       WHERE m.start_date BETWEEN ? AND ? GROUP BY m.kind ORDER BY cost DESC`,
    )
    .all(from, to);
  const expenses = db.prepare('SELECT kind, COUNT(*) AS n, SUM(amount) AS amount FROM expenses WHERE date BETWEEN ? AND ? GROUP BY kind ORDER BY amount DESC').all(from, to);
  // Caja del período: lo cobrado según la fecha del pago (no la del retiro), menos taller y gastos.
  // Es la cuenta que sirve para alquileres largos a choferes, que pagan todas las semanas.
  const income = db
    .prepare("SELECT COALESCE(SUM(CASE WHEN kind = 'pago' THEN amount WHEN kind = 'devolucion' THEN -amount ELSE 0 END), 0) AS n FROM payments WHERE created_at >= ? AND created_at < ?")
    .get(...stampRange(from, to)).n; // el día se corta con el reloj de la agencia, como en la caja

  return {
    from,
    to,
    period_days: periodDays,
    totals: {
      ...totals,
      to_collect: Math.max(0, totals.revenue - totals.collected),
      shop_cost: shopTotal,
      expenses: expenseTotal,
      net: totals.collected - shopTotal - expenseTotal,
      avg_ticket: totals.rentals ? Math.round(totals.revenue / totals.rentals) : 0,
      avg_days: totals.rentals ? Math.round((totals.days / totals.rentals) * 10) / 10 : 0,
      with_insurance: withInsurance,
    },
    categories,
    branches,
    models,
    vehicles,
    insurance: addons.filter((a) => a.kind === 'seguro'),
    extras: addons.filter((a) => a.kind !== 'seguro'),
    sources,
    damages,
    shop,
    expenses,
    cash: { income, shop_cost: shopTotal, expenses: expenseTotal, net: income - shopTotal - expenseTotal },
  };
}

module.exports = { statsRoutes, computeStats };
