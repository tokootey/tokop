'use strict';

const { getSettings } = require('./db');
const { nowLocal } = require('./util');
const R = require('./reservations');
const choferes = require('./choferes');
const P = require('./payproofs');
const whatsapp = require('./whatsapp');

/**
 * Modo choferes con el WhatsApp de la agencia conectado (ajuste paylink_auto):
 * - todos los días, a la hora del turno de cada chofer, le sale solo el link de pagos con lo que debe;
 * - cuando la agencia registra un pago suyo, le llega el saldo que le queda.
 * Lo corre el servidor cada 10 minutos, junto con los recordatorios.
 */
const WINDOW_MIN = 120; // pasada la hora, se manda dentro de estas 2 horas (si el servidor estuvo apagado más, ese día no sale)
const DEFAULT_TIME = { manana: '19:30', noche: '10:00' };

const timeOf = (s, shift) => {
  const key = shift === 'noche' ? 'noche' : 'manana'; // sin turno, a la hora del de la mañana
  return /^\d{2}:\d{2}$/.test(s[`paylink_time_${key}`] || '') ? s[`paylink_time_${key}`] : DEFAULT_TIME[key];
};
const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

const money = (s, n) => {
  try {
    return new Intl.NumberFormat(s.locale || 'es-AR', { style: 'currency', currency: s.currency || 'ARS', maximumFractionDigits: 2 }).format(n);
  } catch {
    return `${s.currency || ''} ${Number(n).toFixed(2)}`.trim();
  }
};

const { dueToday } = P;

/** Las líneas de saldo de los dos mensajes. */
function balanceLines(r, s, now) {
  const at = choferes.chargeClock(s, now, r);
  const today = dueToday(r, now, at);
  if (r.balance.pending < -0.005) return [`Estás al día y tenés saldo a favor: ${money(s, -r.balance.pending)}.`];
  if (r.balance.pending <= 0.005) return ['Estás al día. ¡Gracias!'];
  // Con km de más, multas o cuotas, el detalle de lo que debe; si es solo alquiler, no hace falta.
  const parts = today > 0.005 ? P.breakdown(r, now, at) : [];
  const detail = parts.length > 1 || parts.some((g) => g.key !== 'alquiler') ? parts.map((g) => `• ${g.label}${g.km ? ` (${g.km} km)` : ''}: ${money(s, g.amount)}`) : [];
  return [
    today > 0.005 ? `Debés hasta hoy: ${money(s, today)}.` : 'Hasta hoy estás al día.',
    ...detail,
    r.balance.pending > today + 0.005 ? `Con lo que falta de la semana: ${money(s, r.balance.pending)}.` : null,
    ...P.plansOf(r).map((p) => `Plan de pagos (${p.description}): vas ${p.charged} de ${p.installments} cuotas de ${money(s, p.each)}.`),
  ].filter(Boolean);
}

const linkUrl = (address, slug, token) => `${address}/pagos/${token}${slug ? `?empresa=${encodeURIComponent(slug)}` : ''}`;

const firstName = (r) => String(r.customer_name || '').split(' ')[0];
const linkLines = (r, s, url, now) => [...balanceLines(r, s, now), `Pagá y subí el comprobante acá: ${url}`];

function linkText(r, s, url, now) {
  return [`Hola ${firstName(r)}!`, ...linkLines(r, s, url, now), s.company_name || null].filter(Boolean).join('\n');
}

const log = (db, id, action, detail) => db.prepare('INSERT INTO reservation_log (reservation_id, action, detail) VALUES (?, ?, ?)').run(id, action, detail || null);

/**
 * Lo corre el servidor. `address` es la dirección de la agencia (https://…) y `slug` va en ?empresa= si no tiene dominio propio.
 * Una vez por día por alquiler, y solo si debe algo hasta hoy. Si falla, queda en el historial de la reserva y no se reintenta ese día.
 */
async function sendDue(db, { address, slug } = {}, now = nowLocal()) {
  const s = getSettings(db);
  if (s.paylink_auto !== '1' || !choferes.isChoferes(s) || !whatsapp.configured(s) || !address) return 0;
  const day = now.slice(0, 10);
  const nowMin = minutes(now.slice(11, 16));
  const rows = db
    .prepare("SELECT r.id, r.shift FROM reservations r JOIN customers c ON c.id = r.customer_id WHERE r.status = 'en_curso' AND c.phone IS NOT NULL AND c.phone <> '' AND (r.paylink_sent_on IS NULL OR r.paylink_sent_on < ?)")
    .all(day);
  let sent = 0;
  for (const row of rows) {
    const from = minutes(timeOf(s, row.shift));
    if (nowMin < from || nowMin >= from + WINDOW_MIN) continue;
    const at = choferes.chargeClock(s, now, row);
    choferes.renew(db, row.id, at);
    const r = R.getReservation(db, row.id);
    if (dueToday(r, now, at) <= 0.005) continue;
    db.prepare('UPDATE reservations SET paylink_sent_on = ? WHERE id = ?').run(day, r.id);
    try {
      const url = linkUrl(address, slug, P.link(db, r.id).pay_token);
      await whatsapp.send(db, r.customer_phone, linkText(r, s, url, now), [firstName(r), linkLines(r, s, url, now).join('\n')], r.id);
      log(db, r.id, 'link_pagos_enviado', `Automático: debe ${dueToday(r, now, at)}`);
      sent += 1;
    } catch (e) {
      log(db, r.id, 'link_pagos_fallido', e.message);
    }
  }
  return sent;
}

/** Después de registrar un pago del chofer: le avisa lo que le queda. No frena el pago si WhatsApp falla. */
async function afterPayment(db, id, amount, now = nowLocal()) {
  const s = getSettings(db);
  if (s.paylink_auto !== '1' || !choferes.isChoferes(s) || !whatsapp.configured(s)) return false;
  const r = R.getReservation(db, id);
  if (!r || r.status !== 'en_curso' || !r.customer_phone) return false;
  const lines = [`Recibimos tu pago de ${money(s, amount)}.`, ...balanceLines(r, s, now)];
  const text = [`Hola ${firstName(r)}! ${lines[0]}`, ...lines.slice(1), s.company_name || null].filter(Boolean).join('\n');
  try {
    await whatsapp.send(db, r.customer_phone, text, [firstName(r), lines.join('\n')], r.id);
    log(db, r.id, 'saldo_enviado', `Después del pago de ${amount}`);
    return true;
  } catch (e) {
    log(db, r.id, 'saldo_fallido', e.message);
    return false;
  }
}

module.exports = { DEFAULT_TIME, timeOf, dueToday, linkText, sendDue, afterPayment };
