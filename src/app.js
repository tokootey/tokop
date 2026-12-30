'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { DEFAULT_PASSWORD, login, logout, requireUser, requirePasswordChanged, changePassword, hashPassword, verifyPassword, audit } = require('./auth');
const { securityHeaders, httpsRedirect, sameOrigin } = require('./security');
const { catalogRoutes } = require('./routes/catalog');
const { operationsRoutes } = require('./routes/operations');
const { adminRoutes } = require('./routes/admin');
const { publicRoutes } = require('./routes/public');
const { webformRoutes } = require('./routes/webform');
const { chatRoutes } = require('./routes/chat');
const { fileRoutes } = require('./routes/files');
const { importRoutes } = require('./routes/importer');
const { statsRoutes, computeStats } = require('./routes/stats');
const { HttpError, fail } = require('./util');
const { zoned, getSetting } = require('./db');
const { backupStatus } = require('./backup');
const { COMPANY_FIELDS } = require('./owner-book');
const { hotelRoutes } = require('./hotel');
const { deliveryPublicRoutes } = require('./routes/delivery-public');
const neopayment = require('./neopayment');
const whatsapp = require('./whatsapp');
const { demandExample } = require('./demand-example');
const { log: reservationLog } = require('./reservations');
const { auxiliarGuard, contableGuard, notesGuard } = require('./auxiliar');

/** Crea el usuario administrador inicial si no hay ninguno. */
function ensureAdmin(db) {
  const n = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  if (n > 0) {
    // Instalaciones anteriores: quien siga con la contraseña de fábrica tiene que cambiarla.
    for (const u of db.prepare('SELECT id, password_hash FROM users WHERE must_change_password = 0').all()) {
      if (verifyPassword(DEFAULT_PASSWORD, u.password_hash)) db.prepare('UPDATE users SET must_change_password = 1 WHERE id = ?').run(u.id);
    }
    return null;
  }
  const email = (process.env.ADMIN_EMAIL || 'admin@rentacar.local').toLowerCase();
  const password = process.env.ADMIN_PASSWORD || DEFAULT_PASSWORD;
  // Con la contraseña de fábrica, el primer ingreso obliga a cambiarla.
  db.prepare("INSERT INTO users (name, email, password_hash, role, must_change_password) VALUES ('Administrador', ?, ?, 'admin', ?)").run(
    email,
    hashPassword(password),
    password === DEFAULT_PASSWORD ? 1 : 0,
  );
  return { email, password };
}

// TRUST_PROXY=1 (Render, Nginx): cantidad de proxies delante. Un número tiene que pasarse como número,
// si no Express lo toma como una dirección IP y no confía en ningún proxy.
function trustProxy(app) {
  const tp = process.env.TRUST_PROXY;
  if (tp) app.set('trust proxy', /^\d+$/.test(tp) ? Number(tp) : tp === 'true' ? true : tp);
}

function errorHandler(err, _req, res, _next) {
  if (err.type === 'entity.too.large') return res.status(413).json({ error: 'El archivo es demasiado grande (máximo 10 MB)' });
  if (err instanceof SyntaxError) return res.status(400).json({ error: 'JSON inválido' });
  if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, details: err.details });
  if (err.status === 400 || err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Pedido inválido' });
  if (/UNIQUE constraint/i.test(err.message)) return res.status(409).json({ error: 'Ya existe un registro con ese código / dato único' });
  if (/FOREIGN KEY/i.test(err.message)) return res.status(409).json({ error: 'Referencia inválida o registro en uso' });
  // El detalle queda en el registro del servidor; al navegador no se le muestran datos internos.
  console.error(err);
  res.status(500).json({ error: 'Error interno. Si se repite, avisale al administrador.' });
}

/**
 * La API de una empresa: todas las rutas trabajan sólo con la base `db` de esa empresa.
 * `company` y `platform` existen sólo en una instalación con varias empresas.
 */
function companyApi(db, { uploadsDir, company, platform }) {
  const app = express();
  app.disable('x-powered-by');
  trustProxy(app);
  app.use(zoned(db)); // zona horaria de la agencia, para todas sus rutas
  const prefix = company ? `${company.id}.` : '';
  const emailTaken = platform ? (email) => platform.emailTaken(email, company.id) : () => false;

  const publicQuery = company && !company.principal ? `?empresa=${company.slug}` : '';
  app.use('/api/public/webform', webformRoutes(db, { publicQuery }));
  app.use('/api/public/chat', chatRoutes(db, { publicQuery, uploadsDir }));
  app.use('/api/public/v1', publicRoutes(db, { publicQuery }));
  app.use('/api/public/hotel', hotelRoutes(db, reservationLog));
  app.use('/api/public/entrega', deliveryPublicRoutes(db, uploadsDir));
  // Aviso del banco: un cliente pagó su link. Del aviso sólo se toma el código del link; lo demás se le pregunta al banco.
  app.post('/api/public/pagos/neopayment', async (req, res) => {
    await neopayment.settle(db, neopayment.noticeSlug(req.body));
    res.json({ ok: true });
  });

  // Avisos de entrega de WhatsApp (Meta). La clave va en la dirección y también es el token de verificación.
  const hookKey = (given) => {
    const sha = (v) => crypto.createHash('sha256').update(String(v || '')).digest();
    const key = getSetting(db, 'wa_hook_key');
    return Boolean(key) && crypto.timingSafeEqual(sha(given), sha(key));
  };
  app.get('/api/public/whatsapp', (req, res) => {
    if (!hookKey(req.query['hub.verify_token'])) throw new HttpError(403, 'Clave inválida');
    res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  });
  app.post('/api/public/whatsapp', (req, res) => {
    if (!hookKey(req.query.clave)) throw new HttpError(403, 'Clave inválida');
    whatsapp.undelivered(db, req.body);
    res.json({ ok: true });
  });

  app.post('/api/auth/login', sameOrigin, (req, res) => res.json(login(db, req, res, prefix)));
  const auth = requireUser(db);
  // La empresa va con el usuario: la pantalla la usa para armar los códigos del sitio web y la pestaña "Empresas".
  const companyInfo = (req) =>
    company
      ? {
          // El dominio se lee cada vez: el dueño de Floty lo puede cargar con el servidor andando.
          company: { slug: company.slug, name: company.name, principal: company.principal, domain: (platform && platform.get(company.id) || company).domain || null },
          platform_admin: isFlotyOwner(req.user, company),
          // Dueño declarado en FLOTY_OWNERS: ve solo el panel administrativo, sin las pantallas del rent a car.
          owner_mode: isFlotyOwner(req.user, company) && flotyOwners().length > 0,
        }
      : {};
  app.get('/api/auth/me', auth, (req, res) => res.json({ ...req.user, ...companyInfo(req) }));
  app.post('/api/auth/logout', sameOrigin, auth, (req, res) => {
    logout(db, req, res);
    res.json({ ok: true });
  });
  app.post('/api/auth/password', sameOrigin, auth, (req, res) => {
    changePassword(db, req);
    res.json({ ok: true });
  });
  const guarded = [sameOrigin, auth, requirePasswordChanged];
  if (platform) app.use('/api/platform', guarded, platformRoutes(platform, company));
  app.use(
    '/api',
    guarded,
    auxiliarGuard(db),
    contableGuard(),
    notesGuard(db),
    catalogRoutes(db, { uploadsDir }),
    operationsRoutes(db, { publicQuery }),
    fileRoutes(db, uploadsDir),
    adminRoutes(db, { emailTaken, publicQuery }),
    importRoutes(db),
    statsRoutes(db),
  );
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Ruta inexistente')));
  app.use(errorHandler);
  return app;
}

/**
 * Dueño de Floty: quien maneja las empresas y sus dominios (el "Panel de Floty").
 * Con FLOTY_OWNERS (emails separados por coma) sólo esos usuarios; sin ella, cualquier administrador
 * de la empresa principal, como hasta ahora. Los administradores de las agencias nunca.
 */
const flotyOwners = () =>
  String(process.env.FLOTY_OWNERS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

function isFlotyOwner(user, company) {
  if (!user || !company || !company.principal || user.role !== 'admin') return false;
  const owners = flotyOwners();
  return owners.length === 0 || owners.includes(String(user.email).toLowerCase());
}

const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k] ?? null]));

/** Espacio del disco donde están los datos (en Render, el disco de 5 GB). */
function diskStatus(dir) {
  try {
    const s = fs.statfsSync(dir);
    const total = s.blocks * s.bsize;
    return { total, used: total - s.bfree * s.bsize };
  } catch {
    return null; // sistema sin statfs: el panel no muestra el disco
  }
}

/** Panel de Floty: alta de empresas y sus dominios. Sólo el dueño de Floty. */
function platformRoutes(platform, company) {
  const router = express.Router();
  router.use((req, _res, next) => next(isFlotyOwner(req.user, company) ? null : new HttpError(403, 'Sólo el dueño de Floty maneja las empresas')));
  router.get('/companies', (_req, res) =>
    res.json(platform.list().map(({ id, slug, name, created_at, principal, domain, address }) => ({ id, slug, name, created_at, principal, domain, address }))),
  );
  // Todo lo del panel en un pedido: cada agencia con su uso, ficha y abono, los vencimientos del dueño,
  // las copias de seguridad y el disco.
  const { book } = platform;
  router.get('/overview', (_req, res) =>
    res.json({
      floty_domain: process.env.FLOTY_DOMAIN || null,
      backups: backupStatus(),
      disk: diskStatus(platform.dir),
      reminders: book.reminders().map((r) => ({ ...r, payments: book.payments('reminder', r.id, 3) })),
      expenses: book.expenses(),
      companies: platform.list().map((c) => ({
        ...pick(c, ['id', 'slug', 'name', 'created_at', 'principal', 'domain', 'address', ...COMPANY_FIELDS]),
        ...platform.stats(c.id),
        payments: book.payments('company', c.id, 6),
      })),
    }),
  );
  router.post('/reminders', (req, res) => res.status(201).json(book.addReminder(req.body)));
  router.put('/reminders/:id', (req, res) => res.json(book.updateReminder(req.params.id, req.body)));
  router.delete('/reminders/:id', (req, res) => res.json(book.removeReminder(req.params.id)));
  router.post('/reminders/:id/paid', (req, res) => res.json(book.payReminder(req.params.id, req.body)));
  router.post('/expenses', (req, res) => res.status(201).json(book.addExpense(req.body)));
  router.put('/expenses/:id', (req, res) => res.json(book.updateExpense(req.params.id, req.body)));
  router.delete('/expenses/:id', (req, res) => res.json(book.removeExpense(req.params.id)));
  router.put('/companies/:id/account', (req, res) => res.json(book.updateCompany(req.params.id, req.body)));
  router.post('/companies/:id/paid', (req, res) => res.json(book.payCompany(req.params.id, req.body)));
  router.post('/payments/:id/undo', (req, res) => res.json(book.undoPayment(req.params.id)));
  // ¿La dirección de la agencia responde? Se prueba desde el servidor, como entraría un cliente.
  router.post('/companies/:id/check', async (req, res) => {
    const c = platform.list().find((x) => x.id === Number(req.params.id));
    if (!c) fail(404, 'Empresa inexistente');
    if (!c.address) return res.json({ ok: null, reason: 'Sin dirección propia todavía' });
    const started = Date.now();
    try {
      const r = await fetch(`${c.address}/api/health`, { signal: AbortSignal.timeout(8000), redirect: 'manual' });
      res.json({ ok: r.ok, status: r.status, ms: Date.now() - started });
    } catch (err) {
      res.json({ ok: false, reason: err.name === 'TimeoutError' ? 'No contestó en 8 segundos' : 'No se pudo conectar' });
    }
  });
  router.post('/companies', (req, res) => res.status(201).json(platform.create(req.body || {})));
  router.put('/companies/:id/domain', (req, res) => res.json(platform.setDomain(req.params.id, (req.body || {}).domain)));
  router.put('/companies/:id/profile', (req, res) => {
    const r = platform.updateProfile(req.params.id, req.body || {});
    audit(company.db, req, 'agencia_modificada', `empresa #${req.params.id}`);
    res.json(r);
  });
  // La contraseña nueva se muestra una sola vez: no queda guardada en ningún lado.
  router.post('/companies/:id/reset-password', (req, res) => {
    const r = platform.resetAdminPassword(req.params.id);
    audit(company.db, req, 'agencia_nueva_contrasena', `empresa #${req.params.id}`);
    res.json(r);
  });
  router.delete('/companies/:id', (req, res) => {
    const r = platform.remove(req.params.id);
    audit(company.db, req, 'agencia_eliminada', `empresa #${r.id} (${r.name})`);
    res.json(r);
  });
  // Caso de ejemplo para presentar los precios según disponibilidad. Sólo se carga en una agencia vacía.
  router.post('/companies/:id/demand-example', (req, res) => {
    const c = platform.list().find((x) => x.id === Number(req.params.id));
    if (!c) fail(404, 'Empresa inexistente');
    const scenarios = demandExample(platform.get(c.id).db);
    audit(company.db, req, 'agencia_ejemplo_precios', `empresa #${c.id}`);
    res.json({ scenarios, booking_url: c.address ? `${c.address}/reservar` : `/reservar?empresa=${encodeURIComponent(c.slug)}` });
  });
  // Antes de que una agencia empiece a usar el sistema: borra las pruebas que se le indiquen (reservas con sus
  // contratos y pagos, autos, categorías, clientes). Todo o nada: si algo sigue en uso, no se borra nada.
  // shortcut: las fotos y archivos de esas reservas quedan en el disco; limpiarlos si llega a pesar.
  router.post('/companies/:id/purge', (req, res) => {
    const c = platform.get(req.params.id);
    if (!c) fail(404, 'Empresa inexistente');
    const deleted = {};
    c.db.exec('BEGIN');
    try {
      for (const table of ['reservations', 'vehicles', 'categories', 'customers']) {
        const del = c.db.prepare(`DELETE FROM ${table} WHERE id = ?`);
        deleted[table] = [].concat((req.body || {})[table] || []).reduce((n, id) => n + del.run(Number(id)).changes, 0);
      }
      c.db.exec('COMMIT');
    } catch (err) {
      c.db.exec('ROLLBACK');
      if (/FOREIGN KEY/i.test(err.message)) fail(409, 'No se borró nada: algo de la lista todavía tiene registros asociados');
      throw err;
    }
    audit(company.db, req, 'agencia_pruebas_borradas', `empresa #${c.id}: ${JSON.stringify(deleted)}`);
    res.json({ deleted });
  });
  // Estadísticas de una agencia (las mismas que ve su administrador), sin entrar a su cuenta.
  router.get('/companies/:id/stats', (req, res) => {
    const c = platform.get(req.params.id);
    if (!c) fail(404, 'Empresa inexistente');
    res.json({ company: { id: c.id, name: c.name }, ...computeStats(c.db, req.query) });
  });
  return router;
}

/**
 * Anota en el registro del servidor las respuestas de más de 300 KB, para saber qué consume el ancho de banda
 * (el hosting sólo muestra el total). Sin datos de clientes: tamaño, ruta y número de empresa.
 */
const HEAVY_BYTES = 300 * 1024;
function heavyLog(req, res, next) {
  const sock = req.socket;
  if (!sock) return next(); // la demo del navegador no tiene conexión que medir
  const start = sock.bytesWritten;
  // 'close' y no 'finish': una descarga cortada a la mitad también gastó ancho de banda.
  res.on('close', () => {
    // shortcut: mide antes de la compresión del hosting (el texto pesa menos al salir; fotos y videos, igual). Alcanza para ver cuál es la ruta pesada.
    const bytes = sock.bytesWritten - start;
    if (bytes < HEAVY_BYTES) return;
    const m = String(req.get('cookie') || '').match(/(?:^|;\s*)rc_session=(\d+)\./);
    // Los links de los clientes llevan un token en la dirección: no se anota.
    console.log(`[respuesta pesada] ${Math.round(bytes / 1024)} KB ${res.statusCode} ${req.method} ${req.hostname}${req.path.replace(/[\w-]{20,}/g, ':token')} empresa=${m ? m[1] : '-'}`);
  });
  next();
}

/**
 * @param {object} [options]
 * @param {string} [options.uploadsDir] carpeta de fotos y documentos (por defecto, junto a la base de datos).
 * @param {object} [options.platform] registro de empresas (src/platform.js). Sin él, la app atiende una sola empresa
 *   con `db` (así funcionan la demo del navegador y las pruebas).
 */
function createApp(db, options = {}) {
  const uploadsDir =
    options.uploadsDir ||
    process.env.UPLOADS_DIR ||
    path.join(path.dirname(process.env.DB_FILE || path.join(__dirname, '..', 'data', 'rentacar.db')), 'uploads');
  const { platform } = options;
  const app = express();
  app.disable('x-powered-by');
  trustProxy(app);
  app.use('/api/public/pagos/neopayment', neopayment.noticeLog); // antes de la redirección: un aviso por http también tiene que quedar anotado
  app.use(httpsRedirect);
  app.use(securityHeaders);
  app.use(heavyLog);
  // Las importaciones de planillas traen más datos: su cuerpo se lee recién después de verificar la sesión.
  const json = express.json({ limit: '1mb' });
  app.use((req, res, next) => (req.path.startsWith('/api/import/') ? next() : json(req, res, next)));

  // CORS sólo para la API pública (el cotizador puede llamarla desde el navegador).
  app.use('/api/public', (req, res, next) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-API-Key');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });

  // Huella de las pantallas al arrancar: si cambian en disco (se bajó una versión nueva encima),
  // este proceso quedó viejo y hay que reiniciarlo.
  const uiFile = path.join(__dirname, '..', 'public', 'app.js');
  const uiHash = () => {
    try {
      return require('node:crypto').createHash('sha1').update(require('node:fs').readFileSync(uiFile)).digest('hex');
    } catch {
      return null;
    }
  };
  const bootHash = uiHash();
  app.get('/api/health', (_req, res) => res.json({ ok: true, stale: bootHash !== uiHash() }));

  // Cada pedido va a la API de su empresa.
  const apis = new Map();
  const apiOf = (c) => {
    if (!apis.has(c.id)) apis.set(c.id, companyApi(c.db, { uploadsDir: platform.uploadsDir(c, uploadsDir), company: c, platform }));
    return apis.get(c.id);
  };
  const single = platform ? null : companyApi(db, { uploadsDir });
  const COOKIE_COMPANY = /(?:^|;\s*)rc_session=(\d+)\./;
  const companyFor = (req) => {
    // Entrando por la dirección de una empresa (su subdominio o su dominio propio), todo va a esa empresa:
    // un usuario o una sesión de otra no existen ahí.
    const byHost = platform.byHost(req.hostname);
    if (byHost) return byHost;
    const p = req.path;
    if (p === '/api/auth/login') return platform.byEmail(String((req.body && req.body.email) || '').trim().toLowerCase()) || platform.principal();
    if (p.startsWith('/api/public/v1/')) return platform.byApiKey(req.get('x-api-key')) || platform.principal();
    if (p.startsWith('/api/public/')) {
      // Formulario web y asistente: la empresa va en la dirección (?empresa=...); sin ella, la principal.
      if (!req.query.empresa) return platform.principal();
      return platform.bySlug(req.query.empresa) || fail(404, 'Empresa inexistente');
    }
    // Sesión: la cookie lleva el número de empresa delante del token. Las sesiones anteriores son de la principal.
    const m = String(req.get('cookie') || '').match(COOKIE_COMPANY);
    return (m && platform.get(m[1])) || platform.principal();
  };
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api/')) return next();
    if (single) return single(req, res, next);
    let c;
    try {
      c = companyFor(req);
    } catch (e) {
      return next(e);
    }
    apiOf(c)(req, res, next);
  });

  // Librerías para generar el contrato en PDF en el navegador (servidas desde la app: la política de seguridad no admite otros sitios).
  const vendor = {
    'jspdf.umd.min.js': path.join(path.dirname(require.resolve('jspdf')), 'jspdf.umd.min.js'),
    'jspdf.plugin.autotable.min.js': path.join(path.dirname(require.resolve('jspdf-autotable')), 'jspdf.plugin.autotable.min.js'),
  };
  app.get('/vendor/:file', (req, res, next) => (vendor[req.params.file] ? res.sendFile(vendor[req.params.file]) : next()));
  // index: false para que la portada también salga por indexHtml() (con la versión en sus archivos).
  app.use(express.static(path.join(__dirname, '..', 'public'), { index: false }));
  // Links que recibe el cliente: la vista previa de WhatsApp lee el título sin ejecutar la página, así que va el nombre de la agencia y no el de Floty.
  const indexFile = path.join(__dirname, '..', 'public', 'index.html');
  // Los archivos propios llevan la versión en la dirección: Cloudflare hace que el navegador los guarde 4 horas
  // y, sin esto, una versión nueva tardaba ese tiempo en verse. Cambia en cada arranque (cada publicación reinicia).
  const assetV = Date.now().toString(36);
  const indexHtml = () => fs.readFileSync(indexFile, 'utf8').replace(/(src|href)="\/(app\.js|neutro\.js|i18n\.js|contract-pdf\.js|styles\.css)"/g, `$1="/$2?v=${assetV}"`);
  // La agencia de la página, para marcarla si tiene el español de Panamá (public/neutro.js). Sin agencia, sale como siempre.
  const pageDb = (req) => {
    const c = platform ? platform.byHost(req.hostname) || (req.query.empresa && platform.bySlug(String(req.query.empresa))) || platform.principal() : null;
    return c ? c.db : db;
  };
  const pageHtml = (req) => {
    let neutral = false;
    try {
      neutral = require('./db').getSetting(pageDb(req), 'neutral_spanish') === '1';
    } catch {
      // Sin agencia no hay ajuste.
    }
    return neutral ? indexHtml().replace('<html lang="es"', '<html lang="es" data-neutro') : indexHtml();
  };
  app.get(/^\/(firmar|fotos|devolucion|tarjeta|datos|pagos|hotel|reservar)(\/|$)/, (req, res) => {
    let name = '';
    try {
      name = String(require('./db').getSetting(pageDb(req), 'company_name') || '');
    } catch {
      // Sin nombre, queda el título neutro.
    }
    const safe = name.replace(/[<>&"]/g, (ch) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[ch]) || 'Tu alquiler';
    res.set('Cache-Control', 'no-cache').type('html').send(pageHtml(req).replace(/<title>[^<]*<\/title>/, `<title>${safe}</title>`));
  });
  app.get(/^\/(?!api\/).*/, (req, res) => res.set('Cache-Control', 'no-cache').type('html').send(pageHtml(req)));

  // eslint-disable-next-line no-unused-vars
  app.use(errorHandler);

  return app;
}

module.exports = { createApp, ensureAdmin, heavyLog };
