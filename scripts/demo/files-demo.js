'use strict';

/*
 * Versión de demo de src/routes/files.js: en el navegador no hay disco,
 * así que las fotos se guardan dentro de la misma base de datos (tabla demo_blobs).
 */
const express = require('express');
const { fail, nowLocal } = require('../util');

const TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'application/pdf': 'pdf',
};
const STAGES = ['entrega', 'devolucion', 'contrato', 'otro'];
const MAX_PHOTO = 1024 * 1024; // los mismos topes que src/routes/files.js
const MAX_PDF = 10 * 1024 * 1024;
const DOC_KINDS = ['carnet_frente', 'carnet_dorso', 'dni_frente', 'dni_dorso', 'pasaporte', 'conductor'];
const MAX_DRIVERS = 10;

function fileRoutes(db) {
  db.exec('CREATE TABLE IF NOT EXISTS demo_blobs (file_id INTEGER PRIMARY KEY, data BLOB)');
  db.exec('CREATE TABLE IF NOT EXISTS demo_doc_blobs (file_id INTEGER PRIMARY KEY, data BLOB)');
  db.exec('CREATE TABLE IF NOT EXISTS demo_paper_blobs (file_id INTEGER PRIMARY KEY, data BLOB)');
  const router = express.Router();
  const logAction = (reservationId, userId, action, detail) =>
    db.prepare('INSERT INTO reservation_log (reservation_id, user_id, action, detail) VALUES (?, ?, ?, ?)').run(reservationId, userId || null, action, detail);

  router.post('/reservations/:id/files', async (req, res, next) => {
    try {
      const r = db.prepare('SELECT id FROM reservations WHERE id = ?').get(Number(req.params.id));
      if (!r) fail(404, 'Reserva inexistente');
      const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!TYPES[mime]) fail(415, 'Formato no admitido: subí fotos (JPG, PNG, HEIC) o PDF');
      const bytes = new Uint8Array(await req.body.arrayBuffer());
      if (!bytes.length) fail(400, 'El archivo está vacío');
      if (bytes.length > MAX_PDF) fail(413, 'El archivo es demasiado grande (máximo 10 MB)');
      if (mime !== 'application/pdf' && bytes.length > MAX_PHOTO) fail(413, 'La foto pesa más de 1 MB. Subila desde el panel, que la achica sola.');
      const stage = STAGES.includes(req.query.stage) ? req.query.stage : 'otro';
      const name = String(req.query.name || `foto.${TYPES[mime]}`).slice(0, 120);
      const id = Number(
        db
          .prepare('INSERT INTO reservation_files (reservation_id, stage, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(r.id, stage, name, mime, bytes.length, 'demo', req.user.id, nowLocal().replace('T', ' ')).lastInsertRowid,
      );
      db.prepare('INSERT INTO demo_blobs (file_id, data) VALUES (?, ?)').run(id, bytes);
      logAction(r.id, req.user.id, 'archivo_subido', `${stage}: ${name}`);
      res.status(201).json(db.prepare('SELECT id, stage, name, mime, size, created_at FROM reservation_files WHERE id = ?').get(id));
    } catch (err) {
      next(err);
    }
  });

  router.get('/reservations/:id/files', (req, res) => {
    res.json(db.prepare('SELECT id, stage, name, mime, size, created_at FROM reservation_files WHERE reservation_id = ? ORDER BY id').all(Number(req.params.id)));
  });

  router.get('/files/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM reservation_files WHERE id = ?').get(Number(req.params.id));
    if (!f) fail(404, 'Archivo inexistente');
    const b = db.prepare('SELECT data FROM demo_blobs WHERE file_id = ?').get(f.id);
    if (!b) fail(404, 'El archivo ya no está disponible');
    res.set('Content-Type', f.mime);
    res.blob(new Blob([b.data], { type: f.mime }));
  });

  router.delete('/files/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM reservation_files WHERE id = ?').get(Number(req.params.id));
    if (!f) fail(404, 'Archivo inexistente');
    db.prepare('DELETE FROM reservation_files WHERE id = ?').run(f.id);
    db.prepare('DELETE FROM demo_blobs WHERE file_id = ?').run(f.id);
    logAction(f.reservation_id, req.user.id, 'archivo_borrado', `${f.stage}: ${f.name}`);
    res.status(204).end();
  });

  // Documentos del cliente (como en src/routes/files.js): uno por tipo; los otros conductores se suman con su nombre.
  router.post('/customers/:id/documents', async (req, res, next) => {
    try {
      const c = db.prepare('SELECT id, anonymized_at FROM customers WHERE id = ?').get(Number(req.params.id));
      if (!c) fail(404, 'Cliente inexistente');
      if (c.anonymized_at) fail(409, 'El cliente está anonimizado');
      const kind = req.query.kind;
      if (!DOC_KINDS.includes(kind)) fail(400, 'Documento inválido');
      const driver = kind === 'conductor';
      if (driver && String(req.query.name || '').trim().length < 3) fail(400, 'Escribí el nombre del conductor');
      if (driver && db.prepare("SELECT COUNT(*) AS n FROM customer_files WHERE customer_id = ? AND kind = 'conductor'").get(c.id).n >= MAX_DRIVERS) fail(409, `Ya hay ${MAX_DRIVERS} conductores cargados`);
      const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!TYPES[mime]) fail(415, 'Formato no admitido: subí fotos (JPG, PNG, HEIC) o PDF');
      const bytes = new Uint8Array(await req.body.arrayBuffer());
      if (!bytes.length) fail(400, 'El archivo está vacío');
      if (mime !== 'application/pdf' && bytes.length > MAX_PHOTO) fail(413, 'La foto pesa más de 1 MB. Subila desde el panel, que la achica sola.');
      const old = !driver && db.prepare('SELECT id FROM customer_files WHERE customer_id = ? AND kind = ?').get(c.id, kind);
      if (old) {
        db.prepare('DELETE FROM customer_files WHERE id = ?').run(old.id);
        db.prepare('DELETE FROM demo_doc_blobs WHERE file_id = ?').run(old.id);
      }
      const name = String(req.query.name || `${kind}.${TYPES[mime]}`).slice(0, 120);
      const id = Number(
        db
          .prepare('INSERT INTO customer_files (customer_id, kind, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(c.id, kind, name, mime, bytes.length, 'demo', req.user.id, nowLocal().replace('T', ' ')).lastInsertRowid,
      );
      db.prepare('INSERT INTO demo_doc_blobs (file_id, data) VALUES (?, ?)').run(id, bytes);
      res.status(201).json(db.prepare('SELECT id, kind, name, mime, size, created_at FROM customer_files WHERE id = ?').get(id));
    } catch (err) {
      next(err);
    }
  });

  router.get('/customers/:id/documents', (req, res) => {
    res.json(db.prepare('SELECT id, kind, name, mime, size, created_at FROM customer_files WHERE customer_id = ? ORDER BY id').all(Number(req.params.id)));
  });

  router.get('/documents/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM customer_files WHERE id = ?').get(Number(req.params.id));
    const b = f && db.prepare('SELECT data FROM demo_doc_blobs WHERE file_id = ?').get(f.id);
    if (!b) fail(404, 'Archivo inexistente');
    res.set('Content-Type', f.mime);
    res.blob(new Blob([b.data], { type: f.mime }));
  });

  router.delete('/documents/:id', (req, res) => {
    db.prepare('DELETE FROM customer_files WHERE id = ?').run(Number(req.params.id));
    db.prepare('DELETE FROM demo_doc_blobs WHERE file_id = ?').run(Number(req.params.id));
    res.status(204).end();
  });

  // Papeles de cada auto (como en src/routes/files.js).
  router.post('/vehicles/:id/documents', async (req, res, next) => {
    try {
      const v = db.prepare('SELECT id FROM vehicles WHERE id = ?').get(Number(req.params.id));
      if (!v) fail(404, 'Auto inexistente');
      const mime = String(req.get('content-type') || '').split(';')[0].trim().toLowerCase();
      if (!TYPES[mime]) fail(415, 'Formato no admitido: subí fotos (JPG, PNG, HEIC) o PDF');
      const bytes = new Uint8Array(await req.body.arrayBuffer());
      if (!bytes.length) fail(400, 'El archivo está vacío');
      if (bytes.length > MAX_PDF) fail(413, 'El archivo es demasiado grande (máximo 10 MB)');
      if (mime !== 'application/pdf' && bytes.length > MAX_PHOTO) fail(413, 'La foto pesa más de 1 MB. Subila desde el panel, que la achica sola.');
      const id = Number(
        db
          .prepare('INSERT INTO vehicle_files (vehicle_id, name, mime, size, path, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(v.id, String(req.query.name || `papel.${TYPES[mime]}`).slice(0, 120), mime, bytes.length, 'demo', req.user.id, nowLocal().replace('T', ' ')).lastInsertRowid,
      );
      db.prepare('INSERT OR REPLACE INTO demo_paper_blobs (file_id, data) VALUES (?, ?)').run(id, bytes);
      res.status(201).json(db.prepare('SELECT id, name, mime, size, created_at FROM vehicle_files WHERE id = ?').get(id));
    } catch (err) {
      next(err);
    }
  });

  router.get('/vehicles/:id/documents', (req, res) => {
    res.json(db.prepare('SELECT id, name, mime, size, created_at FROM vehicle_files WHERE vehicle_id = ? ORDER BY id DESC').all(Number(req.params.id)));
  });

  router.get('/vehicle-documents/:id', (req, res) => {
    const f = db.prepare('SELECT * FROM vehicle_files WHERE id = ?').get(Number(req.params.id));
    const b = f && db.prepare('SELECT data FROM demo_paper_blobs WHERE file_id = ?').get(f.id);
    if (!b) fail(404, 'Archivo inexistente');
    res.set('Content-Type', f.mime);
    res.blob(new Blob([b.data], { type: f.mime }));
  });

  router.delete('/vehicle-documents/:id', (req, res) => {
    db.prepare('DELETE FROM vehicle_files WHERE id = ?').run(Number(req.params.id));
    db.prepare('DELETE FROM demo_paper_blobs WHERE file_id = ?').run(Number(req.params.id));
    res.status(204).end();
  });

  return router;
}

module.exports = { fileRoutes, TYPES, STAGES, DOC_KINDS };
