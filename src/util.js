'use strict';

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const fail = (status, message, details) => {
  throw new HttpError(status, message, details);
};

/** Un documento se compara sin guiones, puntos ni espacios: "8-123-456" y "8123456" son el mismo. */
const compactDoc = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
/** Lo mismo del lado de la base, para una columna. */
const docSql = (col) => `REPLACE(REPLACE(REPLACE(REPLACE(UPPER(${col}), '-', ''), '.', ''), ' ', ''), '/', '')`;

/**
 * Normaliza una fecha/hora a "YYYY-MM-DDTHH:MM" (hora local, sin zona).
 * Acepta "2026-10-02", "2026-10-02 10:00", "2026-10-02T10:00:00", "02/10/2026 10:00".
 */
function normDateTime(value, defaultTime = '10:00') {
  if (value === undefined || value === null || value === '') return null;
  let s = String(value).trim();
  const dmy = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})(?:[ T,]+(\d{1,2}):(\d{2}))?/);
  if (dmy) {
    const [, d, m, y, hh, mm] = dmy;
    s = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}T${hh ? hh.padStart(2, '0') + ':' + mm : defaultTime}`;
  }
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/);
  if (!iso) return null;
  const [, y, m, d, hh, mm] = iso;
  const out = `${y}-${m}-${d}T${hh ? `${hh}:${mm}` : defaultTime}`;
  return Number.isNaN(parseLocal(out).getTime()) ? null : out;
}

function normDate(value) {
  const dt = normDateTime(value);
  return dt ? dt.slice(0, 10) : null;
}

function parseLocal(s) {
  const [d, t = '00:00'] = s.split('T');
  const [y, m, day] = d.split('-').map(Number);
  const [hh, mm] = t.split(':').map(Number);
  return new Date(y, m - 1, day, hh, mm);
}

function fmtLocal(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}T${p(date.getHours())}:${p(date.getMinutes())}`;
}

/**
 * Zona horaria de la agencia (ajuste `timezone`). Vacío = la hora del servidor, como siempre: sin el ajuste nada de esto cambia un resultado.
 * Las fechas se guardan "de pared" con el reloj del servidor (TZ en render.yaml); con el ajuste cargado, ese reloj se corre a la zona de la agencia.
 * La zona viaja con cada pedido (ver `zoned` en db.js), no es global: varias agencias comparten el mismo proceso.
 */
const { AsyncLocalStorage } = require('node:async_hooks');
const zone = new AsyncLocalStorage();
const wall = (date, timeZone) => Date.parse(`${date.toLocaleString('sv-SE', timeZone ? { timeZone } : undefined).replace(' ', 'T')}Z`);
function zoneShift(date) {
  const tz = zone.getStore();
  if (!tz) return 0;
  try {
    return wall(date, tz) - wall(date);
  } catch {
    return 0; // zona mal escrita: se sigue con la hora del servidor
  }
}
/** Un instante real, llevado al reloj de la agencia (para formatearlo con fmtLocal). */
const toAgency = (date) => {
  const s = zoneShift(date);
  return s ? new Date(date.getTime() + s) : date;
};
/** Una fecha armada con el reloj de la agencia (parseLocal), llevada al instante real. */
const fromAgency = (date) => {
  const s = zoneShift(date);
  return s ? new Date(date.getTime() - s) : date;
};
const withZone = (tz, fn) => zone.run(String(tz || ''), fn);
const validZone = (tz) => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

const nowLocal = () => fmtLocal(toAgency(new Date()));

/** Hora de la agencia ("2026-11-11T11:30") como la guarda la base en created_at: hora universal ("2026-11-11 14:30:00"). */
const toStamp = (local) => fromAgency(parseLocal(local)).toISOString().slice(0, 19).replace('T', ' ');

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/** Convierte valores a tipos aceptados por node:sqlite. */
function sqlValue(v) {
  if (v === undefined || v === '') return null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v !== null && typeof v === 'object') return JSON.stringify(v);
  return v;
}

function pick(obj, fields) {
  const out = {};
  for (const f of fields) if (obj && Object.prototype.hasOwnProperty.call(obj, f)) out[f] = sqlValue(obj[f]);
  return out;
}

const inTx = new WeakSet();
function tx(db, fn) {
  if (inTx.has(db)) return fn(); // ya dentro de otra: la de afuera confirma o deshace todo junto
  db.exec('BEGIN');
  inTx.add(db);
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    inTx.delete(db);
  }
}

/** Lee un valor de un objeto usando una ruta con puntos: "cliente.datos.nombre" o "items.0.code". */
function getPath(obj, path) {
  if (!path) return undefined;
  return String(path)
    .split('.')
    .reduce((acc, key) => (acc === undefined || acc === null ? undefined : acc[key]), obj);
}

/**
 * Planilla CSV que Excel abre bien: marca UTF-8 para los acentos y comillas donde hacen falta.
 * `sep`: ';' en las computadoras que usan coma decimal (ahí Excel no separa por comas).
 */
function toCsv(headers, rows, sep = ',') {
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    // Un texto que empieza como fórmula (lo pudo escribir un cliente) no se ejecuta en Excel.
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /["\r\n,;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + [headers, ...rows].map((r) => r.map(cell).join(sep)).join('\r\n') + '\r\n';
}

/** "2026-11-11T09:30" → "11/11/2026" y "09:30", para planillas y listados. */
const dmy = (s) => (s ? `${s.slice(8, 10)}/${s.slice(5, 7)}/${s.slice(0, 4)}` : '');
const hm = (s) => (s ? String(s).slice(11, 16) : '');

module.exports = {
  toCsv,
  dmy,
  hm,
  HttpError,
  fail,
  compactDoc,
  docSql,
  normDateTime,
  normDate,
  parseLocal,
  fmtLocal,
  nowLocal,
  toAgency,
  fromAgency,
  withZone,
  validZone,
  round2, toStamp,
  sqlValue,
  pick,
  tx,
  getPath,
};
