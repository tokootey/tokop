'use strict';

const { parseLocal, toAgency, round2 } = require('./util');

/**
 * Política de devolución de dinero al cancelar (cada empresa la configura en Ajustes):
 *   - cancela con `refund_full_hours` horas o más antes del retiro → 100 % de lo pagado;
 *   - con `refund_partial_hours` horas o más → `refund_partial_pct` %;
 *   - con menos, o si no se presenta → nada.
 * Sólo calcula y deja registrado cuánto corresponde: no mueve plata. La garantía (depósito) va aparte y se devuelve entera.
 */
const DEFAULTS = { full: 72, partial: 24, pct: 50 };

function policyOf(s) {
  const num = (v, d) => (v === '' || v === null || v === undefined || !Number.isFinite(Number(v)) ? d : Number(v));
  const full = Math.max(0, num(s.refund_full_hours, DEFAULTS.full));
  return {
    full,
    partial: Math.min(full, Math.max(0, num(s.refund_partial_hours, DEFAULTS.partial))),
    pct: Math.min(100, Math.max(0, num(s.refund_partial_pct, DEFAULTS.pct))),
  };
}

/**
 * Cuánto corresponde devolver de una reserva (con su balance) si se cancela en `at`.
 * `reason`: 'cancelada' o 'no_show' (si no se presentó, no hay devolución).
 */
function refundFor(r, settings, at = new Date(), reason = 'cancelada') {
  const p = policyOf(settings);
  // Se compara con las horas exactas: redondeadas, 71 h 58 min pasaban por 72 h.
  const exact = (parseLocal(r.pickup_at) - toAgency(at)) / 3600000;
  const hours = Math.round(exact * 10) / 10;
  const pct = reason === 'no_show' ? 0 : exact >= p.full ? 100 : exact >= p.partial ? p.pct : 0;
  const paid = Math.max(0, (r.balance && r.balance.paid) || 0);
  // Otra forma de cobrar la cancelación (la prende la agencia): con menos de esas horas se paga 1 día de alquiler; con más, nada.
  const dayHours = Number(settings.cancel_day_fee_hours) || 0;
  if (dayHours > 0 && reason !== 'no_show') {
    const late = exact < dayHours;
    const amount = late ? Math.round(Math.max(0, paid - (Number(r.total) || 0) / Math.max(1, Number(r.days) || 1)) * 100) / 100 : paid;
    return { hours_before: hours, percent: paid ? Math.round((amount / paid) * 100) : 100, paid, amount, rule: late ? `menos de ${dayHours} h antes: se cobra 1 día de alquiler` : `${dayHours} h o más antes` };
  }
  return {
    hours_before: hours,
    percent: pct,
    paid,
    amount: round2((paid * pct) / 100),
    rule: reason === 'no_show' ? 'no se presentó' : exact >= p.full ? `${p.full} h o más antes` : exact >= p.partial ? `entre ${p.full} y ${p.partial} h antes` : `menos de ${p.partial} h antes`,
  };
}

module.exports = { refundFor, policyOf };
