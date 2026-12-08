'use strict';

/* Contratos: extender un alquiler, titular y conductores adicionales, y cambiar a un auto de otro valor sin tocar el precio. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { start, at } = require('./etapa2-helper');

test('con el contrato hecho se cambian el lugar de retiro y el de devolución, sin tocar el precio', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const places = (r, body) => call('POST', `/api/reservations/${r.id}/places`, body);
    const r = app.rent();
    assert.equal((await places(r, { pickup_branch_id: 1, return_branch_id: 1 })).status, 400); // los mismos
    assert.equal((await places(r, { pickup_branch_id: 2, return_branch_id: 99 })).status, 400); // sucursal inexistente
    const moved = (await places(r, { pickup_branch_id: '2', return_branch_id: '2' })).data;
    assert.deepEqual([moved.pickup_branch_name, moved.return_branch_name, moved.total, moved.status], ['Centro', 'Centro', r.total, 'en_curso']);
    assert.match(moved.log.at(-1).detail, /Tocumen → Centro/);
    // Antes de entregar no va por acá: se modifica la reserva.
    assert.equal((await places(app.reserve({ category_id: 2, vehicle_id: 3 }), { pickup_branch_id: 2, return_branch_id: 2 })).status, 409);
  } finally {
    app.close();
  }
});

test('extender un alquiler en curso: suma los días nuevos y no pisa otra reserva del mismo auto', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const extend = (r, body) => call('POST', `/api/reservations/${r.id}/extend`, body);

    // Precio del sistema: 3 días a 50. Dos días más → 5 días, 250.
    const r = app.rent();
    assert.deepEqual([r.days, r.total], [3, 150]);
    assert.equal((await extend(r, { return_at: r.pickup_at })).status, 400); // no antes del retiro
    assert.equal((await extend(r, { return_at: r.return_at })).status, 400); // la misma fecha
    const longer = (await extend(r, { return_at: at(5, 8) })).data;
    assert.deepEqual([longer.return_at, longer.days, longer.total, longer.status], [at(5, 8), 5, 250, 'en_curso']);
    assert.deepEqual(longer.pricing.extensions, [{ from: at(3, 8), to: at(5, 8), days: 2, amount: 100 }]);

    // Otra reserva del mismo auto a partir del día 7: hasta el 6 se puede, más allá no.
    app.reserve({ pickup_at: at(7, 8), return_at: at(9, 8) });
    const clash = await extend(r, { return_at: at(8, 8) });
    assert.equal(clash.status, 409);
    assert.match(clash.data.error, /ya está reservado/);
    // Importe acordado para la extensión: un día más por 30.
    const agreed = (await extend(r, { return_at: at(6, 8), extra_amount: 30 })).data;
    assert.deepEqual([agreed.days, agreed.total, agreed.pricing.source], [6, 280, 'acordado']);

    // Precio acordado desde el principio (120 por 3 días): cada día nuevo vale lo mismo, 40.
    const b = app.reserve({ vehicle_id: 2, price_override: 120 });
    await call('POST', `/api/reservations/${b.id}/checkout`, {});
    assert.equal((await extend(b, { return_at: at(4, 8) })).data.total, 160);

    // Extendida por error: volver a una fecha anterior deshace cada extensión tal cual se cobró.
    const back = (await extend(r, { return_at: at(5, 8) })).data;
    assert.deepEqual([back.days, back.total, back.pricing.extensions.length], [5, 250, 1]);
    const original = (await extend(r, { return_at: at(3, 8) })).data;
    assert.deepEqual([original.days, original.total, original.pricing.extensions], [3, 150, []]);
    // Acortar a una fecha cualquiera, con precio acordado: se descuentan los días a 40.
    const cut = (await extend(b, { return_at: at(2, 8) })).data;
    assert.deepEqual([cut.days, cut.total], [2, 80]);

    // Una reserva que todavía no salió no se extiende: se modifica.
    assert.equal((await extend(app.reserve({ category_id: 2, vehicle_id: 3 }), { return_at: at(9, 8) })).status, 409);
  } finally {
    app.close();
  }
});

test('titular distinto del conductor y hasta 5 conductores adicionales', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const r = app.reserve();
    const set = (body) => call('POST', `/api/reservations/${r.id}/parties`, body);
    const driver = (n, extra = {}) => ({ full_name: `Conductor ${n}`, doc_type: 'Pasaporte', doc_number: `P${n}`, license_number: `L${n}`, license_expiry: '2035-01-01', ...extra });

    const saved = (await set({ holder: { full_name: 'Empresa S.A.', doc_type: 'R.U.C.', doc_number: '155-1-2' }, drivers: [driver(1), { full_name: '  ' }, driver(2)] })).data;
    assert.deepEqual([saved.holder.full_name, saved.holder.doc_type, saved.holder.doc_number], ['Empresa S.A.', 'R.U.C.', '155-1-2']);
    assert.deepEqual(saved.drivers.map((d) => [d.full_name, d.doc_type, d.license_expiry]), [['Conductor 1', 'Pasaporte', '2035-01-01'], ['Conductor 2', 'Pasaporte', '2035-01-01']]);

    assert.equal((await set({ drivers: [1, 2, 3, 4, 5, 6].map((n) => driver(n)) })).status, 400);
    const expired = await set({ drivers: [driver(1, { license_expiry: '2020-01-01' })] });
    assert.equal(expired.status, 400);
    assert.match(expired.data.error, /vence antes/);
    // Sin nombre de titular, el titular es el cliente.
    const cleared = (await set({ holder: { full_name: '' }, drivers: [1, 2, 3, 4, 5].map((n) => driver(n)) })).data;
    assert.equal(cleared.holder, null);
    assert.equal(cleared.drivers.length, 5);

    // Lugar de trabajo y contacto alternativo del cliente llegan al contrato.
    await call('PUT', `/api/customers/${r.customer_id}`, { workplace: 'Canal de Panamá', alt_contact: 'Marta, +507 6111 2222' });
    const full = (await call('GET', `/api/reservations/${r.id}`)).data;
    assert.deepEqual([full.customer_workplace, full.customer_alt_contact], ['Canal de Panamá', 'Marta, +507 6111 2222']);
  } finally {
    app.close();
  }
});

test('cambiar a mano a un auto de otro valor mantiene el precio (todas las agencias)', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const r = app.reserve(); // categoría económica, 150
    const assign = (vehicle_id) => call('POST', `/api/reservations/${r.id}/assign`, { vehicle_id });

    assert.deepEqual((await call('GET', `/api/reservations/${r.id}/move-options`)).data.others.map((v) => v.plate), ['AA0003']);
    const moved = (await assign(3)).data;
    assert.deepEqual([moved.vehicle_plate, moved.category_code, moved.total], ['AA0003', 'SUV', 150]);
    // Una modificación posterior tampoco lo lleva al precio de la categoría nueva (270).
    const edited = (await call('PUT', `/api/reservations/${r.id}`, { notes: 'Cambio de auto sin cargo' })).data;
    assert.deepEqual([edited.total, edited.pricing.calculated_total], [150, 270]);
    // Un auto ocupado en esas fechas sigue sin poder asignarse.
    app.reserve({ vehicle_id: 2 });
    assert.equal((await assign(2)).status, 409);
  } finally {
    app.close();
  }
});

test('conductor adicional suelto: se suma a los que hay, con o sin cargo', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const r = app.reserve();
    const add = (body) => call('POST', `/api/reservations/${r.id}/drivers`, body);
    const before = (await call('GET', `/api/reservations/${r.id}`)).data.balance.due;

    const free = (await add({ full_name: 'Ana Gratis', license_number: 'L1' })).data;
    assert.deepEqual(free.drivers.map((d) => d.full_name), ['Ana Gratis']);
    assert.equal(free.balance.due, before, 'sin importe no cambia lo que debe');

    const paid = (await add({ full_name: 'Beto Pago', amount: 30 })).data;
    assert.deepEqual(paid.drivers.map((d) => d.full_name), ['Ana Gratis', 'Beto Pago']);
    assert.equal(paid.balance.due, before + 30);
    assert.match(paid.charges[0].description, /Conductor adicional: Beto Pago/);

    assert.equal((await add({ full_name: ' ' })).status, 400);
    assert.equal((await add({ full_name: 'Malo', amount: -5 })).status, 400);
    assert.equal((await call('GET', `/api/reservations/${r.id}`)).data.drivers.length, 2, 'un importe inválido no agrega al conductor');
  } finally {
    app.close();
  }
});

test('Panapass: saldo de salida y de entrada en el contrato, y queda en el auto', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    const r = app.reserve();
    const out = (await call('POST', `/api/reservations/${r.id}/checkout`, { out_panapass: 20 })).data;
    assert.equal(out.contract.out_panapass, 20);
    assert.equal((await call('POST', `/api/reservations/${r.id}/checkin`, { in_km: out.contract.out_km + 10, in_fuel: 8, in_panapass: 'mucho' })).status, 400);
    const back = (await call('POST', `/api/reservations/${r.id}/checkin`, { in_km: out.contract.out_km + 10, in_fuel: 8, in_panapass: 12.5 })).data;
    assert.deepEqual([back.contract.out_panapass, back.contract.in_panapass, back.vehicle_panapass], [20, 12.5, 12.5]);

    // La entrega siguiente, sin cargar nada, sale con el saldo que tiene el auto; sin saldo de vuelta, el del auto no se pisa.
    const next = app.reserve({ pickup_at: at(10, 8), return_at: at(12, 8) });
    const out2 = (await call('POST', `/api/reservations/${next.id}/checkout`, {})).data;
    assert.equal(out2.contract.out_panapass, 12.5);
    const back2 = (await call('POST', `/api/reservations/${next.id}/checkin`, { in_km: out2.contract.out_km + 5, in_fuel: 8 })).data;
    assert.deepEqual([back2.contract.in_panapass, back2.vehicle_panapass], [null, 12.5]);
  } finally {
    app.close();
  }
});

test('Panapass: si vuelve con menos saldo, la diferencia se cobra en la devolución', async () => {
  const app = await start();
  try {
    const call = await app.as('operador');
    assert.equal((await call('PUT', '/api/vehicles/1', { panapass_number: 'PP-001' })).data.panapass_number, 'PP-001');
    const r = app.reserve(); // 3 días a 50
    const out = (await call('POST', `/api/reservations/${r.id}/checkout`, { out_panapass: 20 })).data;
    const body = { in_km: out.contract.out_km + 10, in_fuel: 8, in_at: at(3, 8), in_panapass: 12.5 };
    const preview = (await call('POST', `/api/reservations/${r.id}/checkin-preview`, body)).data;
    assert.equal(preview.panapass_used, 7.5);
    assert.deepEqual(preview.lines, [{ concept: 'Panapass consumido', amount: 7.5 }]);
    // Sin saldo de vuelta cargado, o si vuelve con más (lo recargó), no se cobra nada.
    // Usó 2: se cobra la recarga mínima de 5.
    assert.equal((await call('POST', `/api/reservations/${r.id}/checkin-preview`, { ...body, in_panapass: 18 })).data.total, 5);
    assert.equal((await call('POST', `/api/reservations/${r.id}/checkin-preview`, { ...body, in_panapass: '' })).data.total, 0);
    assert.equal((await call('POST', `/api/reservations/${r.id}/checkin-preview`, { ...body, in_panapass: 30 })).data.total, 0);
    const back = (await call('POST', `/api/reservations/${r.id}/checkin`, body)).data;
    assert.equal(back.contract.final_total, 157.5);
  } finally {
    app.close();
  }
});

test('Adicionales por categoría: no se suman a un auto de otra categoría', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    // Cobertura sólo para la categoría SUV; la de reserva de prueba es ECO.
    const suv = (await call('POST', '/api/extras', { name: 'Cobertura SUV', price: 15, charge_type: 'dia', kind: 'seguro', categories: 'suv, cam' })).data;
    const todos = (await call('POST', '/api/extras', { name: 'Silla', price: 5, charge_type: 'dia' })).data;
    assert.throws(() => app.reserve({ extras: [{ extra_id: suv.id, quantity: 1 }] }), /no corresponde a la categoría Económico/);
    assert.equal(app.reserve({ category_id: 2, vehicle_id: null, extras: [{ extra_id: suv.id, quantity: 1 }] }).extras.length, 1);
    const eco = app.reserve({ extras: [{ extra_id: todos.id, quantity: 1 }] });
    // Sumarle después el de SUV tampoco se puede; editar otra cosa sí.
    assert.equal((await call('PUT', `/api/reservations/${eco.id}`, { extras: [{ extra_id: suv.id, quantity: 1 }] })).status, 400);
    assert.equal((await call('PUT', `/api/reservations/${eco.id}`, { notes: 'ok' })).status, 200);
  } finally {
    app.close();
  }
});

test('Conductor joven con tarifa por categoría (sin recargo fijo): seguro de menor franquicia obligatorio', async () => {
  const app = await start();
  try {
    const call = await app.as('admin');
    await call('PUT', '/api/settings', { young_driver_age: '24', young_driver_fee: '0' });
    const basico = (await call('POST', '/api/extras', { name: 'Básico', price: 5, charge_type: 'dia', kind: 'seguro', deductible: 500 })).data;
    const total = (await call('POST', '/api/extras', { name: 'Full', price: 20, charge_type: 'dia', kind: 'seguro', deductible: 0 })).data;
    const joven = (over) => {
      const r = app.reserve(over);
      app.db.prepare("UPDATE customers SET birth_date = '2006-01-01' WHERE id = ?").run(r.customer_id);
      return (c) => c('PUT', `/api/reservations/${r.id}`, { extras: [{ extra_id: basico.id, quantity: 1 }] });
    };
    // Sin tarifa de joven en ninguna categoría, la agencia no le cobra distinto: elige el seguro que quiera.
    assert.deepEqual((await joven()(call)).data.extras.map((e) => e.extra_id), [basico.id]);
    // Con tarifa de joven cargada: 3 días a 70 + el seguro de menor franquicia (20 por día), aunque pida el básico.
    app.db.prepare('UPDATE categories SET young_rate = 70 WHERE id = 1').run();
    const r = (await joven({ pickup_at: at(10, 8), return_at: at(13, 8) })(call)).data;
    assert.deepEqual(r.extras.map((e) => e.extra_id), [total.id]);
    assert.equal(r.pricing.total, 3 * 70 + 3 * 20);
    // En el link de reservas, con la fecha de nacimiento cada auto ya sale con su tarifa y su seguro obligatorio.
    await call('PUT', '/api/settings', { chat_enabled: '1' });
    const quote = async (birth_date) => (await call('POST', '/api/public/chat/quote', { pickup_at: at(20, 8), return_at: at(23, 8), birth_date })).data.options.find((o) => o.code === 'ECO').total;
    assert.deepEqual([await quote(''), await quote('2006-01-01')], [3 * 50, 3 * 70 + 3 * 20]);
  } finally {
    app.close();
  }
});
