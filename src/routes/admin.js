'use strict';

const express = require('express');
const crypto = require('node:crypto');
const { getSettings, setSetting, newApiKey, DEFAULT_SETTINGS, CONTRACT_TERMS, CONTRACT_TERMS_EN, CONTRACT_TERMS_CHOFERES, COUNTRY_PRESETS, phoneHint } = require('../db');
const { hashPassword, requireAdmin, assertPassword, audit } = require('../auth');
const { getMapping, getWebformMapping, interpret, ingestQuote, reprocessInbox } = require('../integration');
const { emit } = require('../webhooks');
const { FAQ_DEFAULT } = require('./chat');
const { fail, validZone } = require('../util');
const { parseDynamicRules } = require('../pricing');
const whatsapp = require('../whatsapp');
const neopayment = require('../neopayment');
const { ROLES } = require('../auxiliar');

// Los datos del banco (neo_*) y de Callbell los carga sólo el dueño de Floty, por agencia (src/platform.js): acá ni se ven ni se cambian.
const SECRET_KEYS = ['api_key', 'webhook_secret', 'wa_token', 'wa_hook_key', 'neo_host', 'neo_client_id', 'neo_client_secret', 'callbell_token', 'callbell_template', 'callbell_channel'];
// Sólo los cambia el dueño de Floty, desde el panel.
const OWNER_KEYS = ['pro_features'];
const INTEGRATION_KEYS = [
  'quote_mapping',
  'quote_price_source',
  'quote_auto_confirm',
  'webhook_url',
  'webform_enabled',
  'webform_mapping',
  'webform_allowed_origins',
  'webform_redirect_url',
  'wa_phone_id',
  'wa_template',
  'wa_template_cobro',
  'wa_template_lang',
];

function validLocale(v) {
  try {
    return /^[a-z]{2}(-([A-Z]{2}|419))?$/.test(v) && Intl.NumberFormat.supportedLocalesOf([v]).length === 1;
  } catch {
    return false;
  }
}
function validCurrency(v) {
  try {
    return /^[A-Z]{3}$/.test(v) && Boolean(new Intl.NumberFormat('es', { style: 'currency', currency: v }));
  } catch {
    return false;
  }
}

/** "mipagina.com/cotizar" → los dos orígenes que puede mandar el navegador: con y sin www. */
function siteOrigins(site) {
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(String(site).trim()) ? String(site).trim() : `https://${String(site).trim()}`);
  } catch {
    fail(400, 'Esa dirección de página no es válida');
  }
  if (!url.hostname.includes('.')) fail(400, 'Esa dirección de página no es válida');
  const host = url.hostname.replace(/^www\./, '');
  return [`${url.protocol}//www.${host}`, `${url.protocol}//${host}`].join(',');
}

/**
 * @param {object} [opts]
 * @param {(email: string) => boolean} [opts.emailTaken] true si el email ya es de un usuario de otra empresa.
 * @param {string} [opts.publicQuery] "?empresa=..." para las direcciones públicas de una empresa que no es la principal.
 */
function adminRoutes(db, { emailTaken = () => false, publicQuery = '' } = {}) {
  const router = express.Router();

  // --- Configuración general ---
  router.get('/settings', (_req, res) => {
    const s = getSettings(db);
    s.whatsapp_api = whatsapp.configured(s);
    s.callbell = Boolean(s.callbell_token);
    s.pay_gateway = neopayment.configured(s);
    for (const k of [...SECRET_KEYS, ...INTEGRATION_KEYS]) delete s[k];
    s.contract_terms_default = CONTRACT_TERMS; // para "Restaurar condiciones sugeridas"
    s.contract_terms_en_default = CONTRACT_TERMS_EN;
    s.contract_terms_choferes_default = CONTRACT_TERMS_CHOFERES;
    s.country_presets = COUNTRY_PRESETS;
    s.phone_hint = phoneHint(s.country);
    s.chat_faq_default = FAQ_DEFAULT;
    res.json(s);
  });

  router.put('/settings', requireAdmin, (req, res) => {
    const body = req.body || {};
    // Un formato o una moneda inválidos harían fallar todas las pantallas: se validan antes de guardar.
    if (body.locale !== undefined && !validLocale(body.locale)) fail(400, 'Formato de números y fechas inválido');
    if (body.currency !== undefined && !validCurrency(body.currency)) fail(400, 'Moneda inválida');
    if (body.country !== undefined && !COUNTRY_PRESETS[body.country]) fail(400, 'País inválido');
    if (body.business_mode !== undefined && !['turismo', 'choferes'].includes(body.business_mode)) fail(400, 'Tipo de negocio inválido');
    if (body.rent_period !== undefined && !['dia', 'semana', 'mes'].includes(body.rent_period)) fail(400, 'Período de alquiler inválido');
    if (body.paypal_surcharge_pct !== undefined && !(Number(body.paypal_surcharge_pct) >= 0 && Number(body.paypal_surcharge_pct) <= 100)) fail(400, 'El recargo de PayPal tiene que ser un porcentaje entre 0 y 100');
    // El logo va dentro del contrato: solo una imagen chica en base64 (nada de links ni otros formatos).
    if (body.company_logo && !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(body.company_logo)) fail(400, 'El logo tiene que ser una imagen PNG o JPG');
    if (body.company_logo && body.company_logo.length > 300000) fail(400, 'El logo es muy pesado: probá con una imagen más chica');
    if (body.timezone !== undefined && body.timezone !== '' && body.timezone !== null && !validZone(String(body.timezone))) fail(400, 'Esa zona horaria no existe');
    if (body.voucher_text !== undefined) body.voucher_text = String(body.voucher_text ?? '').slice(0, 2000);
    if (body.contract_front_notes !== undefined) body.contract_front_notes = String(body.contract_front_notes ?? '').slice(0, 1500);
    if (body.extra_pay_methods !== undefined) body.extra_pay_methods = String(body.extra_pay_methods ?? '').slice(0, 500);
    if (body.extra_expense_kinds !== undefined) body.extra_expense_kinds = String(body.extra_expense_kinds ?? '').slice(0, 500);
    for (const k of ['payment_link_url', 'deposit_link_url']) if (body[k] && !String(body[k]).trim().toLowerCase().startsWith('https://')) fail(400, 'El link de pago tiene que empezar con https://');
    if (body.after_hours_fee !== undefined && !(Number(body.after_hours_fee) >= 0)) fail(400, 'El recargo fuera de hora tiene que ser un número positivo');
    for (const k of ['after_hours_from', 'after_hours_to']) if (body[k] !== undefined && !/^[0-9]{2}:[0-9]{2}$/.test(body[k])) fail(400, 'Cargá el horario fuera de hora como 20:00');
    for (const k of ['young_driver_age', 'young_driver_fee']) if (body[k] !== undefined && !(Number(body[k]) >= 0)) fail(400, 'La edad y el recargo por conductor menor tienen que ser números positivos');
    for (const k of ['late_hour_fee', 'late_hour_max', 'km_limit_max_days', 'cancel_day_fee_hours']) if (body[k] !== undefined && body[k] !== null && !(Number(body[k]) >= 0)) fail(400, 'El precio de la hora de más, las horas y los días tienen que ser números positivos');
    for (const k of ['late_fee_per_day', 'late_grace_days']) if (body[k] !== undefined && !(Number(body[k]) >= 0)) fail(400, 'El recargo y la tolerancia tienen que ser números positivos');
    for (const k of ['cover_rate', 'cover_weekend_rate']) if (body[k] !== undefined && !(Number(body[k]) >= 0)) fail(400, 'Lo que paga un cubre tiene que ser un número positivo');
    if (body.charge_delay_hours !== undefined && !(Number(body.charge_delay_hours) >= 0 && Number(body.charge_delay_hours) < 12)) fail(400, 'Las horas para sumar la jornada van de 0 a 11');
    for (const k of ['cash_day_discount_pct', 'week_ahead_discount_pct']) if (body[k] !== undefined && !(Number(body[k]) >= 0 && Number(body[k]) <= 100)) fail(400, 'El descuento tiene que ser un porcentaje entre 0 y 100');
    const hrs = (k) => (body[k] !== undefined ? Number(body[k]) : Number(getSettings(db)[k]));
    for (const k of ['refund_full_hours', 'refund_partial_hours', 'refund_partial_pct']) {
      if (body[k] !== undefined && !(Number(body[k]) >= 0)) fail(400, 'Los valores de la política de devolución tienen que ser números positivos');
    }
    if (body.refund_partial_pct !== undefined && Number(body.refund_partial_pct) > 100) fail(400, 'El porcentaje de devolución no puede pasar de 100');
    if (hrs('refund_partial_hours') > hrs('refund_full_hours')) fail(400, 'Las horas de la devolución parcial tienen que ser menos que las de la devolución total');
    if (body.turnaround_minutes !== undefined && !(Number(body.turnaround_minutes) >= 0)) fail(400, 'El intervalo entre alquileres tiene que ser un número positivo');
    if (body.dynamic_pricing_rules !== undefined && !parseDynamicRules(body.dynamic_pricing_rules)) fail(400, 'Escribí el recargo como ocupación:recargo, por ejemplo 70:10, 90:20');
    for (const [k, v] of Object.entries(body)) {
      if (k in DEFAULT_SETTINGS && !SECRET_KEYS.includes(k) && !INTEGRATION_KEYS.includes(k) && !OWNER_KEYS.includes(k)) setSetting(db, k, v);
    }
    audit(db, req, 'configuracion_modificada', Object.keys(req.body || {}).join(', '));
    res.json({ ok: true });
  });

  // --- Usuarios ---
  router.get('/users', requireAdmin, (_req, res) => {
    res.json(db.prepare('SELECT id, name, email, role, branch_id, active, must_change_password, created_at FROM users ORDER BY name').all());
  });

  // Coberturas que se cobran aparte, por agente, en un mes (por fecha de retiro, sin canceladas ni no show).
  router.get('/users/coverage-sales', requireAdmin, (req, res) => {
    const month = /^\d{4}-\d{2}$/.test(String(req.query.month)) ? String(req.query.month) : new Date().toISOString().slice(0, 7);
    const rows = db
      .prepare(
        `SELECT u.id, u.name, r.pricing FROM reservations r JOIN users u ON u.id = r.insurance_agent_id
         WHERE substr(r.pickup_at, 1, 7) = ? AND r.status NOT IN ('cancelada', 'no_show')`,
      )
      .all(month);
    const by = new Map();
    for (const r of rows) {
      const ins = ((JSON.parse(r.pricing || '{}') || {}).extras || []).find((x) => x.kind === 'seguro' && x.amount > 0);
      if (!ins) continue;
      const a = by.get(r.id) || { id: r.id, name: r.name, count: 0, amount: 0 };
      a.count += 1;
      a.amount = Math.round((a.amount + ins.amount) * 100) / 100;
      by.set(r.id, a);
    }
    res.json({ month, agents: [...by.values()].sort((a, b) => b.amount - a.amount) });
  });

  router.post('/users', requireAdmin, (req, res) => {
    const { name, password, role } = req.body || {};
    const email = String((req.body && req.body.email) || '').trim().toLowerCase();
    if (!name || !email || !password) fail(400, 'Nombre, email y contraseña son obligatorios');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'El email no es válido');
    if (emailTaken(email)) fail(409, 'Ese email ya lo usa un usuario de otra empresa');
    assertPassword(password, email);
    try {
      // La contraseña la eligió el administrador: la persona la cambia en su primer ingreso.
      const r = db
        .prepare('INSERT INTO users (name, email, password_hash, role, must_change_password, branch_id) VALUES (?, ?, ?, ?, 1, ?)')
        .run(name, email, hashPassword(password), ROLES.includes(role) ? role : 'operador', Number(req.body.branch_id) || null);
      audit(db, req, 'usuario_creado', `${email} (${ROLES.includes(role) ? role : 'operador'})`);
      res.status(201).json({ id: Number(r.lastInsertRowid) });
    } catch (err) {
      if (/UNIQUE/.test(err.message)) fail(409, 'Ya existe un usuario con ese email');
      throw err;
    }
  });

  router.put('/users/:id', requireAdmin, (req, res) => {
    const { name, role, active, password } = req.body || {};
    const u = db.prepare('SELECT * FROM users WHERE id = ?').get(req.params.id);
    if (!u) fail(404, 'Usuario inexistente');
    if (Number(req.params.id) === req.user.id && ((ROLES.includes(role) && role !== 'admin') || active === 0 || active === false)) {
      fail(400, 'No podés quitarte permisos de administrador ni desactivarte');
    }
    db.prepare('UPDATE users SET name = ?, role = ?, active = ?, branch_id = ? WHERE id = ?').run(
      name || u.name,
      ROLES.includes(role) ? role : u.role,
      active === undefined ? u.active : active ? 1 : 0,
      req.body.branch_id === undefined ? u.branch_id : Number(req.body.branch_id) || null,
      u.id,
    );
    if (password) {
      assertPassword(password, u.email);
      // Una contraseña puesta por el administrador se cambia en el próximo ingreso (salvo la propia).
      db.prepare('UPDATE users SET password_hash = ?, must_change_password = ? WHERE id = ?').run(hashPassword(password), u.id === req.user.id ? 0 : 1, u.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(u.id, req.sessionHash || '');
    }
    if (active === 0 || active === false) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    audit(db, req, 'usuario_modificado', `${u.email}${password ? ' (contraseña nueva)' : ''}${active === 0 || active === false ? ' (desactivado)' : ''}`);
    res.json({ ok: true });
  });

  // --- Registro de actividad ---
  router.get('/audit', requireAdmin, (_req, res) => {
    res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 300').all());
  });

  // --- Integración con el cotizador ---
  router.get('/integration', requireAdmin, (req, res) => {
    const s = getSettings(db);
    const base = `${req.protocol}://${req.get('host')}`;
    res.json({
      api_key: s.api_key,
      webhook_url: s.webhook_url,
      webhook_secret: s.webhook_secret,
      quote_price_source: s.quote_price_source,
      quote_auto_confirm: s.quote_auto_confirm,
      // El token nunca vuelve al navegador: solo si está cargado.
      whatsapp: { phone_id: s.wa_phone_id, template: s.wa_template, template_cobro: s.wa_template_cobro, lang: s.wa_template_lang, has_token: Boolean(s.wa_token), reminder_auto: s.reminder_auto === '1', paylink_auto: s.paylink_auto === '1', paylink_time_manana: s.paylink_time_manana, paylink_time_noche: s.paylink_time_noche, connected: whatsapp.configured(s), hook_url: `${base}/api/public/whatsapp${publicQuery}${publicQuery ? '&' : '?'}clave=${s.wa_hook_key}`, hook_key: s.wa_hook_key },
      mapping: getMapping(db),
      webform: {
        enabled: s.webform_enabled === '1',
        mapping: getWebformMapping(db),
        allowed_origins: s.webform_allowed_origins,
        redirect_url: s.webform_redirect_url,
        action_url: `${base}/api/public/webform${publicQuery}`,
        script_tag: `<script src="${base}/webform.js" data-form="form"${publicQuery ? ` data-empresa="${publicQuery.slice(9)}"` : ''}></script>`,
      },
      endpoints: {
        catalog: `${base}/api/public/v1/catalog`,
        availability: `${base}/api/public/v1/availability`,
        quote: `${base}/api/public/v1/quote`,
        reservations: `${base}/api/public/v1/reservations`,
        inbound_webhook: `${base}/api/public/v1/quotes/inbound`,
      },
      inbox: db.prepare('SELECT id, received_at, channel, external_id, status, message, reservation_id FROM quote_inbox ORDER BY id DESC LIMIT 100').all(),
      webhook_log: db.prepare('SELECT * FROM webhook_log ORDER BY id DESC LIMIT 50').all(),
      stats: db.prepare('SELECT status, COUNT(*) AS n FROM quote_inbox GROUP BY status').all(),
    });
  });

  router.put('/integration', requireAdmin, (req, res) => {
    const b = req.body || {};
    if (b.mapping !== undefined) {
      const mapping = typeof b.mapping === 'string' ? JSON.parse(b.mapping) : b.mapping;
      if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) fail(400, 'El mapeo debe ser un objeto JSON');
      setSetting(db, 'quote_mapping', JSON.stringify(mapping, null, 2));
    }
    if (b.webform_mapping !== undefined) {
      const m = typeof b.webform_mapping === 'string' ? JSON.parse(b.webform_mapping) : b.webform_mapping;
      if (!m || typeof m !== 'object' || Array.isArray(m)) fail(400, 'El mapeo del formulario debe ser un objeto JSON');
      setSetting(db, 'webform_mapping', JSON.stringify(m, null, 2));
    }
    if (b.webform_site !== undefined) setSetting(db, 'webform_allowed_origins', siteOrigins(b.webform_site));
    if (b.webform_enabled !== undefined) setSetting(db, 'webform_enabled', b.webform_enabled ? '1' : '0');
    if (b.webform_allowed_origins !== undefined) setSetting(db, 'webform_allowed_origins', b.webform_allowed_origins);
    if (b.webform_redirect_url !== undefined) {
      if (b.webform_redirect_url && !/^https:\/\//i.test(b.webform_redirect_url)) fail(400, 'La página de "gracias" debe empezar con https://');
      setSetting(db, 'webform_redirect_url', b.webform_redirect_url);
    }
    if (b.quote_price_source !== undefined) setSetting(db, 'quote_price_source', b.quote_price_source === 'sistema' ? 'sistema' : 'cotizador');
    if (b.quote_auto_confirm !== undefined) setSetting(db, 'quote_auto_confirm', b.quote_auto_confirm ? '1' : '0');
    if (b.webhook_url !== undefined) {
      if (b.webhook_url && !/^https?:\/\//i.test(b.webhook_url)) fail(400, 'La URL del webhook debe empezar con http:// o https://');
      setSetting(db, 'webhook_url', b.webhook_url);
    }
    // El formulario manda null en los campos vacíos: se guardan vacíos, no como el texto "null".
    const text = (v) => (v == null ? '' : String(v).trim());
    if (b.wa_phone_id !== undefined) {
      if (text(b.wa_phone_id) && !/^\d{5,30}$/.test(text(b.wa_phone_id))) fail(400, 'El identificador del número de WhatsApp son solo números');
      setSetting(db, 'wa_phone_id', text(b.wa_phone_id));
    }
    for (const key of ['wa_template', 'wa_template_cobro']) {
      if (b[key] === undefined) continue;
      if (text(b[key]) && !/^[a-z0-9_]{1,512}$/.test(text(b[key]))) fail(400, 'El nombre de la plantilla va en minúsculas, números y guiones bajos');
      setSetting(db, key, text(b[key]));
    }
    if (b.wa_template_lang !== undefined) {
      if (!/^[a-z]{2}(_[A-Z]{2})?$/.test(String(b.wa_template_lang).trim())) fail(400, 'Idioma de la plantilla inválido (por ejemplo es o es_AR)');
      setSetting(db, 'wa_template_lang', String(b.wa_template_lang).trim());
    }
    if (b.reminder_auto !== undefined) setSetting(db, 'reminder_auto', b.reminder_auto ? '1' : '0');
    if (b.paylink_auto !== undefined) setSetting(db, 'paylink_auto', b.paylink_auto ? '1' : '0');
    for (const k of ['paylink_time_manana', 'paylink_time_noche']) {
      if (b[k] === undefined) continue;
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(b[k]))) fail(400, 'Hora del link de pagos inválida (por ejemplo 19:30)');
      setSetting(db, k, String(b[k]));
    }
    // Vacío = dejar el que está; "-" = borrarlo.
    if (b.wa_token) setSetting(db, 'wa_token', b.wa_token === '-' ? '' : String(b.wa_token).trim());
    audit(db, req, 'integracion_modificada', Object.keys(b).join(', '));
    res.json({ ok: true });
  });

  router.post('/integration/whatsapp-check', requireAdmin, async (_req, res) => res.json(await whatsapp.check(db)));

  router.post('/integration/regenerate-key', requireAdmin, (req, res) => {
    const key = newApiKey();
    setSetting(db, 'api_key', key);
    audit(db, req, 'api_key_regenerada');
    res.json({ api_key: key });
  });

  router.post('/integration/regenerate-secret', requireAdmin, (req, res) => {
    const secret = crypto.randomBytes(24).toString('hex');
    setSetting(db, 'webhook_secret', secret);
    audit(db, req, 'secreto_webhook_regenerado');
    res.json({ webhook_secret: secret });
  });

  /** Previsualiza cómo se interpreta un JSON del cotizador con el mapeo actual (no crea nada). */
  router.post('/integration/preview', requireAdmin, (req, res) => {
    const mapping = req.body.mapping ? (typeof req.body.mapping === 'string' ? JSON.parse(req.body.mapping) : req.body.mapping) : undefined;
    res.json(interpret(db, req.body.payload || {}, req.body.channel === 'web' ? 'web' : 'cotizador', mapping));
  });

  /** Importa manualmente una cotización (pegando el JSON) como si la hubiera enviado el cotizador. */
  router.post('/integration/import', (req, res) => {
    const payload = typeof req.body.payload === 'string' ? JSON.parse(req.body.payload) : req.body.payload;
    if (!payload || typeof payload !== 'object') fail(400, 'Pegá el JSON de la cotización');
    res.status(201).json(ingestQuote(db, payload, undefined, req.body.channel === 'web' ? 'web' : 'cotizador'));
  });

  router.post('/integration/inbox/:id/reprocess', (req, res) => res.json(reprocessInbox(db, Number(req.params.id))));

  router.get('/integration/inbox/:id', (req, res) => {
    const row = db.prepare('SELECT * FROM quote_inbox WHERE id = ?').get(req.params.id);
    if (!row) fail(404, 'Registro inexistente');
    const payload = JSON.parse(row.payload);
    res.json({ ...row, payload, interpreted: interpret(db, payload, row.channel) });
  });

  router.post('/integration/test-webhook', requireAdmin, async (_req, res) => {
    const status = await emit(db, 'test', { message: 'Prueba de conexión desde el sistema de rent a car' });
    if (status === null) fail(400, 'Configurá primero la URL del webhook');
    res.json({ status });
  });

  return router;
}

module.exports = { adminRoutes };
