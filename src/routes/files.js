'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { fail, nowLocal, tx } = require('../util');
const { zoned, getSettings } = require('../db');
const { audit, requireAdmin } = require('../auth');
const payproofs = require('../payproofs');

/** Tipos aceptados: fotos de celular (incluidas las HEIC de iPhone) y PDF. */
const TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
  // Videos de la inspección (ajuste inspection_videos): los graba el celular en MP4, MOV (iPhone) o WebM.
  'video/mp4': 'mp4',
  'video/quicktime': 'mov',
  'video/webm': 'webm',
};
const STAGES = ['entrega', 'devolucion', 'contrato', 'firmado', 'otro', 'turno', 'cambio_auto']; // firmado: foto del contrato firmado en papel

/** Comprueba por los primeros bytes que el archivo sea realmente del tipo que dice ser. */
function looksLike(mime, b) {
  const ascii = (from, to) => Buffer.from(b.subarray(from, to)).toString('latin1');
  switch (mime) {
    case 'image/jpeg':
      return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;
    case 'image/png':
      return ascii(0, 8) === '\x89PNG\r\n\x1a\n';
    case 'image/webp':
      return ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP';
    case 'image/heic':
    case 'image/heif':
      return ascii(4, 8) === 'ftyp';
    case 'application/pdf':
      return ascii(0, 5) === '%PDF-';
    case 'video/mp4':
    case 'video/quicktime':
      return ascii(4, 8) === 'ftyp';
    case 'video/webm':
      return b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
    default:
      return false;
  }
}
// El panel achica las fotos antes de mandarlas (~250 KB); 1 MB deja margen. Los PDF de contratos van aparte.
const MAX_PHOTO = 1024 * 1024;
const MAX_PDF = 10 * 1024 * 1024;
// Videos: pesan mucho y el disco es uno solo para todas las agencias. Tope por video, por reserva, y no se aceptan si queda poco lugar.
const MAX_VIDEO = 40 * 1024 * 1024;
const MAX_VIDEOS = 4;
const MIN_FREE_FOR_VIDEO = 1024 * 1024 * 1024;

/** Valida el archivo recibido (tipo declarado, que lo sea de verdad y tamaño) y devuelve su tipo. */
function uploadedType(req, { video = false } = {}) {
  const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
  // Los videos sólo entran por las fotos del alquiler (quien llama lo pide con `video`); en documentos del cliente y links públicos, no.
  if (!TYPES[mime] || (mime.startsWith('video/') && !video)) fail(415, 'Formato no admitido: subí fotos (JPG, PNG, HEIC) o PDF');
  if (!Buffer.isBuffer(req.body) || !req.body.length) fail(400, 'El archivo está vacío');
  if (!looksLike(mime, req.body)) fail(415, 'El archivo no es una foto, un PDF o un video válido');
  if (mime === 'application/pdf' && req.body.length > MAX_PDF) fail(413, 'El archivo es demasiado grande (máximo 10 MB)'); // el mismo aviso que daba el tope general (app.js)
  if (mime.startsWith('image/') && req.body.length > MAX_PHOTO) {
    fail(413, 'La foto pesa más de 1 MB. Subila desde el panel, que la achica sola.');
  }
  return mime;
}

// Documentos de la persona (no del alquiler): se cargan una vez y sirven para todas sus reservas.
// "conductor": la licencia de otra persona que también maneja; puede haber varios, cada uno con su nombre.
const DOC_KINDS = ['carnet_frente', 'carnet_dorso', 'dni_frente', 'dni_dorso', 'pasaporte', 'conductor'];
const MAX_DRIVERS = 10;

/** Borra los documentos de un cliente (al anonimizarlo o borrarlo): las filas y los archivos. */
function removeCustomerDocuments(db, uploadsDir, customerId) {
  db.prepare('DELETE FROM customer_files WHERE customer_id = ?').run(Number(customerId));
  fs.rmSync(path.join(uploadsDir, 'clientes', String(Number(customerId))), { recursive: true, force: true });
}

/** Borra del disco los papeles de un auto borrado (las filas se van con el auto). */
const removeVehicleFiles = (uploadsDir, vehicleId) => fs.rmSync(path.join(uploadsDir, 'autos', String(Number(vehicleId))), { recursive: true, force: true });

/** Manda un archivo guardado, aislado: un archivo manipulado no puede ejecutar código en la app. */
function sendStored(res, abs, f) {
  if (!fs.existsSync(abs)) fail(404, 'El archivo ya no está en el servidor');
  res.set('Content-Type', f.mime);
  res.set('Cache-Control', 'private, no-store');
  res.set('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
  res.set('Content-Disposition', `inline; filename="${encodeURIComponent(f.name)}"`);
  res.sendFile(path.resolve(abs)); // la carpeta puede venir relativa (DB_FILE relativo)
}

/** Guarda un documento ya validado en la ficha del cliente; uno por lugar: subir otro reemplaza al anterior (salvo los de otros conductores). userId vacío: lo subió el cliente con su link. */
function saveCustomerDocument(db, uploadsDir, customerId, { kind, name, mime, body, userId }) {
  const rel = path.join('clientes', String(customerId), `${kind}-${crypto.randomBytes(6).toString('hex')}.${TYPES[mime]}`);
  const abs = path.join(uploadsDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  const old = kind !== 'conductor' && db.prepare('SELECT * FROM customer_files WHERE customer_id = ? AND kind = ?').get(customerId, kind);
  let id;
  try {
    // Si la base falla, el documento anterior sigue como estaba y el archivo nuevo no queda suelto en el disco.
    id = tx(db, () => {
      if (old) db.prepare('DELETE FROM customer_files WHERE id = ?').run(old.id);
      return Number(
        db
          .prepare('INSERT INTO customer_files (customer_id, kind, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(customerId, kind, name || `${kind}.${TYPES[mime]}`, mime, body.length, rel, userId || null, nowLocal().replace('T', ' ')).lastInsertRowid,
      );
    });
  } catch (err) {
    fs.rmSync(abs, { force: true });
    throw err;
  }
  if (old) fs.rmSync(path.join(uploadsDir, old.path), { force: true });
  return db.prepare('SELECT id, kind, name, mime, size, created_at FROM customer_files WHERE id = ?').get(id);
}

/** Guarda un archivo ya validado en la reserva y lo deja en su historial. userId vacío: lo subió el cliente con su link. */
function saveReservationFile(db, uploadsDir, reservationId, { stage, name, mime, body, userId }) {
  const rel = path.join(String(reservationId), `${Date.now()}-${crypto.randomBytes(6).toString('hex')}.${TYPES[mime]}`);
  const abs = path.join(uploadsDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, body);
  let id;
  try {
    id = Number(
      db
        .prepare('INSERT INTO reservation_files (reservation_id, stage, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(reservationId, stage, name, mime, body.length, rel, userId || null, nowLocal().replace('T', ' ')).lastInsertRowid,
    );
  } catch (err) {
    fs.rmSync(abs, { force: true }); // la base falló: el archivo no queda suelto en el disco
    throw err;
  }
  db.prepare('INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, ?, ?)').run(reservationId, userId || null, 'archivo_subido', `${stage}: ${name}`);
  return db.prepare('SELECT id, stage, name, mime, size, created_at FROM reservation_files WHERE id = ?').get(id);
}

/** Pone (o saca, sin `body`) la foto de un auto o de una categoría: una sola, la nueva reemplaza a la anterior. */
function setCatalogPhoto(db, uploadsDir, table, row, mime, body) {
  // El nombre cambia con cada foto: sirve de versión para que el navegador no muestre la vieja.
  const rel = body ? path.join('catalogo', `${table}-${row.id}-${crypto.randomBytes(6).toString('hex')}.${TYPES[mime]}`) : null;
  if (rel) {
    fs.mkdirSync(path.join(uploadsDir, 'catalogo'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, rel), body);
  }
  db.prepare(`UPDATE ${table} SET photo = ? WHERE id = ?`).run(rel, row.id);
  // shortcut: al borrar el auto o la categoría su foto queda en el disco; limpiarla si llega a ocupar lugar.
  if (row.photo) fs.rmSync(path.join(uploadsDir, row.photo), { force: true });
  return rel;
}

/** Manda la foto de un auto o de una categoría (no es un dato privado: también sale en el link de reservas). */
function sendCatalogPhoto(res, uploadsDir, rel) {
  const abs = rel && path.join(uploadsDir, rel);
  if (!abs || !fs.existsSync(abs)) fail(404, 'Sin foto');
  res.set('Cache-Control', 'max-age=31536000, immutable');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(path.extname(abs)).sendFile(path.resolve(abs));
}

/** Ajuste inspection_videos: un video sólo entra si la agencia lo tiene prendido, la reserva no llegó al tope y queda lugar en el disco. */
function videoAllowed(db, uploadsDir, reservationId) {
  if (getSettings(db).inspection_videos !== '1') fail(415, 'Formato no admitido: subí fotos (JPG, PNG, HEIC) o PDF');
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM reservation_files WHERE reservation_id = ? AND mime LIKE 'video/%'").get(reservationId);
  if (n >= MAX_VIDEOS) fail(409, `Esta reserva ya tiene ${MAX_VIDEOS} videos: borrá uno para subir otro`);
  fs.mkdirSync(uploadsDir, { recursive: true });
  const disk = fs.statfsSync(uploadsDir);
  if (disk.bavail * disk.bsize < MIN_FREE_FOR_VIDEO) fail(507, 'Queda poco lugar en el servidor para videos: avisale a Floty. Las fotos se pueden seguir subiendo.');
}

/**
 * Fotos y documentación de cada alquiler (estado del auto en la entrega y en la devolución).
 * El archivo se envía tal cual en el cuerpo del POST, con su Content-Type; los datos van en la URL.
 */
function fileRoutes(db, uploadsDir) {
  const router = express.Router();

  const logAction = (reservationId, userId, action, detail) =>
    db.prepare('INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, ?, ?)').run(reservationId, userId || null, action, detail);

  router.post('/reservations/:id/files', express.raw({ type: () => true, limit: MAX_VIDEO }), zoned(db), (req, res) => {
    const r = db.prepare('SELECT id FROM reservations WHERE id = ?').get(Number(req.params.id));
    if (!r) fail(404, 'Reserva inexistente');
    const mime = uploadedType(req, { video: true });
    if (mime.startsWith('video/')) videoAllowed(db, uploadsDir, r.id);
    const stage = STAGES.includes(req.query.stage) ? req.query.stage : 'otro';
    const name = String(req.query.name || `foto.${TYPES[mime]}`).replace(/[\\/\r\n]/g, '_').slice(0, 120);
    res.status(201).json(saveReservationFile(db, uploadsDir, r.id, { stage, name, mime, body: req.body, userId: req.user.id }));
  });

  // Comprobante que sube la agencia por el chofer (gente que no usa el link): queda en Hoy para confirmar, igual que los del link.
  router.post('/reservations/:id/pay-proofs', express.raw({ type: () => true, limit: MAX_PDF }), zoned(db), (req, res) => {
    const { r, amount, method } = payproofs.uploadTarget(db, payproofs.link(db, req.params.id).pay_token, req.query);
    const mime = uploadedType(req);
    const file = saveReservationFile(db, uploadsDir, r.id, { stage: 'comprobante', name: `Comprobante ${method} ${amount}`, mime, body: req.body, userId: req.user.id });
    payproofs.addProof(db, r, { amount, method, fileId: file.id, userId: req.user.id });
    res.status(201).json({ ok: true });
  });

  router.get('/reservations/:id/files', (req, res) => {
    res.json(
      db.prepare('SELECT id, stage, name, mime, size, created_at FROM reservation_files WHERE reservation_id = ? ORDER BY id').all(Number(req.params.id)),
    );
  });

  router.get('/files/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM reservation_files WHERE id = ?').get(Number(req.params.id));
    if (!f) fail(404, 'Archivo inexistente');
    sendStored(res, path.join(uploadsDir, f.path), f);
  });

  // Ajuste admin_deletes: borrar fotos y documentos es sólo del administrador.
  const canDelete = (req, res, next) => (getSettings(db).admin_deletes === '1' ? requireAdmin(req, res, next) : next());
  router.delete('/files/:id', canDelete, (req, res) => {
    const f = db.prepare('SELECT * FROM reservation_files WHERE id = ?').get(Number(req.params.id));
    if (!f) fail(404, 'Archivo inexistente');
    db.prepare('DELETE FROM reservation_files WHERE id = ?').run(f.id);
    // Las fotos de un cambio de turno las comparten los dos alquileres: el archivo se borra con la última.
    if (!db.prepare('SELECT 1 FROM reservation_files WHERE path = ?').get(f.path)) fs.rmSync(path.join(uploadsDir, f.path), { force: true });
    logAction(f.reservation_id, req.user.id, 'archivo_borrado', `${f.stage}: ${f.name}`);
    audit(db, req, 'archivo_borrado', `reserva #${f.reservation_id}: ${f.name}`);
    res.status(204).end();
  });

  // Carnet, DNI o cédula y pasaporte del cliente: uno por lugar (frente y dorso); subir otro reemplaza al anterior. Los otros conductores se suman.
  const docOf = (id) => db.prepare('SELECT * FROM customer_files WHERE id = ?').get(Number(id));
  router.post('/customers/:id/documents', express.raw({ type: () => true, limit: MAX_PDF }), zoned(db), (req, res) => {
    const c = db.prepare('SELECT id, anonymized_at FROM customers WHERE id = ?').get(Number(req.params.id));
    if (!c) fail(404, 'Cliente inexistente');
    if (c.anonymized_at) fail(409, 'El cliente está anonimizado');
    const kind = req.query.kind;
    if (!DOC_KINDS.includes(kind)) fail(400, 'Documento inválido');
    const driver = kind === 'conductor';
    if (driver && String(req.query.name || '').trim().length < 3) fail(400, 'Escribí el nombre del conductor');
    if (driver && db.prepare("SELECT COUNT(*) AS n FROM customer_files WHERE customer_id = ? AND kind = 'conductor'").get(c.id).n >= MAX_DRIVERS) {
      fail(409, `Ya hay ${MAX_DRIVERS} conductores cargados`);
    }
    const mime = uploadedType(req);
    const name = String(req.query.name || `${kind}.${TYPES[mime]}`).replace(/[\\/\r\n]/g, '_').slice(0, 120);
    const file = saveCustomerDocument(db, uploadsDir, c.id, { kind, name, mime, body: req.body, userId: req.user.id });
    audit(db, req, 'documento_subido', `cliente #${c.id}: ${kind}`);
    res.status(201).json(file);
  });

  router.get('/customers/:id/documents', (req, res) => {
    res.json(db.prepare('SELECT id, kind, name, mime, size, created_at FROM customer_files WHERE customer_id = ? ORDER BY id').all(Number(req.params.id)));
  });

  router.get('/documents/:id', (req, res) => {
    const f = docOf(req.params.id);
    if (!f) fail(404, 'Archivo inexistente');
    sendStored(res, path.join(uploadsDir, f.path), f);
  });

  router.delete('/documents/:id', canDelete, (req, res) => {
    const f = docOf(req.params.id);
    if (!f) fail(404, 'Archivo inexistente');
    db.prepare('DELETE FROM customer_files WHERE id = ?').run(f.id);
    fs.rmSync(path.join(uploadsDir, f.path), { force: true });
    audit(db, req, 'documento_borrado', `cliente #${f.customer_id}: ${f.kind}`);
    res.status(204).end();
  });

  // Papeles de cada auto (póliza, cédula, inspección…): subir otro se suma, no reemplaza.
  router.post('/vehicles/:id/documents', express.raw({ type: () => true, limit: MAX_PDF }), zoned(db), (req, res) => {
    const v = db.prepare('SELECT id, plate FROM vehicles WHERE id = ?').get(Number(req.params.id));
    if (!v) fail(404, 'Auto inexistente');
    const mime = uploadedType(req);
    const name = String(req.query.name || `papel.${TYPES[mime]}`).replace(/[\\/\r\n]/g, '_').slice(0, 120);
    const rel = path.join('autos', String(v.id), `${crypto.randomBytes(6).toString('hex')}.${TYPES[mime]}`);
    fs.mkdirSync(path.join(uploadsDir, 'autos', String(v.id)), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, rel), req.body);
    const id = db
      .prepare('INSERT INTO vehicle_files (vehicle_id, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(v.id, name, mime, req.body.length, rel, req.user.id, nowLocal().replace('T', ' ')).lastInsertRowid;
    audit(db, req, 'papel_subido', `auto ${v.plate}: ${name}`);
    res.status(201).json(db.prepare('SELECT id, name, mime, size, created_at FROM vehicle_files WHERE id = ?').get(id));
  });

  router.get('/vehicles/:id/documents', (req, res) => {
    res.json(db.prepare('SELECT id, name, mime, size, created_at FROM vehicle_files WHERE vehicle_id = ? ORDER BY id DESC').all(Number(req.params.id)));
  });

  const paperOf = (id) =>
    db.prepare('SELECT f.*, v.plate FROM vehicle_files f JOIN vehicles v ON v.id = f.vehicle_id WHERE f.id = ?').get(Number(id)) || fail(404, 'Archivo inexistente');
  router.get('/vehicle-documents/:id', (req, res) => {
    const f = paperOf(req.params.id);
    sendStored(res, path.join(uploadsDir, f.path), f);
  });

  router.delete('/vehicle-documents/:id', canDelete, (req, res) => {
    const f = paperOf(req.params.id);
    db.prepare('DELETE FROM vehicle_files WHERE id = ?').run(f.id);
    fs.rmSync(path.join(uploadsDir, f.path), { force: true });
    audit(db, req, 'papel_borrado', `auto ${f.plate}: ${f.name}`);
    res.status(204).end();
  });

  // Foto de cada auto y de cada categoría. La del auto la carga cualquiera del mostrador; la de la categoría, el administrador (como las tarifas).
  for (const table of ['vehicles', 'categories']) {
    const guard = table === 'categories' ? [requireAdmin] : [];
    const row = (id) => db.prepare(`SELECT id, photo FROM ${table} WHERE id = ?`).get(Number(id)) || fail(404, 'No encontrado');
    router.post(`/${table}/:id/photo`, ...guard, express.raw({ type: () => true, limit: MAX_PHOTO }), (req, res) => {
      const r = row(req.params.id);
      const mime = uploadedType(req);
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) fail(415, 'Subí una foto JPG, PNG o WEBP'); // las que muestra cualquier navegador
      res.status(201).json({ photo: setCatalogPhoto(db, uploadsDir, table, r, mime, req.body) });
    });
    router.delete(`/${table}/:id/photo`, ...guard, canDelete, (req, res) => {
      setCatalogPhoto(db, uploadsDir, table, row(req.params.id));
      res.status(204).end();
    });
    router.get(`/${table}/:id/photo`, (req, res) => sendCatalogPhoto(res, uploadsDir, row(req.params.id).photo));
  }

  return router;
}

module.exports = { fileRoutes, sendCatalogPhoto, sendStored, uploadedType, saveReservationFile, saveCustomerDocument, MAX_PDF, looksLike, TYPES, STAGES, DOC_KINDS, removeCustomerDocuments, removeVehicleFiles };
