'use strict';

/* Revisión 3: fallos de las copias de seguridad y del registro de agencias. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { backupNow, restore, restoreOnBoot, listBackups } = require('../src/backup');
const { openDb, getSetting } = require('../src/db');
const { openPlatform } = require('../src/platform');

function setup(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-rev3-'));
  const backupDir = path.join(dataDir, 'respaldos');
  fs.mkdirSync(path.join(dataDir, 'empresas'));
  const put = (v) => {
    const db = new DatabaseSync(path.join(dataDir, 'rentacar.db'));
    db.exec('CREATE TABLE IF NOT EXISTS t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run(v);
    db.close();
  };
  const values = () => {
    const db = new DatabaseSync(path.join(dataDir, 'rentacar.db'), { readOnly: true });
    try {
      return db.prepare('SELECT v FROM t ORDER BY rowid').all().map((r) => r.v);
    } finally {
      db.close();
    }
  };
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, backupDir, put, values };
}
const day = (d) => new Date(2026, 9, d, 3, 0, 0);

test('restaurar al arrancar con BACKUP_KEEP mayor a 14: no borra las copias viejas', (t) => {
  const s = setup(t);
  s.put('a');
  let last;
  for (let d = 1; d <= 20; d++) last = backupNow({ ...s, keep: 20, now: day(d) });
  restoreOnBoot({ ...s, keep: 20, stamp: last });
  const left = listBackups(s.backupDir);
  for (let d = 1; d <= 20; d++) assert.ok(left.some((b) => b.startsWith(`2026-10-${String(d).padStart(2, '0')}`)), `falta la copia del día ${d}`);
});

test('restaurar la copia más vieja cuando ya hay una de más: no la borra antes de usarla', (t) => {
  const s = setup(t);
  s.put('viejo');
  const oldest = backupNow({ ...s, keep: 3, now: day(1) });
  s.put('nuevo');
  for (const d of [2, 3]) backupNow({ ...s, keep: 3, now: day(d) });
  // Una restauración anterior deja keep + 1 copias hasta la próxima copia diaria.
  restore({ ...s, keep: 3, stamp: listBackups(s.backupDir).at(-1) });
  assert.equal(listBackups(s.backupDir).length, 4);

  const r = restore({ ...s, keep: 3, stamp: oldest });
  assert.equal(r.restored, oldest);
  assert.deepEqual(s.values(), ['viejo']);
});

test('copia que falla a la mitad: no se acumulan carpetas .tmp en el disco', (t) => {
  const s = setup(t);
  s.put('a');
  fs.writeFileSync(path.join(s.dataDir, 'empresas', 'rota.db'), 'esto no es una base SQLite, es basura para que falle la copia. '.repeat(40));
  for (const d of [1, 2, 3]) assert.throws(() => backupNow({ ...s, now: day(d) }));
  assert.ok(fs.readdirSync(s.backupDir).filter((f) => f.endsWith('.tmp')).length <= 1, `quedaron: ${fs.readdirSync(s.backupDir)}`);
  assert.deepEqual(listBackups(s.backupDir), []);
});

function agencias(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-rev3-ag-'));
  const file = path.join(dir, 'rentacar.db');
  const platform = openPlatform(openDb(file), file);
  t.after(() => {
    platform.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return platform;
}

test('alta de agencia: el subdominio no termina en guion aunque el nombre se corte ahí', (t) => {
  const platform = agencias(t);
  // El carácter 40 del código cae justo en el guion entre dos palabras.
  const { company } = platform.create({ name: `${'a'.repeat(39)} rent a car`, admin_email: 'a@uno.test' });
  assert.match(company.slug, /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
});

test('alta de agencia: un país que no existe ("constructor") queda en Argentina', (t) => {
  const platform = agencias(t);
  const { company } = platform.create({ name: 'Rara', country: 'constructor', admin_email: 'a@rara.test' });
  const db = platform.get(company.id).db;
  assert.equal(getSetting(db, 'country'), 'AR');
  assert.equal(getSetting(db, 'currency'), 'ARS');
});
