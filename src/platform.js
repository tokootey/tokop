'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { openDb, getSetting, setSetting, COUNTRY_PRESETS } = require('./db');
const { hashPassword, passwordProblem } = require('./auth');
const { fail } = require('./util');
const { ownerBook } = require('./owner-book');

/**
 * Varias empresas en una sola instalación.
 *
 * Cada empresa tiene su propia base SQLite (reservas, flota, clientes, usuarios, tarifas y configuración):
 * los datos quedan separados por construcción, no por un filtro en cada consulta.
 * El registro de empresas vive en "empresas.db", al lado de la base principal.
 *
 * La base que ya existía pasa a ser la empresa 1 ("principal") tal cual está, sin mover nada.
 * Los administradores de la empresa principal son los que dan de alta las demás.
 */
const PRINCIPAL_ID = 1;

/**
 * Subdominios que nunca son de una agencia: "app" es la entrada del dueño de Floty (app.flotyapp.com.ar)
 * y los demás quedan para la página web y servicios propios.
 */
const RESERVED = new Set(['app', 'www', 'api', 'admin', 'panel', 'mail', 'email', 'blog', 'ayuda', 'soporte', 'floty', 'principal']);

/** "Reservas.SuAgencia.com.ar:443" → "reservas.suagencia.com.ar" ('' si no hay). */
const normHost = (h) =>
  String(h || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[/:].*$/, '')
    .replace(/\.$/, '');

/**
 * Contraseña inicial para pasarle a una agencia: sin letras ni números que se confunden al leerla
 * (I, l, 1, O, 0) ni símbolos que cortan la selección al copiarla con doble clic.
 */
const CLEAR = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function initialPassword(email) {
  let p;
  do p = Array.from({ length: 12 }, () => CLEAR[crypto.randomInt(CLEAR.length)]).join('');
  while (passwordProblem(p, email));
  return p;
}
// Logo de la agencia: una imagen chica, ya achicada en el navegador (se guarda en su configuración).
const LOGO = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const LOGO_MAX = 300 * 1024;

function openPlatform(principalDb, principalFile) {
  const dir = path.dirname(path.resolve(principalFile));
  const reg = new DatabaseSync(path.join(dir, 'empresas.db'));
  reg.exec(`CREATE TABLE IF NOT EXISTS companies (
    id INTEGER PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    db_file TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT DEFAULT CURRENT_TIMESTAMP
  )`);
  // Dominio propio de la empresa (reservas.suagencia.com.ar); vacío = sólo su subdominio de Floty.
  if (!reg.prepare('PRAGMA table_info(companies)').all().some((c) => c.name === 'domain')) reg.exec('ALTER TABLE companies ADD COLUMN domain TEXT');
  if (!reg.prepare('SELECT 1 FROM companies WHERE id = ?').get(PRINCIPAL_ID)) {
    reg
      .prepare('INSERT INTO companies (id, slug, name, db_file) VALUES (?, ?, ?, ?)')
      .run(PRINCIPAL_ID, 'principal', getSetting(principalDb, 'company_name') || 'Empresa principal', path.basename(principalFile));
  }

  // Las rutas de las bases se guardan relativas a la carpeta de datos: la instalación se puede mover.
  const fileOf = (c) => path.resolve(dir, c.db_file);
  const open = new Map([[PRINCIPAL_ID, principalDb]]);
  const dbOf = (c) => {
    if (!open.has(c.id)) open.set(c.id, openDb(fileOf(c)));
    return open.get(c.id);
  };
  const withDb = (c) => (c ? { ...c, principal: c.id === PRINCIPAL_ID, db: dbOf(c) } : null);
  const all = () => reg.prepare('SELECT * FROM companies WHERE active = 1 ORDER BY id').all();
  // Dirección de cada empresa: su dominio propio o, si la instalación tiene FLOTY_DOMAIN, su subdominio.
  const addressOf = (c) => {
    const base = normHost(process.env.FLOTY_DOMAIN);
    if (c.domain) return `https://${c.domain}`;
    if (!base) return null;
    // El dominio a secas suele ser la página web de Floty: la empresa principal entra por app.<dominio>.
    return c.id === PRINCIPAL_ID ? `https://app.${base}` : `https://${c.slug}.${base}`;
  };

  const platform = {
    dir,
    book: ownerBook(reg),
    principal: () => withDb(reg.prepare('SELECT * FROM companies WHERE id = ?').get(PRINCIPAL_ID)),
    get: (id) => withDb(reg.prepare('SELECT * FROM companies WHERE id = ? AND active = 1').get(Number(id))),
    bySlug: (slug) => withDb(reg.prepare('SELECT * FROM companies WHERE slug = ? AND active = 1').get(String(slug))),
    list: () => all().map((c) => ({ ...c, principal: c.id === PRINCIPAL_ID, address: addressOf(c) })),

    /**
     * Empresa por la dirección con la que se entra: su dominio propio, o su subdominio de Floty
     * (<código>.<FLOTY_DOMAIN>, por ejemplo andes.floty.app). Sin coincidencia: null (se usa la regla de siempre).
     */
    byHost(host) {
      const h = normHost(host);
      if (!h) return null;
      const own = reg.prepare('SELECT * FROM companies WHERE domain = ? AND active = 1').get(h);
      if (own) return withDb(own);
      const base = normHost(process.env.FLOTY_DOMAIN);
      if (!base || !h.endsWith(`.${base}`)) return null;
      const label = h.slice(0, -(base.length + 1));
      // app.<dominio> y los otros reservados no son de ninguna agencia: siguen la regla de siempre (la principal).
      return label.includes('.') || RESERVED.has(label) ? null : platform.bySlug(label);
    },

    /** Guarda (o borra, con vacío) el dominio propio de una empresa. */
    setDomain(id, domain) {
      const c = reg.prepare('SELECT * FROM companies WHERE id = ? AND active = 1').get(Number(id));
      if (!c) fail(404, 'Empresa inexistente');
      const d = normHost(domain);
      if (d && !/^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(d)) fail(400, 'El dominio no es válido (por ejemplo: reservas.suagencia.com.ar)');
      const base = normHost(process.env.FLOTY_DOMAIN);
      if (d && base && (d === base || d.endsWith(`.${base}`))) fail(400, 'Ese dominio es de Floty: cada empresa ya tiene su subdominio');
      if (d && reg.prepare('SELECT 1 FROM companies WHERE domain = ? AND id <> ?').get(d, c.id)) fail(409, 'Ese dominio ya lo usa otra empresa');
      reg.prepare('UPDATE companies SET domain = ? WHERE id = ?').run(d || null, c.id);
      return { id: c.id, domain: d || null, address: addressOf({ ...c, domain: d || null }) };
    },
    /** Uso de una empresa para el Panel de Floty: su administrador, cuánto cargó y cuándo entró por última vez. */
    stats(id) {
      const c = reg.prepare('SELECT * FROM companies WHERE id = ? AND active = 1').get(Number(id));
      if (!c) return null;
      const db = dbOf(c);
      const one = (sql) => db.prepare(sql).get();
      return {
        admin_email: (one("SELECT email FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1") || {}).email || null,
        users: one('SELECT COUNT(*) n FROM users WHERE active = 1').n,
        vehicles: one('SELECT COUNT(*) n FROM vehicles').n,
        reservations: one('SELECT COUNT(*) n FROM reservations').n,
        reservations_30d: one("SELECT COUNT(*) n FROM reservations WHERE created_at >= datetime('now', '-30 days')").n,
        business_mode: (one("SELECT value FROM settings WHERE key = 'business_mode'") || {}).value || 'turismo',
        pay_modes: (one("SELECT value FROM settings WHERE key = 'pay_modes'") || {}).value === '1' ? 1 : 0,
        pro_features: (one("SELECT value FROM settings WHERE key = 'pro_features'") || {}).value === '1' ? 1 : 0,
        // Banco conectado (src/neopayment.js): sólo si están los tres datos. La clave no sale nunca de acá.
        pay_gateway: one("SELECT COUNT(*) n FROM settings WHERE key IN ('neo_host', 'neo_client_id', 'neo_client_secret') AND value <> ''").n === 3 ? 1 : 0,
        neo_host: (one("SELECT value FROM settings WHERE key = 'neo_host'") || {}).value || '',
        neo_client_id: (one("SELECT value FROM settings WHERE key = 'neo_client_id'") || {}).value || '',
        // WhatsApp por Callbell (src/whatsapp.js). La clave tampoco sale de acá.
        callbell: one("SELECT COUNT(*) n FROM settings WHERE key = 'callbell_token' AND value <> ''").n ? 1 : 0,
        callbell_template: (one("SELECT value FROM settings WHERE key = 'callbell_template'") || {}).value || '',
        callbell_channel: (one("SELECT value FROM settings WHERE key = 'callbell_channel'") || {}).value || '',
        logo: (one("SELECT value FROM settings WHERE key = 'company_logo'") || {}).value || null,
        admin_name: (one("SELECT name FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1") || {}).name || null,
        last_login: one("SELECT MAX(at) at FROM audit_log WHERE action = 'login'").at || null,
      };
    },
    /** Todas las bases abiertas, con su archivo (para las copias de seguridad). */
    databases: () => all().map((c) => ({ company: c, db: dbOf(c), file: fileOf(c) })),

    /** Empresa del usuario con ese email (los emails son únicos en toda la instalación). */
    byEmail(email) {
      for (const c of all()) {
        if (dbOf(c).prepare('SELECT 1 FROM users WHERE email = ? AND active = 1').get(String(email))) return withDb(c);
      }
      return null;
    },

    // shortcut: recorre las empresas en cada pedido; si pasan de unas decenas, guardar las claves en el registro.
    byApiKey(key) {
      if (!key) return null;
      const k = Buffer.from(String(key));
      for (const c of all()) {
        const expected = Buffer.from(String(getSetting(dbOf(c), 'api_key') || ''));
        if (expected.length === k.length && crypto.timingSafeEqual(expected, k)) return withDb(c);
      }
      return null;
    },

    emailTaken(email, exceptId) {
      return all().some((c) => c.id !== exceptId && dbOf(c).prepare('SELECT 1 FROM users WHERE email = ?').get(String(email).toLowerCase()));
    },

    /** Alta de una empresa nueva con su primer administrador. Devuelve la contraseña inicial (se cambia al entrar). */
    create({ name, country, admin_name, admin_email, business_mode }) {
      name = String(name || '').trim().slice(0, 120);
      const email = String(admin_email || '').trim().toLowerCase();
      if (!name) fail(400, 'Falta el nombre de la empresa');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'El email del administrador no es válido');
      if (platform.emailTaken(email)) fail(409, 'Ese email ya lo usa un usuario de otra empresa');
      if (!Object.hasOwn(COUNTRY_PRESETS, country)) country = 'AR'; // "constructor" y similares no son países
      const preset = COUNTRY_PRESETS[country];

      const baseSlug =
        name
          .normalize('NFD')
          .replace(/[̀-ͯ]/g, '')
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .slice(0, 40)
          .replace(/^-|-$/g, '') || 'empresa'; // el guion se saca después de cortar: un subdominio no puede terminar en guion
      let slug = baseSlug;
      for (let i = 2; RESERVED.has(slug) || reg.prepare('SELECT 1 FROM companies WHERE slug = ?').get(slug); i++) slug = `${baseSlug}-${i}`;

      const dbFile = path.join('empresas', `${slug}.db`);
      if (fs.existsSync(path.resolve(dir, dbFile))) fail(409, 'Ya hay una base de datos con ese nombre en el servidor');
      const db = openDb(path.resolve(dir, dbFile));
      setSetting(db, 'company_name', name);
      setSetting(db, 'country', country);
      for (const k of ['currency', 'locale', 'tax_name', 'tax_rate', 'tax_id_label']) setSetting(db, k, preset[k]);
      // Los valores de fábrica son de la agencia de Ushuaia: la empresa nueva los completa con los suyos.
      setSetting(db, 'jurisdiction', '');
      setSetting(db, 'jurisdiction_en', '');
      setSetting(db, 'webform_allowed_origins', '');
      setSetting(db, 'webform_enabled', '0'); // se activa cuando la empresa carga su sitio web autorizado
      // Tipo de negocio: alquiler turístico (por defecto) o autos de trabajo para choferes de apps (src/choferes.js).
      if (business_mode === 'choferes') setSetting(db, 'business_mode', 'choferes');

      const password = initialPassword(email);
      db.prepare("INSERT INTO users (name, email, password_hash, role, must_change_password) VALUES (?, ?, ?, 'admin', 1)").run(
        String(admin_name || 'Administrador').slice(0, 120),
        email,
        hashPassword(password),
      );
      const r = reg.prepare('INSERT INTO companies (slug, name, db_file) VALUES (?, ?, ?)').run(slug, name, dbFile.split(path.sep).join('/'));
      open.set(Number(r.lastInsertRowid), db);
      return { company: { id: Number(r.lastInsertRowid), slug, name, address: addressOf({ slug }) }, admin: { email, password } };
    },

    /**
     * Datos de una agencia que cambia el dueño de Floty: nombre, tipo de negocio, logo y su administrador
     * (el primero: nombre y email). La dirección (subdominio) no cambia, para no romper los links ya mandados.
     */
    updateProfile(id, { name, business_mode, pay_modes, pro_features, logo, admin_name, admin_email, neo_host, neo_client_id, neo_client_secret, callbell_token, callbell_template, callbell_channel } = {}) {
      const c = platform.get(id);
      if (!c) fail(404, 'Empresa inexistente');
      for (const v of [callbell_template, callbell_channel]) {
        if (v && !/^[0-9a-f-]{32,36}$/i.test(String(v).trim())) fail(400, 'Los identificadores de Callbell (plantilla y canal) son un código de 32 letras y números');
      }
      if (neo_host && !String(neo_host).trim().toLowerCase().startsWith('https://')) fail(400, 'La dirección del banco tiene que empezar con https://');
      const admin = c.db.prepare("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1").get();
      if (name !== undefined) {
        name = String(name || '').trim().slice(0, 120);
        if (!name) fail(400, 'Falta el nombre de la empresa');
      }
      if (business_mode !== undefined && !['turismo', 'choferes'].includes(business_mode)) fail(400, 'Tipo de negocio inválido');
      if (logo !== undefined && logo !== null && logo !== '' && (!LOGO.test(logo) || logo.length > LOGO_MAX)) fail(400, 'El logo tiene que ser una imagen PNG, JPG o WEBP chica');
      let email;
      if (admin_email !== undefined && admin) {
        email = String(admin_email || '').trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'El email del administrador no es válido');
        if (email !== admin.email && (platform.emailTaken(email) || c.db.prepare('SELECT 1 FROM users WHERE email = ? AND id <> ?').get(email, admin.id))) {
          fail(409, 'Ese email ya lo usa otro usuario');
        }
      }
      if (name !== undefined) {
        reg.prepare('UPDATE companies SET name = ? WHERE id = ?').run(name, c.id);
        setSetting(c.db, 'company_name', name);
      }
      if (business_mode !== undefined) setSetting(c.db, 'business_mode', business_mode);
      if (pay_modes !== undefined) setSetting(c.db, 'pay_modes', Number(pay_modes) ? '1' : '0');
      if (pro_features !== undefined) {
        // La primera vez arranca con valores de ejemplo, para probarlas enseguida; la agencia los cambia en Configuración.
        if (Number(pro_features) && getSetting(c.db, 'turnaround_minutes') === '0' && !getSetting(c.db, 'dynamic_pricing_rules')) {
          setSetting(c.db, 'turnaround_minutes', '120');
          setSetting(c.db, 'dynamic_pricing_rules', '70:10, 90:20');
        }
        setSetting(c.db, 'pro_features', Number(pro_features) ? '1' : '0');
      }
      // Banco de la agencia: la conexión es sólo de la agencia que tiene sus tres datos cargados.
      if (neo_host !== undefined) setSetting(c.db, 'neo_host', String(neo_host || '').trim().replace(/\/+$/, ''));
      if (neo_client_id !== undefined) setSetting(c.db, 'neo_client_id', String(neo_client_id || '').trim());
      // La clave: vacía = dejar la que está; "-" = borrarla.
      if (neo_client_secret) setSetting(c.db, 'neo_client_secret', neo_client_secret === '-' ? '' : String(neo_client_secret).trim());
      // Callbell: la clave, igual que la del banco (vacía = dejar la que está; "-" = borrarla).
      if (callbell_token) setSetting(c.db, 'callbell_token', callbell_token === '-' ? '' : String(callbell_token).trim());
      if (callbell_template !== undefined) setSetting(c.db, 'callbell_template', String(callbell_template || '').trim());
      if (callbell_channel !== undefined) setSetting(c.db, 'callbell_channel', String(callbell_channel || '').trim());
      if (logo !== undefined) setSetting(c.db, 'company_logo', logo || '');
      if (admin && admin_name !== undefined) c.db.prepare('UPDATE users SET name = ? WHERE id = ?').run(String(admin_name || 'Administrador').trim().slice(0, 120) || 'Administrador', admin.id);
      if (admin && email && email !== admin.email) c.db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, admin.id);
      return { id: c.id, ...platform.stats(c.id), name: name ?? c.name };
    },

    /** Contraseña inicial nueva para el administrador de una agencia (la cambia al entrar). Cierra sus sesiones abiertas. */
    resetAdminPassword(id) {
      const c = platform.get(id);
      if (!c) fail(404, 'Empresa inexistente');
      const admin = c.db.prepare("SELECT * FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1").get();
      if (!admin) fail(404, 'La agencia no tiene un administrador activo');
      const password = initialPassword(admin.email);
      c.db.prepare('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?').run(hashPassword(password), admin.id);
      c.db.prepare('DELETE FROM sessions WHERE user_id = ?').run(admin.id);
      return { email: admin.email, password, address: addressOf(c) };
    },

    /**
     * Da de baja una agencia: deja de entrar y sale del panel. Su base queda en el disco (no se borra nada),
     * por si hay que recuperarla. Libera su dominio propio; el subdominio no se reusa.
     */
    remove(id) {
      const c = platform.get(id);
      if (!c) fail(404, 'Empresa inexistente');
      if (c.principal) fail(400, 'La empresa principal no se puede eliminar');
      c.db.prepare('DELETE FROM sessions').run();
      reg.prepare('UPDATE companies SET active = 0, domain = NULL WHERE id = ?').run(c.id);
      c.db.close();
      open.delete(c.id);
      return { id: c.id, name: c.name };
    },

    close() {
      for (const db of open.values()) db.close();
      reg.close();
    },

    /** Carpeta de fotos de cada empresa: la principal sigue usando la de siempre. */
    uploadsDir: (c, principalUploads) => (c.id === PRINCIPAL_ID ? principalUploads : path.join(dir, 'empresas', `${c.slug}-archivos`)),
  };
  return platform;
}

module.exports = { openPlatform, PRINCIPAL_ID, initialPassword };
