'use strict';

/* Revisión del ciclo de vida de la reserva: fallos que las demás pruebas no cubrían. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');
const { setSetting } = require('../src/db');
const { fmtLocal } = require('../src/util');
const R = require('../src/reservations');

const withApp = (name, fn) =>
  test(name, async () => {
    const app = await start();
    try {
      await fn(app);
    } finally {
      app.close();
    }
  });
const car = (app, id) => ({ ...app.db.prepare('SELECT status, km FROM vehicles WHERE id = ?').get(id) });

withApp('la inspección tardía no baja el km del auto si ya salió y volvió con otro contrato', (app) => {
  setSetting(app.db, 'quick_return', '1');
  const a = app.rent({ return_at: at(0, 23) });
  R.receive(app.db, a.id, 1);
  const b = app.rent({ return_at: at(2, 8) });
  R.checkin(app.db, b.id, { in_km: 2500, in_fuel: 8 }, 1);
  assert.equal(R.checkin(app.db, a.id, { in_km: 1100, in_fuel: 8 }, 1).contract.in_km, 1100);
  assert.deepEqual(car(app, 1), { status: 'disponible', km: 2500 });
});

withApp('un pago completo queda registrado y responde bien aunque la reserva no se pueda confirmar sola', async (app) => {
  const call = await app.as('admin');
  setSetting(app.db, 'pending_free', '1');
  const r = app.reserve({ status: 'pendiente' });
  app.db.prepare("UPDATE vehicles SET status = 'mantenimiento' WHERE id = 1").run();
  const res = await call('POST', `/api/reservations/${r.id}/payments`, { amount: r.total });
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM payments WHERE reservation_id = ?').get(r.id).n, 1);
  assert.deepEqual([res.status, res.data.status, res.data.balance && res.data.balance.pending], [200, 'pendiente', 0]);
});

withApp('cambio de auto con el alquiler vencido: no se lleva un auto reservado para ahora', (app) => {
  const r = app.rent({ pickup_at: at(-4, 8), return_at: at(-1, 8), out_at: at(-4, 9) });
  app.reserve({ vehicle_id: 2, pickup_at: fmtLocal(new Date(Date.now() - 60000)), return_at: at(3, 8) });
  assert.throws(() => R.changeVehicle(app.db, r.id, { vehicle_id: 2, in_km: 1100, in_fuel: 8 }, 1), /no está libre/);
});

withApp('extender después de pasar a un auto de otra categoría no vuelve a cobrar los días ya pactados', (app) => {
  const r = app.rent(); // 3 días a 50
  R.changeVehicle(app.db, r.id, { vehicle_id: 3, in_km: 1100, in_fuel: 8 }, 1);
  assert.equal(R.extendReservation(app.db, r.id, { return_at: at(4, 8) }, 1).total, 200);
});

withApp('extender un alquiler sin depósito mantiene su recargo por día', (app) => {
  app.db.prepare('UPDATE categories SET deposit = 300, no_deposit_fee = 10 WHERE id = 1').run();
  const r = app.rent({ no_deposit: true });
  assert.equal(r.total, 180);
  const out = R.extendReservation(app.db, r.id, { return_at: at(4, 8) }, 1);
  assert.deepEqual([out.total, out.pricing.no_deposit], [240, true]);
});
