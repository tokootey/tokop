'use strict';

const { getSettings } = require('./db');
const { fail } = require('./util');
const R = require('./reservations');

/**
 * Pasarela NeoPayment (la usan Metrobank y otros bancos): el banco arma el link de pago de cada reserva
 * y avisa cuando el cliente pagó. La tarjeta se carga en la página del banco: por acá no pasa ningún dato suyo.
 * Sin estos tres datos, el link de pago es el fijo de siempre (payment_link_url).
 */
const configured = (s) => Boolean(s.neo_host && s.neo_client_id && s.neo_client_secret);

const tokens = new Map(); // host|client_id → { token, until }: el banco los da por una hora
const cents = (n) => Math.round(Number(n) * 100);
const SLUG = /^[A-Za-z0-9]{6,40}$/;

async function call(s, method, path, body, auth = true, again = true) {
  let res;
  try {
    res = await fetch(String(s.neo_host).replace(/\/+$/, '') + path, {
      method,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'Floty/1.0', ...(auth ? { Authorization: `Bearer ${await token(s)}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(4500), // el aviso del banco espera 10 segundos: token + consulta tienen que entrar
    });
  } catch (e) {
    if (e.status) throw e;
    fail(502, 'No se pudo conectar con el banco. Probá de nuevo en un rato.');
  }
  // El banco dio de baja el token antes de su hora: se pide otro, una sola vez.
  if (res.status === 401 && auth && again) {
    tokens.delete(`${s.neo_host}|${s.neo_client_id}`);
    return call(s, method, path, body, auth, false);
  }
  const data = await res.json().catch(() => ({}));
  if (res.status === 404) fail(404, 'Pago inexistente');
  if (!res.ok) fail(502, `El banco rechazó el pedido: ${String(data.message || res.status).slice(0, 200)}`);
  return data;
}

async function token(s) {
  const key = `${s.neo_host}|${s.neo_client_id}`;
  const hit = tokens.get(key);
  if (hit && hit.until > Date.now()) return hit.token;
  const d = await call(s, 'POST', '/oauth/token', { grant_type: 'client_credentials', client_id: s.neo_client_id, client_secret: s.neo_client_secret }, false);
  if (!d.access_token) fail(502, 'El banco no aceptó las credenciales');
  tokens.set(key, { token: d.access_token, until: Date.now() + (Number(d.expires_in) || 3600) * 1000 - 60000 });
  return d.access_token;
}

/** El código del link que trae el aviso del banco. */
const noticeSlug = (body) => {
  const b = body || {};
  return (b.metadatas && (b.metadatas.checkout_slug || b.metadatas.slug)) || b.slug;
};

/**
 * Anota en el registro del servidor cada aviso que llega del banco y qué se le contestó: el banco avisa una sola vez
 * y, sin esto, un cobro que no entró no deja rastro. Va antes de leer el cuerpo para anotar también el que no se puede leer.
 * De lo que manda el banco, sólo los nombres de los campos y el código del link: ningún dato del cliente ni de su tarjeta.
 */
function noticeLog(req, res, next) {
  res.on('close', () => {
    const b = req.body && typeof req.body === 'object' ? req.body : {};
    const seen = { respuesta: res.statusCode, metodo: req.method, host: req.hostname, empresa: req.query.empresa, tipo: req.get('content-type'), ip: req.get('cf-connecting-ip') || req.ip, link: noticeSlug(b), campos: Object.keys(b), metadatas: Object.keys(b.metadatas || {}) };
    console.log(`[aviso del banco] ${JSON.stringify(seen).slice(0, 1000)}`);
  });
  next();
}

/**
 * Le pregunta al banco por un link de pago y anota los cobros aprobados que falten.
 * El aviso del banco no viene firmado: lo único que se le cree es el código del link; el estado y el importe se le preguntan al banco.
 */
async function check(db, slug) {
  const s = getSettings(db);
  // Sólo links que armó esta agencia: con un código cualquiera no se molesta al banco.
  const own = configured(s) && SLUG.test(String(slug || '')) && db.prepare('SELECT id, code FROM reservations WHERE pay_slug = ?').get(String(slug));
  if (!own) fail(404, 'Pago inexistente');
  const checkout = (await call(s, 'GET', `/api/v2/checkout/${slug}`)).data;
  if (!checkout) fail(502, 'El banco contestó a medias. Probá de nuevo en un rato.'); // no es "inexistente": hay que volver a preguntar
  // Sin esto, un pago con un estado que no se anota contesta "ok" y no se sabe por qué no entró.
  const txs = (checkout.transactions || []).map((t) => `${t.id} ${t.type} ${t.status}${t.reversal_tx ? ' con reversa' : ''}`);
  console.log(`[consulta al banco] ${JSON.stringify({ link: slug, reserva: own.code, referencia: (checkout.metadatas || {}).payment_reference, estado: checkout.status, transacciones: txs }).slice(0, 1000)}`);
  if (String((checkout.metadatas || {}).payment_reference || '') !== own.code) fail(404, 'Pago inexistente');
  const r = R.getReservation(db, own.id);
  for (const tx of checkout.transactions || []) {
    // "orphan" (el banco no supo si se cobró) y el resto no se anotan: los revisa la agencia con el banco.
    if (tx.status !== 'authorized' || tx.type !== 'sale' || tx.reversal_tx) continue;
    const reference = `neopayment ${tx.id}`;
    if (db.prepare('SELECT 1 FROM payments WHERE reservation_id = ? AND reference = ?').get(r.id, reference)) continue;
    R.addPayment(db, r.id, { amount: Number(tx.amount) / 100, kind: 'pago', method: 'link de pago', reference, notes: 'Entró solo: lo avisó el banco' }, null);
  }
  return { checkout, reservation: R.getReservation(db, r.id) };
}

// El banco avisa una sola vez: si justo no se le pudo preguntar, se reintenta solo.
// shortcut: los reintentos viven en memoria; si el servidor se reinicia antes, el cobro entra recién al volver a pedir el link. Guardarlos en la base si llega a pasar.
const RETRY_MIN = [1, 5, 15, 60];
const retrying = new Set(); // links con un reintento en espera

function retryLater(db, slug, n = 0) {
  retrying.add(slug);
  setTimeout(async () => {
    try {
      await check(db, slug);
    } catch (e) {
      if (e.status === 502 && n + 1 < RETRY_MIN.length) return retryLater(db, slug, n + 1);
      console.error(`Aviso de pago del banco sin verificar (${slug}):`, e.message);
    }
    retrying.delete(slug);
  }, RETRY_MIN[n] * 60000).unref();
}

/** El aviso del banco (src/app.js). */
async function settle(db, slug) {
  try {
    return await check(db, slug);
  } catch (e) {
    if (e.status === 502 && !retrying.has(slug)) retryLater(db, slug);
    throw e;
  }
}

/** Dos pedidos a la vez por la misma reserva (doble clic, dos empleados) comparten el link: si no, el banco arma dos y sólo se reconoce el último. */
const making = new WeakMap(); // base → Map(reserva → link en camino)
function link(db, id, req, query = '') {
  if (!making.has(db)) making.set(db, new Map());
  const inFlight = making.get(db);
  const key = String(id);
  if (!inFlight.has(key)) inFlight.set(key, makeLink(db, id, req, query).finally(() => inFlight.delete(key)));
  return inFlight.get(key);
}

/**
 * Link de pago del banco por lo que falta pagar de la reserva.
 * Si el anterior sigue abierto y es por el mismo importe, es el mismo link; si cambió el importe, el viejo se anula.
 */
async function makeLink(db, id, req, query) {
  const s = getSettings(db);
  if (!configured(s)) fail(400, 'El banco no está conectado');
  let r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  const payable = () => ['pendiente', 'confirmada'].includes(r.status);
  if (r.pay_slug) {
    // Primero se mira el link anterior: si ya lo pagó y el aviso no llegó, el cobro entra ahora.
    const old = await check(db, r.pay_slug).catch((e) => (e.status === 404 ? null : Promise.reject(e)));
    if (old) {
      r = old.reservation;
      const open = ['created', 'pending'].includes(old.checkout.status);
      if (open && payable() && old.checkout.amount === cents(r.balance.pending) && old.checkout.payment_link) return { url: old.checkout.payment_link, pending: r.balance.pending };
      // Si no se deja anular es que lo están pagando: no se arma otro, para no cobrar dos veces.
      if (open) await call(s, 'GET', `/api/v2/checkout/${r.pay_slug}/cancel`).catch(() => fail(409, 'El cliente está pagando el link anterior. Probá de nuevo en un minuto.'));
    }
  }
  if (!(r.balance.pending > 0.005)) return { paid: true, pending: 0, status: r.status };
  if (!payable()) fail(409, 'Esta reserva ya no se puede cobrar con link de pago');
  const base = `${req.protocol}://${req.get('host')}`;
  // Al terminar, el banco devuelve al cliente a la página de la agencia, que le dice cómo salió (public/app.js, bookingPage).
  const back = (how) => `${base}/reservar${query}${query ? '&' : '?'}pago=${how}`;
  const d = (
    await call(s, 'POST', '/api/v2/checkout', {
      amount: cents(r.balance.pending),
      currency_code: s.currency,
      return_url: back('no'),
      url_ok: back('ok'),
      url_ko: back('no'),
      webhook: `${base}/api/public/pagos/neopayment${query}`,
      source: base,
      metadatas: {
        payment_reference: r.code,
        // Con esto la página del banco abre directo el formulario de tarjeta, sin los botones de Apple Pay y Google Pay
        // (su selector mandaba pagos con tarjeta como Apple Pay y el banco los rechazaba con 422).
        payment_type: 'VISA',
        customer_name: r.customer_name || undefined,
        customer_email: r.customer_email || undefined,
      },
    })
  ).data;
  if (!d || !SLUG.test(String(d.slug || '')) || !d.payment_link) fail(502, 'El banco no devolvió el link de pago');
  db.prepare('UPDATE reservations SET pay_slug = ? WHERE id = ?').run(d.slug, r.id);
  R.log(db, r.id, req.user && req.user.id, 'link_de_pago', `${s.currency} ${r.balance.pending}`);
  return { url: d.payment_link, pending: r.balance.pending };
}

/** La reserva se canceló: su link deja de poder pagarse. */
async function cancelLink(db, r) {
  const s = getSettings(db);
  if (r.pay_slug && configured(s)) await call(s, 'GET', `/api/v2/checkout/${r.pay_slug}/cancel`);
}

module.exports = { cancelLink, configured, settle, link, noticeSlug, noticeLog };
