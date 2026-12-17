'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { getSetting } = require('./db');
const { fail } = require('./util');

/**
 * Entrega y devolución en un hotel: el auto se lleva al hotel del cliente.
 * Los datos los carga la agencia, o el cliente con un link propio de la reserva (/hotel/<código>).
 * Se guardan como JSON en reservations.hotel; el lugar se muestra como "Hotel: <nombre>" en todas las pantallas ("Domicilio: <nombre>" con el ajuste chat_home).
 */
const TEXT_MAX = { name: 120, address: 200, room: 30, contact: 80, notes: 500, zone: 80 };

/** Normaliza lo que viene del formulario. null = no hay entrega ni devolución en hotel. */
function normalizeHotel(h) {
  if (!h || typeof h !== 'object') return null;
  const flag = (v) => v === true || v === 1 || v === '1' || v === 'on';
  const out = { deliver: flag(h.deliver) ? 1 : 0, return: flag(h.return) ? 1 : 0 };
  if (!out.deliver && !out.return) return null;
  for (const [k, max] of Object.entries(TEXT_MAX)) out[k] = String(h[k] ?? '').trim().slice(0, max);
  out.label = (out.name ? `${out.name}${out.room ? ` · hab. ${out.room}` : ''}` : 'a confirmar') + (out.zone ? ` (${out.zone})` : '');
  return out;
}

/** Adicional "Entrega en hotel" (código HOTEL) si está activo y tiene precio; si no, la entrega en hotel no cobra extra. */
const hotelExtra = (db) => db.prepare("SELECT * FROM extras WHERE code = 'HOTEL' AND active = 1 AND price > 0").get() || null;

/** Lugares de la entrega a domicilio con precio propio: los recargos que tienen cargado delivery_zone. El mismo lugar puede tener uno por grupo de categorías. */
const zoneExtras = (db) =>
  db
    .prepare("SELECT id, name, price, categories, delivery_zone AS zone FROM extras WHERE active = 1 AND kind = 'recargo' AND TRIM(COALESCE(delivery_zone, '')) <> '' ORDER BY delivery_zone, id")
    .all()
    .map((x) => ({ ...x, zone: x.zone.trim(), categories: String(x.categories || '').toUpperCase().split(',').map((c) => c.trim()).filter(Boolean) }));

/** El recargo de ese lugar para esa categoría (por código); null si no hay. */
const zoneExtra = (db, zone, code) => (zone && zoneExtras(db).find((x) => x.zone === zone && (!x.categories.length || x.categories.includes(String(code).toUpperCase())))) || null;

/**
 * Los adicionales de la reserva con el costo de la entrega puesto o sacado según corresponda.
 * Con un lugar elegido (hotel.zone) va su recargo en vez del general. `before` es el lugar que tenía la reserva: se saca su recargo.
 */
function withHotelExtra(db, extras, hotel, code, before) {
  const general = hotelExtra(db);
  const ex = (hotel && zoneExtra(db, hotel.zone, code)) || general;
  const old = new Set([general && general.id, ...(before ? zoneExtras(db).filter((x) => x.zone === before).map((x) => x.id) : [])]);
  const list = (extras || []).map((e) => ({ extra_id: Number(e.extra_id), quantity: e.quantity || 1 }));
  if (!ex) return list.filter((e) => !old.has(e.extra_id));
  const rest = list.filter((e) => !old.has(e.extra_id) && e.extra_id !== ex.id);
  return hotel ? [...rest, { extra_id: ex.id, quantity: 1 }] : rest;
}

/** Falta lo básico para llevar el auto: el nombre y la dirección del hotel. */
const hotelMissing = (h) => Boolean(h && (!h.name || !h.address));

/** SQL del lugar de retiro o devolución: el hotel si corresponde, si no la sucursal. */
const placeSql = (flag, branch) => `CASE WHEN json_extract(r.hotel, '$.${flag}') = 1 THEN CASE WHEN EXISTS (SELECT 1 FROM settings WHERE key = 'chat_home' AND value = '1') THEN 'Domicilio: ' ELSE 'Hotel: ' END || json_extract(r.hotel, '$.label') ELSE ${branch}.name END`;

/** Guarda los datos del hotel; la primera vez crea el código del link para el cliente. */
function saveHotel(db, id, input, userId, log) {
  const r = db.prepare('SELECT hotel, hotel_token FROM reservations WHERE id = ?').get(id);
  // El lugar sólo lo cambia quien lo manda: los formularios que no lo tienen no lo borran.
  const h = normalizeHotel(input && input.zone === undefined && r.hotel ? { ...input, zone: JSON.parse(r.hotel).zone } : input);
  const token = h && !r.hotel_token ? crypto.randomBytes(18).toString('base64url') : r.hotel_token;
  db.prepare('UPDATE reservations SET hotel = ?, hotel_token = ? WHERE id = ?').run(h ? JSON.stringify(h) : null, token, id);
  if (log) log(db, id, userId, 'hotel', h ? { hotel: h.label, entrega: Boolean(h.deliver), devolucion: Boolean(h.return) } : 'sin hotel');
  return h;
}

/** Página del cliente: ver y completar los datos del hotel de su reserva. Sin usuario: el código del link es la llave. */
function hotelRoutes(db, log) {
  const router = express.Router();
  const find = (token) => {
    const r = db
      .prepare(
        `SELECT r.id, r.code, r.status, r.pickup_at, r.return_at, r.hotel, r.pricing, c.full_name AS customer_name
         FROM reservations r JOIN customers c ON c.id = r.customer_id WHERE r.hotel_token = ?`,
      )
      .get(String(token || ''));
    if (!r || !r.hotel || !['pendiente', 'confirmada', 'en_curso'].includes(r.status)) fail(404, 'Este link ya no está disponible');
    return { ...r, hotel: JSON.parse(r.hotel) };
  };
  router.get('/:token', (req, res) => {
    const r = find(req.params.token);
    const ex = db.prepare("SELECT id FROM extras WHERE code = 'HOTEL'").get();
    const fees = new Set([ex && ex.id, ...zoneExtras(db).filter((x) => x.zone === r.hotel.zone).map((x) => x.id)]);
    const line = (JSON.parse(r.pricing || '{}').extras || []).find((x) => fees.has(x.extra_id));
    res.json({
      company: getSetting(db, 'company_name') || '',
      code: r.code,
      fee: line ? line.amount : 0, // costo de la entrega en hotel, ya incluido en el total de la reserva
      first_name: String(r.customer_name || '').split(' ')[0],
      pickup_at: r.pickup_at,
      return_at: r.return_at,
      hotel: r.hotel,
    });
  });
  router.post('/:token', (req, res) => {
    const r = find(req.params.token);
    const b = req.body || {};
    if (!String(b.name || '').trim() || !String(b.address || '').trim()) fail(400, 'Poné el nombre y la dirección del hotel');
    // El cliente completa los datos; si la entrega o la devolución son en el hotel lo decide la agencia.
    const h = saveHotel(db, r.id, { ...b, zone: r.hotel.zone, deliver: r.hotel.deliver, return: r.hotel.return }, null, null);
    log(db, r.id, null, 'hotel_completado_por_cliente', { hotel: h.label });
    res.json({ ok: true, hotel: h });
  });
  return router;
}

module.exports = { normalizeHotel, hotelMissing, placeSql, saveHotel, hotelRoutes, hotelExtra, zoneExtras, zoneExtra, withHotelExtra };
