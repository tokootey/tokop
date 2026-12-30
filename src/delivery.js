'use strict';

const crypto = require('node:crypto');
const { getSettings, proOn } = require('./db');
const { fail, tx } = require('./util');
const R = require('./reservations');

/**
 * Firma electrónica del contrato y links para la entrega express (contrato y fotos, cada uno por su lado).
 * Lo que el cliente firma es una copia fija del contrato (snapshot): si después cambia la reserva, la firma
 * queda marcada y hay que pedirla de nuevo. La llave de cada link es su código, como en el link del hotel.
 */
const OPEN = ['pendiente', 'confirmada', 'en_curso'];
const newToken = () => crypto.randomBytes(18).toString('base64url');
// Cerrado el alquiler, los links del cliente (contrato y fotos) sirven 30 días más: después no muestran sus datos.
const LINK_DAYS = 30;
const expired = (r) => Boolean(r) && !OPEN.includes(r.status) && Date.now() - new Date(r.return_at) > LINK_DAYS * 86400000;
const rowOf = (db, id) => db.prepare('SELECT * FROM delivery_links WHERE reservation_id = ?').get(id);

/**
 * Conductores adicionales: cada uno tiene su link y firma el mismo contrato que el cliente (la misma copia fija).
 * Se lo reconoce por nombre y documento: si lo sacan de la reserva, su link deja de servir.
 */
const driverKey = (name, doc) => `${String(name || '').trim().toLowerCase()}|${String(doc || '').trim().toLowerCase()}`;
const driverRows = (db, id) => db.prepare('SELECT * FROM driver_signatures WHERE reservation_id = ?').all(id);
const driverStates = (db, r) => {
  const rows = driverRows(db, r.id);
  return (r.drivers || []).map((d) => {
    const s = rows.find((x) => driverKey(x.driver_name, x.driver_doc) === driverKey(d.full_name, d.doc_number));
    return { name: d.full_name, doc: d.doc_number || '', requested: Boolean(s), signed_at: s ? s.signed_at : null, image: s && s.signed_at ? s.signed_image : null, hash: s && s.signed_at ? s.signed_hash : null };
  });
};

function ensureRow(db, id) {
  const row = rowOf(db, id);
  if (row && row.return_token && row.docs_token) return row;
  // fila anterior a estos links: se completan los que falten
  if (row) db.prepare('UPDATE delivery_links SET return_token = COALESCE(return_token, ?), docs_token = COALESCE(docs_token, ?) WHERE reservation_id = ?').run(newToken(), newToken(), id);
  else db.prepare('INSERT INTO delivery_links (reservation_id, token, photos_token, card_token, return_token, docs_token) VALUES (?, ?, ?, ?, ?, ?)').run(id, newToken(), newToken(), newToken(), newToken(), newToken());
  return rowOf(db, id);
}

function reservationOf(db, id) {
  const r = R.getReservation(db, id);
  if (!r) fail(404, 'Reserva inexistente');
  return r;
}

/** ¿Lo firmado ya no coincide con la reserva? Un auto asignado después de firmar no cuenta como cambio. */
const changed = (db, snap, r) =>
  Boolean(
    (snap.plate && snap.plate !== r.vehicle_plate) ||
      snap.category_name !== r.category_name ||
      // Autos para choferes: la entrega y cada período corren las fechas y el total, y la firma sigue valiendo (Mateo, 30/12).
      (getSettings(db).business_mode !== 'choferes' && (snap.pickup_at !== r.pickup_at || snap.return_at !== r.return_at || snap.total !== r.total)),
  );

/** Ajuste public_branding: las páginas del cliente llevan el logo de la agencia y la etiqueta "N.º de reserva". */
const branding = (s) => (s.public_branding === '1' ? { branded: true, logo: /^data:image\/(png|jpeg);base64,/.test(s.company_logo || '') ? s.company_logo : null } : {});

/** Lo que ve la agencia en la reserva. */
function stateOf(db, r) {
  const row = rowOf(db, r.id);
  if (!row) return null;
  return {
    token: row.token,
    photos_token: row.photos_token,
    card_token: row.card_token,
    left_place: row.left_place,
    pre_delivery: r.status === 'confirmada' && row.pre_delivery ? JSON.parse(row.pre_delivery) : null,
    card: row.card_last4 ? { holder: row.card_holder, brand: row.card_brand, last4: row.card_last4, exp: row.card_exp, at: row.card_at } : null,
    requested: Boolean(row.snapshot),
    signed_at: row.signed_at,
    name: row.signed_name,
    doc: row.signed_doc,
    ip: row.signed_ip,
    hash: row.signed_hash,
    image: row.signed_image,
    stale: Boolean(row.snapshot && changed(db, JSON.parse(row.snapshot), r)),
    drivers: driverStates(db, r),
  };
}

const clause = (t) => ({ title: String((t && t.title) || '').slice(0, 300), body: String((t && t.body) || '').slice(0, 6000) });

/** Deja el contrato listo para firmar. Las condiciones llegan armadas desde el panel de la agencia, con sus datos ya completos. */
function requestSignature(db, id, terms, settings, userId, termsEn) {
  const r = reservationOf(db, id);
  if (!OPEN.includes(r.status)) fail(409, 'Sólo se pide la firma de una reserva pendiente, confirmada o en curso');
  if (!Array.isArray(terms) || !terms.length || terms.length > 80) fail(400, 'Faltan las condiciones del contrato');
  const row = ensureRow(db, r.id);
  const snap = row.snapshot && JSON.parse(row.snapshot);
  if (row.signed_at && !changed(db, snap, r)) return stateOf(db, r); // ya firmó este mismo contrato
  const snapshot = {
    company: settings.company_name,
    currency: settings.currency,
    locale: settings.locale,
    code: r.code,
    contract_number: r.contract ? r.contract.number : null,
    customer_name: r.customer_name,
    customer_doc: r.customer_doc,
    category_name: r.category_name,
    plate: r.vehicle_plate,
    vehicle: r.vehicle_plate ? `${r.vehicle_brand || ''} ${r.vehicle_model || ''}`.trim() : null,
    pickup_at: r.pickup_at,
    return_at: r.return_at,
    pickup_place: r.pickup_branch_name,
    return_place: r.return_branch_name,
    days: r.days,
    total: r.total,
    deposit: r.deposit,
    terms: terms.map(clause),
    // Versión en inglés (opcional): el cliente la lee si elige English en la página de la firma.
    ...(Array.isArray(termsEn) && termsEn.length && termsEn.length <= 80 ? { terms_en: termsEn.map(clause) } : {}),
  };
  // La reserva cambió: lo que firmaron los conductores era otro contrato.
  if (snap && changed(db, snap, r)) db.prepare('UPDATE driver_signatures SET signed_at = NULL, signed_name = NULL, signed_doc = NULL, signed_ip = NULL, signed_image = NULL, signed_hash = NULL WHERE reservation_id = ?').run(r.id);
  db.prepare(
    `UPDATE delivery_links SET snapshot = ?, signed_at = NULL, signed_name = NULL, signed_doc = NULL, signed_ip = NULL, signed_ua = NULL,
     signed_image = NULL, signed_hash = NULL WHERE reservation_id = ?`,
  ).run(JSON.stringify(snapshot), r.id);
  R.log(db, r.id, userId, row.signed_at ? 'firma_anulada' : 'firma_pedida', row.signed_at ? 'La reserva cambió después de firmar' : null);
  return stateOf(db, r);
}

/**
 * Controles estrictos (ajuste strict_contract, apagado salvo que la agencia lo prenda): qué falta para abrir el contrato.
 * Vale para todos los usuarios, también el administrador. Se pide en las rutas del panel, como las fotos (R.requireHandover).
 * `form: false` deja afuera lo que se carga en la ventana de entrega; `signature: false` es la pre-entrega, que se completa al firmar.
 */
const given = (v) => v !== undefined && v !== null && String(v).trim() !== '';
function openMissing(db, id, input = {}, { form = true, signature = true } = {}) {
  const s = getSettings(db);
  if (s.strict_contract !== '1') return [];
  const r = reservationOf(db, id);
  const money = (n) => `${s.currency} ${Number(n).toFixed(2)}`;
  const docs = docPhotos(db, r.customer_id);
  const sig = stateOf(db, r);
  return [
    r.customer_no_drive ? !docs.includes('conductor') && 'la foto de la licencia del conductor' : !docs.includes('carnet_frente') && 'la foto de la licencia de conducir del cliente',
    !docs.includes('dni_frente') && !docs.includes('pasaporte') && 'la foto de la cédula o del pasaporte del cliente',
    form && !r.files.some((f) => f.stage === 'entrega' && f.mime.startsWith('image/')) && 'las fotos del auto en la entrega',
    form && !given(input.out_km) && 'el kilometraje de salida',
    form && !given(input.out_fuel) && 'el combustible de salida',
    form && s.country === 'PA' && !given(input.out_panapass) && 'el saldo de Panapass de salida',
    r.deposit > 0 && r.balance.deposit_held < r.deposit - 0.005 && `registrar la garantía (${money(r.deposit)}; recibido ${money(r.balance.deposit_held)})`,
    r.balance.pending > 0.005 && `cobrar el alquiler (faltan ${money(r.balance.pending)})`,
    signature && !(sig && sig.signed_at && !sig.stale) && !r.files.some((f) => f.stage === 'firmado') && 'la firma del cliente (digital, o la foto del contrato firmado en papel)',
  ].filter(Boolean);
}
function requireOpen(db, id, input, opts) {
  const missing = openMissing(db, id, input, opts);
  if (missing.length) fail(409, `No se puede abrir el contrato. Falta: ${missing.join('; ')}.`);
}

/** Lo mismo al recibir el auto: sin km, combustible y Panapass de devolución no se registra. El saldo sin cobrar lo frena R.checkin (el contrato queda pendiente). */
function requireClose(db, id, input = {}) {
  const s = getSettings(db);
  if (s.strict_contract !== '1') return;
  const missing = [
    !given(input.in_km) && 'el kilometraje de devolución',
    !given(input.in_fuel) && 'el combustible de devolución',
    s.country === 'PA' && !given(input.in_panapass) && 'el saldo de Panapass de devolución',
  ].filter(Boolean);
  if (missing.length) fail(409, `No se puede registrar la devolución. Falta: ${missing.join('; ')}.`);
}

/** Link de firma de un conductor adicional (por su lugar en la lista). Primero tiene que estar pedido el contrato del cliente. */
function driverLink(db, id, index) {
  const r = reservationOf(db, id);
  if (!OPEN.includes(r.status)) fail(409, 'Esta reserva ya no está abierta');
  const d = (r.drivers || [])[Number(index)];
  if (!d) fail(404, 'Ese conductor no está en la reserva');
  const row = rowOf(db, r.id);
  if (!row || !row.snapshot) fail(409, 'Primero pedí la firma del cliente: los conductores firman ese mismo contrato');
  let s = driverRows(db, r.id).find((x) => driverKey(x.driver_name, x.driver_doc) === driverKey(d.full_name, d.doc_number));
  if (!s) {
    s = { token: newToken() };
    db.prepare('INSERT INTO driver_signatures (reservation_id, token, driver_name, driver_doc) VALUES (?, ?, ?, ?)').run(r.id, s.token, d.full_name, d.doc_number || '');
    R.log(db, r.id, null, 'firma_conductor_pedida', d.full_name);
  }
  return { token: s.token, name: d.full_name };
}

/** El contrato visto desde el link de un conductor (o null si el código no es de un conductor). */
function driverContract(db, token) {
  const drv = token && db.prepare('SELECT * FROM driver_signatures WHERE token = ?').get(String(token));
  if (!drv) return null;
  const row = rowOf(db, drv.reservation_id);
  const r = R.getReservation(db, drv.reservation_id);
  const still = r && (r.drivers || []).some((d) => driverKey(d.full_name, d.doc_number) === driverKey(drv.driver_name, drv.driver_doc));
  if (!row || !row.snapshot || !still || expired(r)) fail(404, 'Este link ya no está disponible');
  const snap = JSON.parse(row.snapshot);
  return { drv, row, r, snap, stale: changed(db, snap, r) };
}

/** Link de las fotos de la entrega. */
function photosLink(db, id) {
  const r = reservationOf(db, id);
  return { photos_token: ensureRow(db, r.id).photos_token };
}

/** Dónde dejó la agencia el auto: el cliente lo ve en el mensaje y junto a las fotos. */
function setLeftPlace(db, id, place, userId) {
  const r = reservationOf(db, id);
  if (!OPEN.includes(r.status)) fail(409, 'Esta reserva ya no está abierta');
  const text = String(place || '').trim().slice(0, 300);
  ensureRow(db, r.id);
  db.prepare('UPDATE delivery_links SET left_place = ? WHERE reservation_id = ?').run(text || null, r.id);
  R.log(db, r.id, userId, 'auto_dejado', text || null);
  return { left_place: text || null };
}

/**
 * Pre-entrega: el auto queda listo y la reserva sigue confirmada. El alquiler arranca cuando el cliente firma (ver `sign`).
 * Se valida ahora lo mismo que en la entrega, y de nuevo al firmar, por si algo cambió en el medio.
 */
function preDeliver(db, id, input, settings, userId) {
  const r = reservationOf(db, id);
  if (r.status !== 'confirmada') fail(409, 'La pre-entrega se hace con la reserva confirmada');
  const place = String(input.left_place || '').trim().slice(0, 300);
  if (place.length < 3) fail(400, 'Escribí dónde queda el auto');
  // Antes de guardar nada: si las condiciones faltan, no queda una pre-entrega a medias que el cliente complete al firmar un link viejo.
  if (!Array.isArray(input.terms) || !input.terms.length || input.terms.length > 80) fail(400, 'Faltan las condiciones del contrato');
  if (settings.express_requires_payment === '1' && r.balance.pending > 0.005) fail(409, `La entrega express se hace con la reserva paga: falta cobrar ${r.balance.pending}`);
  const { vehicleId, outKm, outFuel } = R.checkoutCheck(db, r, input, userId);
  // Todo junto: si la entrega de más abajo no se puede hacer, tampoco queda guardada la pre-entrega.
  return tx(db, () => {
    if (vehicleId !== r.vehicle_id) R.assignVehicle(db, r.id, vehicleId, userId);
    ensureRow(db, r.id);
    const pre = { vehicle_id: vehicleId, out_km: outKm, out_fuel: outFuel, out_panapass: R.balanceOf(input.out_panapass), out_notes: String(input.out_notes || '').trim().slice(0, 2000) || null };
    db.prepare('UPDATE delivery_links SET pre_delivery = ?, left_place = ? WHERE reservation_id = ?').run(JSON.stringify(pre), place, r.id);
    R.log(db, r.id, userId, 'pre_entrega', place);
    const state = requestSignature(db, r.id, input.terms, settings, userId, input.terms_en);
    if (!state.signed_at || state.stale) return state;
    // Ya había firmado este mismo contrato y no va a firmar de nuevo: el alquiler arranca ahora (Mateo, 30/12).
    R.checkout(db, r.id, pre, userId);
    return { ...stateOf(db, reservationOf(db, r.id)), started: true };
  });
}

/** Link para que el cliente suba las fotos al devolver el auto. Sirve mientras el alquiler está en curso. */
function returnLink(db, id) {
  const r = reservationOf(db, id);
  if (r.status !== 'en_curso') fail(409, 'El link de devolución se manda con el alquiler en curso');
  return { return_token: ensureRow(db, r.id).return_token };
}

/**
 * Link para que el cliente complete sus datos y suba las fotos de su licencia y documento antes de retirar
 * (reserva express: a esa hora no lo recibe nadie). Sirve hasta que se entrega el auto.
 */
const BEFORE_PICKUP = ['pendiente', 'confirmada'];
const DOC_FIELDS = ['doc_number', 'address', 'birth_date', 'license_number', 'license_expiry'];
const DOC_PHOTOS = ['carnet_frente', 'carnet_dorso', 'dni_frente', 'pasaporte']; // los mismos lugares que la ficha del cliente
const isDate = (v) => /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v);

function docsLink(db, id) {
  const r = reservationOf(db, id);
  if (!BEFORE_PICKUP.includes(r.status)) fail(409, 'Los datos se le piden al cliente antes de entregar el auto');
  return { docs_token: ensureRow(db, r.id).docs_token };
}

function docsOf(db, token) {
  const row = token && db.prepare('SELECT reservation_id FROM delivery_links WHERE docs_token = ?').get(String(token));
  const r = row && db.prepare('SELECT id, code, status, customer_id, return_at, customer_no_drive FROM reservations WHERE id = ?').get(row.reservation_id);
  if (!r || !BEFORE_PICKUP.includes(r.status)) fail(404, 'Este link ya no está disponible');
  return r;
}
const docPhotos = (db, customerId) => db.prepare('SELECT kind FROM customer_files WHERE customer_id = ?').all(customerId).map((f) => f.kind);

/** Al cliente no se le devuelven los datos guardados: sólo qué falta completar y qué fotos ya subió. */
function viewDocs(db, token) {
  const r = docsOf(db, token);
  const c = db.prepare('SELECT * FROM customers WHERE id = ?').get(r.customer_id);
  const s = getSettings(db);
  return {
    company: s.company_name || '',
    // Panamá: American Express se cobra aparte, coordinando con la agencia.
    amex_phone: s.country === 'PA' ? String(s.chat_whatsapp || s.company_phone || '').trim().replace(/^(?=\d)/, '+') : '',
    code: r.code,
    name: String(c.full_name || '').split(' ')[0],
    no_drive: Boolean(r.customer_no_drive), // si no maneja, no se le pide la licencia
    missing: DOC_FIELDS.filter((f) => !(r.customer_no_drive && f.startsWith('license_')) && !String(c[f] || '').trim()),
    photos: docPhotos(db, r.customer_id).filter((k) => DOC_PHOTOS.includes(k)),
  };
}

/** Guarda lo que completó el cliente, sin pisar lo que ya cargó la agencia. Sin la foto de la licencia no se da por terminado. */
function saveDocs(db, token, input) {
  const r = docsOf(db, token);
  const data = {};
  for (const f of DOC_FIELDS) data[f] = String(input[f] || '').trim().slice(0, 200);
  for (const f of ['birth_date', 'license_expiry']) if (data[f] && !isDate(data[f])) fail(400, 'Revisá las fechas');
  if (data.license_expiry && data.license_expiry < r.return_at.slice(0, 10)) fail(400, 'Tu licencia vence antes de la devolución. Tiene que estar vigente todo el alquiler.');
  // Tres fotos obligatorias: la licencia de los dos lados (si maneja) y la cédula o el pasaporte.
  const photos = docPhotos(db, r.customer_id);
  if (!r.customer_no_drive && !photos.includes('carnet_frente')) fail(400, 'Subí la foto del frente de tu licencia de conducir');
  if (!r.customer_no_drive && !photos.includes('carnet_dorso')) fail(400, 'Subí la foto del dorso de tu licencia de conducir');
  if (!photos.includes('dni_frente') && !photos.includes('pasaporte')) fail(400, 'Subí la foto de tu cédula o de tu pasaporte');
  for (const f of DOC_FIELDS) if (data[f]) db.prepare(`UPDATE customers SET ${f} = ? WHERE id = ? AND (${f} IS NULL OR ${f} = '')`).run(data[f], r.customer_id);
  R.log(db, r.id, null, 'datos_cliente', 'El cliente completó sus datos y subió sus fotos desde el link');
  return { ok: true };
}

/** ¿Se puede subir otra foto? Se comprueba antes de leer el archivo: el link es público. */
function docsUploadTarget(db, token, kind) {
  const r = docsOf(db, token);
  if (!DOC_PHOTOS.includes(kind)) fail(400, 'Foto desconocida');
  return r;
}

const MAX_RETURN_PHOTOS = 30;

function returnOf(db, token) {
  const row = token && db.prepare('SELECT reservation_id FROM delivery_links WHERE return_token = ?').get(String(token));
  if (!row) fail(404, 'Este link ya no está disponible');
  return db.prepare('SELECT id, code, status FROM reservations WHERE id = ?').get(row.reservation_id);
}

function viewReturn(db, token) {
  const r = returnOf(db, token);
  return { company: getSettings(db).company_name || '', code: r.code, can_upload: r.status === 'en_curso' };
}

/** ¿Se puede subir otra foto? Se comprueba antes de leer el archivo: el link es público. */
function returnUploadTarget(db, token) {
  const r = returnOf(db, token);
  if (r.status !== 'en_curso') fail(409, 'Este alquiler ya está cerrado');
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM reservation_files WHERE reservation_id = ? AND stage = 'devolucion'").get(r.id);
  if (n >= MAX_RETURN_PHOTOS) fail(409, `Ya se cargaron ${MAX_RETURN_PHOTOS} fotos. Si falta algo, escribile a la agencia.`);
  return r;
}

function publicContract(db, token) {
  const row = token && db.prepare('SELECT * FROM delivery_links WHERE token = ?').get(String(token));
  if (!row || !row.snapshot) fail(404, 'Este link ya no está disponible');
  const snap = JSON.parse(row.snapshot);
  const r = R.getReservation(db, row.reservation_id);
  if (expired(r)) fail(404, 'Este link ya no está disponible');
  const stale = changed(db, snap, r);
  return { row, r, snap, stale };
}

const photoFiles = (db, id) => db.prepare("SELECT id, name, mime, path FROM reservation_files WHERE reservation_id = ? AND stage = 'entrega' AND mime LIKE 'image/%' ORDER BY id").all(id);
// Los mismos datos que el contrato impreso: km, combustible y observaciones de la entrega (o de la pre-entrega, antes de firmar).
function conditionOf(db, id) {
  const contract = db.prepare('SELECT out_km, out_fuel, out_notes FROM contracts WHERE reservation_id = ?').get(id);
  if (contract) return contract;
  const row = rowOf(db, id);
  return row && row.pre_delivery ? JSON.parse(row.pre_delivery) : null;
}

function viewContract(db, token) {
  const dc = driverContract(db, token);
  if (dc) {
    const { drv } = dc;
    return {
      ...dc.snap,
      ...branding(getSettings(db)),
      photos_token: dc.row.photos_token,
      photos: photoFiles(db, dc.r.id).map((f) => ({ id: f.id, name: f.name })),
      condition: conditionOf(db, dc.r.id),
      left_place: null,
      driver: { name: drv.driver_name, doc: drv.driver_doc },
      lock_signer: proOn(db),
      can_sign: !drv.signed_at && !dc.stale && OPEN.includes(dc.r.status),
      stale: dc.stale,
      signed: drv.signed_at ? { at: drv.signed_at, name: drv.signed_name, doc: drv.signed_doc, hash: drv.signed_hash, image: drv.signed_image } : null,
    };
  }
  const { row, r, snap, stale } = publicContract(db, token);
  return {
    ...snap,
    ...branding(getSettings(db)),
    photos_token: row.photos_token,
    photos: photoFiles(db, r.id).map((f) => ({ id: f.id, name: f.name })),
    condition: conditionOf(db, r.id),
    left_place: row.signed_at ? row.left_place : null, // el lugar del auto se conoce recién al firmar
    lock_signer: proOn(db),
    can_sign: !row.signed_at && !stale && OPEN.includes(r.status),
    stale,
    signed: row.signed_at ? { at: row.signed_at, name: row.signed_name, doc: row.signed_doc, hash: row.signed_hash, image: row.signed_image } : null,
  };
}

const PNG = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/;
const validImage = (image) => {
  const m = typeof image === 'string' && image.length < 400000 && image.match(PNG);
  return Boolean(m) && Buffer.from(m[1], 'base64').subarray(0, 8).toString('latin1') === '\x89PNG\r\n\x1a\n';
};

/** Lo que escribe y dibuja quien firma, revisado. */
function signatureInput(body, fixed = {}) {
  // Funciones en prueba: firma con el nombre y el documento de la reserva; lo que escriba sólo vale si la agencia no lo cargó.
  const name = String(fixed.name || body.name || '').trim().slice(0, 120);
  const doc = String(fixed.doc || body.doc || '').trim().slice(0, 40);
  if (!fixed.name && name.length < 3) fail(400, 'Escribí tu nombre y apellido');
  if (!fixed.doc && doc.length < 5) fail(400, 'Escribí tu número de documento');
  if (body.accepted !== true) fail(400, 'Tenés que aceptar el contrato para firmarlo');
  if (!validImage(body.image)) fail(400, 'Dibujá tu firma');
  return { name, doc };
}

/** Firma de un conductor adicional: no abre ni cambia el alquiler, sólo queda su firma sobre el mismo contrato. */
function signDriver(db, { drv, row, r, stale }, body, ip) {
  if (drv.signed_at) fail(409, 'Este contrato ya está firmado');
  if (stale) fail(409, 'La reserva cambió: pedile a la agencia un link nuevo');
  if (!OPEN.includes(r.status)) fail(409, 'Esta reserva ya no se puede firmar');
  const { name, doc } = signatureInput(body, proOn(db) ? { name: drv.driver_name, doc: drv.driver_doc } : {});
  const at = new Date().toISOString();
  const hash = crypto.createHash('sha256').update([row.snapshot, name, doc, at, body.image].join('|')).digest('hex');
  db.prepare('UPDATE driver_signatures SET signed_at = ?, signed_name = ?, signed_doc = ?, signed_ip = ?, signed_image = ?, signed_hash = ? WHERE id = ?').run(at, name, doc, String(ip || '').slice(0, 64), body.image, hash, drv.id);
  R.log(db, r.id, null, 'firma_conductor', { nombre: name, documento: doc, huella: hash });
  return { ok: true, at, hash, left_place: null };
}

/** El cliente firma. Queda quién, cuándo, desde dónde y una huella de lo firmado. */
function sign(db, token, body, { ip, userAgent }) {
  const dc = driverContract(db, token);
  if (dc) return signDriver(db, dc, body, ip);
  const { row, r, snap, stale } = publicContract(db, token);
  if (row.signed_at) fail(409, 'Este contrato ya está firmado');
  if (stale) fail(409, 'La reserva cambió: pedile a la agencia un link nuevo');
  if (!OPEN.includes(r.status)) fail(409, 'Esta reserva ya no se puede firmar');
  const { name, doc } = signatureInput(body, proOn(db) ? { name: snap.customer_name, doc: snap.customer_doc } : {});
  // Con pre-entrega, firmar completa la entrega. Si no se puede, la firma no se guarda: nunca queda firmado sin alquiler abierto.
  if (row.pre_delivery && r.status === 'confirmada') {
    // Por si se devolvió un pago o se sumó un cargo después de la pre-entrega.
    if (getSettings(db).express_requires_payment === '1' && r.balance.pending > 0.005) fail(409, 'Falta pagar la reserva. Escribile a la agencia.');
    try {
      R.checkout(db, r.id, JSON.parse(row.pre_delivery), null);
    } catch (e) {
      R.log(db, r.id, null, 'entrega_fallida', e.message);
      fail(409, 'No pudimos completar la entrega. Escribile a la agencia.');
    }
  }
  const at = new Date().toISOString();
  // shortcut: la huella cubre qué fotos había (por archivo), no sus bytes; sumar el hash de cada foto si hace falta como prueba.
  const photos = photoFiles(db, r.id);
  const hash = crypto.createHash('sha256').update([row.snapshot, name, doc, at, body.image, photos.map((f) => f.path).join(',')].join('|')).digest('hex');
  db.prepare('UPDATE delivery_links SET signed_at = ?, signed_name = ?, signed_doc = ?, signed_ip = ?, signed_ua = ?, signed_image = ?, signed_hash = ? WHERE reservation_id = ?').run(
    at,
    name,
    doc,
    String(ip || '').slice(0, 64),
    String(userAgent || '').slice(0, 300),
    body.image,
    hash,
    r.id,
  );
  R.log(db, r.id, null, 'firma_cliente', { nombre: name, documento: doc, huella: hash, fotos_vistas: photos.map((f) => f.name) });
  return { ok: true, at, hash, left_place: row.left_place };
}

/** Fotos del auto al entregarlo, para el link del cliente. */
function deliveryPhotos(db, token) {
  const row = token && db.prepare('SELECT reservation_id, left_place, snapshot, signed_at FROM delivery_links WHERE photos_token = ?').get(String(token));
  if (!row) fail(404, 'Este link ya no está disponible');
  const r = db.prepare('SELECT code, status, return_at FROM reservations WHERE id = ?').get(row.reservation_id);
  if (expired(r)) fail(404, 'Este link ya no está disponible');
  const hidden = row.snapshot && !row.signed_at; // firma pedida y todavía sin firmar: el lugar queda oculto
  return { code: r.code, files: photoFiles(db, row.reservation_id), left_place: hidden ? null : row.left_place, condition: conditionOf(db, row.reservation_id) };
}

/**
 * Tarjeta que deja el cliente: sirve para identificarla al retirar el auto, no para cobrarle.
 * El número completo y el código de seguridad nunca llegan al servidor (exigirían certificación PCI):
 * el navegador comprueba el número y manda sólo la marca y los últimos 4 dígitos.
 */
const CARD_BRANDS = ['Visa', 'Mastercard', 'American Express', 'Otra'];

function cardLink(db, id) {
  const r = reservationOf(db, id);
  return { card_token: ensureRow(db, r.id).card_token };
}

/** Link para que el cliente deje la tarjeta después de pedir una reserva por la web o la API. */
function cardUrlFor(db, code, req, query = '') {
  if (!code) return null;
  const r = db.prepare('SELECT id FROM reservations WHERE code = ?').get(String(code));
  return r ? `${req.protocol}://${req.get('host')}/tarjeta/${ensureRow(db, r.id).card_token}${query}` : null;
}

function cardOf(db, token) {
  const row = token && db.prepare('SELECT * FROM delivery_links WHERE card_token = ?').get(String(token));
  if (!row) fail(404, 'Este link ya no está disponible');
  const r = R.getReservation(db, row.reservation_id);
  if (!OPEN.includes(r.status)) fail(404, 'Este link ya no está disponible');
  return { row, r };
}

function viewCard(db, token) {
  const { row, r } = cardOf(db, token);
  const s = getSettings(db);
  return {
    company: s.company_name || '',
    ...branding(s),
    currency: s.currency,
    locale: s.locale,
    code: r.code,
    first_name: String(r.customer_name || '').split(' ')[0],
    deposit: r.deposit,
    card: row.card_last4 ? { holder: row.card_holder, brand: row.card_brand, last4: row.card_last4, exp: row.card_exp } : null,
  };
}

function saveCard(db, token, body, { ip }) {
  const { r } = cardOf(db, token);
  // Si algún dato trae un número de tarjeta, se rechaza sin guardar ni registrar nada.
  if (/\d[\d\s-]{7,}\d/.test(JSON.stringify(body))) fail(400, 'No mandes el número completo de la tarjeta');
  const holder = String(body.holder || '').trim().slice(0, 80);
  const brand = String(body.brand || '');
  const last4 = String(body.last4 || '');
  const exp = String(body.exp || '').trim();
  if (holder.length < 3) fail(400, 'Escribí el nombre del titular, como figura en la tarjeta');
  if (!CARD_BRANDS.includes(brand) || !/^\d{4}$/.test(last4)) fail(400, 'Revisá el número de la tarjeta');
  const m = exp.match(/^(0[1-9]|1[0-2])\/(\d{2})$/);
  if (!m) fail(400, 'Escribí el vencimiento como MM/AA');
  const now = new Date();
  if (2000 + Number(m[2]) < now.getFullYear() || (2000 + Number(m[2]) === now.getFullYear() && Number(m[1]) < now.getMonth() + 1)) fail(400, 'La tarjeta está vencida');
  if (body.accepted !== true) fail(400, 'Confirmá que vas a presentar esta tarjeta al retirar el auto');
  db.prepare('UPDATE delivery_links SET card_holder = ?, card_brand = ?, card_last4 = ?, card_exp = ?, card_at = ?, card_ip = ? WHERE reservation_id = ?').run(
    holder,
    brand,
    last4,
    exp,
    now.toISOString(),
    String(ip || '').slice(0, 64),
    r.id,
  );
  R.log(db, r.id, null, 'tarjeta_dejada', `${brand} terminada en ${last4}`);
  return { ok: true, card: { holder, brand, last4, exp } };
}

module.exports = { branding, driverLink, openMissing, requireOpen, requireClose, docsLink, viewDocs, saveDocs, docsUploadTarget, stateOf, requestSignature, preDeliver, photosLink, setLeftPlace, returnLink, viewReturn, returnUploadTarget, viewContract, sign, deliveryPhotos, cardLink, cardUrlFor, viewCard, saveCard };
