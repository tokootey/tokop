'use strict';

/* ============================================================
   Utilidades
   ============================================================ */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = (v) =>
  v === null || v === undefined
    ? ''
    : String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = { user: null, settings: {}, branches: [], categories: [], extras: [] };

// Formato de números, moneda e impuesto según el país configurado (Ajustes → Empresa y contrato).
const locale = () => state.settings.locale || 'es-AR';
const taxName = () => state.settings.tax_name || 'IVA';
const taxIdLabel = () => state.settings.tax_id_label || 'CUIT';
const num = (n) => Number(n).toLocaleString(locale());
/** "1 reserva" / "3 reservas": en vez de "reserva(s)". */
const plural = (n, one, many) => `${num(n)} ${Number(n) === 1 ? one : many}`;
// WhatsApp: vacío o un número de 8 a 15 dígitos (con +, espacios, guiones o paréntesis).
const validPhone = (s) => !s || (/^[+\d\s().-]+$/.test(s) && String(s).replace(/\D/g, '').length >= 8 && String(s).replace(/\D/g, '').length <= 15);
const phoneHint = () => state.settings.phone_hint || '+00 000 000 000';
const phoneError = () => `Tiene que ser un número con código de país, por ejemplo ${phoneHint()}.`;
// Una fecha que ya pasó (con 5 minutos de margen): se avisa antes de guardar.
// Se mide contra cuándo se abrió el formulario: quien tarda unos minutos en cargar la reserva no dejó el retiro "en el pasado".
// Tope de una hora por si el formulario queda abierto de un día para el otro.
let formOpenedAt = Date.now();
const isPast = (d) => d < new Date(Math.max(formOpenedAt, Date.now() - 3600000) - 5 * 60000);
const money = (n) => {
  const cur = state.settings.currency || 'ARS';
  try {
    return new Intl.NumberFormat(locale(), { style: 'currency', currency: cur, maximumFractionDigits: 2 }).format(n || 0);
  } catch {
    return `${cur} ${Number(n || 0).toFixed(2)}`;
  }
};
// Las fechas también se escapan: se muestran dentro de HTML.
const fmtDT = (s) => (s ? esc(`${String(s).slice(8, 10)}/${String(s).slice(5, 7)}/${String(s).slice(0, 4)} ${String(s).slice(11, 16)}`) : '');
// Horas que guarda la base por su cuenta (CURRENT_TIMESTAMP): vienen en hora universal (UTC);
// se muestran en la hora de la compu o el celular de quien mira, que es la de la agencia.
const stampLocal = (s) => (s ? localISO(new Date(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : `${String(s).replace(' ', 'T')}Z`)) : '');
const fmtD = (s) => (s ? esc(`${String(s).slice(8, 10)}/${String(s).slice(5, 7)}/${String(s).slice(0, 4)}`) : '');
const pad = (n) => String(n).padStart(2, '0');
const localISO = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());

const STATUS_LABEL = {
  pendiente: 'Pendiente',
  confirmada: 'Confirmada',
  en_curso: 'En curso',
  finalizada: 'Finalizada',
  cancelada: 'Cancelada',
  no_show: 'No show',
  disponible: 'Disponible',
  alquilado: 'Alquilado',
  mantenimiento: 'En el taller',
  fuera_servicio: 'Fuera de servicio',
  procesada: 'Procesada',
  duplicada: 'Duplicada',
  error: 'Error',
  recibida: 'Recibida',
  cotizador: 'Cotizador',
  web: 'Por internet',
  manual: 'Mostrador',
  importado: 'Importada',
  abierto: 'Abierto',
  cerrado: 'Cerrado',
};
const badge = (s) => `<span class="badge b-${esc(s)}">${esc(STATUS_LABEL[s] || s)}</span>`;
const sourceBadge = (s) => (s === 'manual' ? '' : ` <span class="badge b-cotizador">${esc(STATUS_LABEL[s] || s)}</span>`);
const fuel = (n) => (n === null || n === undefined ? '' : `${n}/8`);
// Modo "autos para choferes" (Configuración → Tipo de negocio): alquiler por período que se renueva solo.
const choferesMode = () => state.settings.business_mode === 'choferes';
// Solo las agencias a las que el dueño de Floty se lo activa: cada auto elige si paga cada 24 o cada 12 horas.
const payModes = () => choferesMode() && state.settings.rent_period === 'dia' && String(state.settings.pay_modes) === '1';
// Funciones en prueba: las activa el dueño de Floty por agencia, desde el panel.
const proOn = () => String(state.settings.pro_features) === '1';
const searchOn = () => String(state.settings.fleet_search) === '1';
/** Renglones del impuesto de un precio. Con el ajuste tax_breakdown: el importe gravable (sin impuesto) y el impuesto aparte; si no, un solo renglón. */
const taxRows = (q, sp = '') =>
  !q.tax_rate
    ? []
    : String(state.settings.tax_breakdown) === '1' && q.total !== undefined
      ? [
          [`Importe gravable (antes de ${taxName()})`, money(q.total - q.tax)],
          [`${taxName()} ${q.tax_rate}${sp}%`, money(q.tax)],
        ]
      : [[`${taxName()} ${q.tax_rate}${sp}%${q.tax_included ? ' (incluido)' : ''}`, money(q.tax)]];
const agreedOn = () => String(state.settings.agreed_price) === '1';
const payToolsOn = () => String(state.settings.payment_tools) === '1';
/** Ajuste agreed_price: con precio acordado el cliente ve un solo renglón con ese precio y su impuesto, no los renglones de la tarifa. */
const agreedRows = (r, sp = '') => {
  const q = r.pricing || {};
  if (!agreedOn() || q.calculated_total === undefined) return null;
  // El impuesto guardado es el de la tarifa: acá va el que le corresponde al precio acordado, que ya es el final.
  const tax = q.tax_rate ? Math.round(((q.total * q.tax_rate) / (100 + q.tax_rate)) * 100) / 100 : 0;
  return [[`Alquiler ${r.days} día${r.days === 1 ? '' : 's'}`, money(q.total)], ...taxRows({ ...q, tax }, sp)];
};
const hideEmail = () => String(state.settings.hide_customer_email) === '1';
// Ajuste reserve_now: el retiro de una reserva nueva arranca ahora, en la hora de la agencia (ajuste timezone) y no en la de la computadora.
const reserveNow = () => {
  if (String(state.settings.reserve_now) !== '1') return null;
  const tz = state.settings.timezone;
  const d = tz ? new Date(new Date().toLocaleString('sv-SE', { timeZone: tz }).replace(' ', 'T')) : new Date();
  d.setSeconds(0, 0);
  return d;
};
// Controles estrictos del contrato (los prende cada agencia en Configuración).
const strictOn = () => String(state.settings.strict_contract) === '1';
// Ajustes que cada agencia prende cuando quiere (Configuración): move_confirm, driver_charges, invoice_filters.
const settingOn = (k) => String(state.settings[k]) === '1';
// Choferes: el auto sale sin pedir datos del cliente ni licencia, y sale y vuelve sin fotos obligatorias (reservations.js: quickDelivery).
const quickDelivery = () => choferesMode() && settingOn('quick_delivery');
/** Miniatura de un archivo que no es foto: PDF o, con el ajuste inspection_videos, Video. */
const fileWord = (f) => (String(f.mime || f.type).startsWith('video/') ? 'Video' : 'PDF');
const MAX_VIDEO_MB = 40; // el mismo tope que el servidor (files.js)
/** Ajuste move_confirm: antes de mover un auto se pregunta, con la placa, de dónde sale y a dónde va. */
function confirmMove(v, toId) {
  const name = (id) => (state.branches.find((b) => b.id === Number(id)) || { name: 'sin sucursal' }).name;
  return confirmModal({ title: `Mover ${v.plate}`, text: `Sale de ${name(v.branch_id)} y pasa a ${name(toId)}.`, ok: 'Mover' });
}
// Documentos a gusto de la agencia (Configuración): la cobertura sin su franquicia y el contrato sin la firma de la empresa.
const deductibleText = (x) => (String(state.settings.hide_deductible) === '1' ? '' : ` · ${x.deductible ? `franquicia ${money(x.deductible)}` : 'sin franquicia'}`);
// Páginas del cliente con la marca de la agencia (ajuste public_branding): el servidor manda `branded` y el logo.
const pubLogo = (d) => (d.logo ? `<img src="${esc(d.logo)}" alt="${esc(d.company)}" style="max-height:64px;max-width:200px;display:block;margin:0 auto 10px">` : '');
const pubCode = (d) => `${d.branded ? L('N.º de reserva ', 'Booking no. ') : ''}${esc(d.code)}`;
// Ajuste invoice_naming: con el auto ya devuelto, el documento del contrato se llama Factura.
const invoiceNaming = () => String(state.settings.invoice_naming) === '1';
// Ajuste receivables: cerrar contratos con saldo (administrador) y pantalla Cuentas por cobrar (administrador y contable).
const seesReceivables = () => settingOn('receivables') && !!state.user && ['admin', 'contable'].includes(state.user.role);
const invoiced = (r) => invoiceNaming() && Boolean(r.contract && r.contract.in_at);
// Ajuste title_by_stage: la pantalla se titula con lo que es hoy (reserva, contrato o factura) y su número.
const stageTitle = (r) => (r.contract ? `<small class="muted" style="font-size:.55em;font-weight:600;display:block">Reserva ${esc(r.code)}</small>${invoiced(r) ? 'Factura' : 'Contrato'} ${esc(r.contract.number)}` : `Reserva ${esc(r.code)}`);
const companySigns = () => String(state.settings.hide_company_signature) !== '1';
// Turnos (con modalidad de pago): el chofer de la mañana y el de la noche comparten el auto, cada uno con su precio y su día libre.
const REST_DAYS = [[1, 'Lunes'], [2, 'Martes'], [3, 'Miércoles'], [4, 'Jueves'], [5, 'Viernes'], [6, 'Sábado'], [0, 'Domingo']];
const SHIFT_LABEL = { manana: 'mañana', noche: 'noche' };
// Horario fijo de cada turno de 12 horas: [sale, vuelve].
const SHIFT_HOURS = { manana: [7, 19], noche: [19, 7] };
// shortcut: las tarifas de noche se reconocen por la palabra "noche" en su código o nombre; si otra agencia las llama distinto, agregar el turno a la categoría.
const isNightTariff = (c) => /noche/i.test(`${c.code} ${c.name}`);
// shortcut: las tarifas con día libre se reconocen por "opción 2" / "op 2" en el código o el nombre (Rental Driver); si otra agencia las llama distinto, marcarlo en la categoría.
const isRestTariff = (c) => /\bop(ci[oó]n)?\.?\s*2\b/i.test(`${c.code} ${c.name}`);
const WEEKEND_FROM = [['5', 'Viernes a domingo'], ['6', 'Sábado y domingo']];
const weekendText = (x) => `${Number(x.weekend_from) === 6 ? 'sáb y dom' : 'vie a dom'} ${money(x.weekend_rate)}`;
const termsFields = () =>
  payModes()
    ? `<label>Turno<select name="shift"><option value="">Auto entero (sin turno)</option><option value="manana">Mañana</option><option value="noche">Noche</option></select></label>
      <label>Tarifa <small class="muted">(completa los precios)</small><select name="tariff"><option value="">Escribir los precios a mano</option>${state.categories.filter((c) => c.active).map((c) => `<option value="${c.id}">${esc(c.name)} · ${money(c.daily_rate)}${c.weekend_rate > 0 ? ` (${weekendText(c)})` : ''}</option>`).join('')}</select></label>
      <label>Precio por día del chofer <small class="muted">(vacío = el del auto)</small><input type="number" name="day_rate" min="0" step="any"/></label>
      <label>Precio de fin de semana <small class="muted">(vacío = el mismo)</small><input type="number" name="weekend_rate" min="0" step="any"/></label>
      <label>Fin de semana<select name="weekend_from">${WEEKEND_FROM.map(([n, d]) => `<option value="${n}">${d}</option>`).join('')}</select></label>
      <label>Día libre <small class="muted">(no se cobra)</small><select name="rest_weekday"><option value="">Ninguno</option>${REST_DAYS.map(([n, d]) => `<option value="${n}">${d}</option>`).join('')}</select></label>`
    : '';
/** Con el calendario por turnos se paga siempre por turno: el auto no elige 12 o 24 horas (César, 31/12). */
const payEveryOn = () => payModes() && !settingOn('shift_board');
const termsOf = (f) => (payModes() ? { shift: f.shift || '', day_rate: f.day_rate || '', weekend_rate: f.weekend_rate || '', weekend_from: f.weekend_from || '', rest_weekday: f.rest_weekday ?? '' } : {});
/** "Turno mañana · $ 62.000 por día · vie a dom $ 60.000 · libre los martes" (vacío si el alquiler no tiene nada propio). */
const termsText = (r) =>
  [
    r.shift ? `Turno ${SHIFT_LABEL[r.shift]}` : '',
    r.day_rate > 0 ? `${money(r.day_rate)} por día` : '',
    r.weekend_rate > 0 ? weekendText(r) : '',
    r.rest_weekday !== null && r.rest_weekday !== undefined ? `libre los ${REST_DAYS.find(([n]) => n === Number(r.rest_weekday))[1].toLowerCase()}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
const PERIOD_LABEL = { dia: ['día', 'días'], semana: ['semana', 'semanas'], mes: ['mes', 'meses'] };
const periodWord = (n = 1) => (PERIOD_LABEL[state.settings.rent_period] || PERIOD_LABEL.semana)[Number(n) === 1 ? 0 : 1];
/** Primera línea del precio: "3 días × $ 20.000" o, por períodos, "1 semana × $ 100.000". */
const baseLabel = (q, days) => (q.periods ? `${plural(q.periods, periodWord(1), periodWord(2))} × ${money(q.per_day)}` : `${plural(days, 'día', 'días')}${q.per_day ? ` × ${money(q.per_day)}` : ''}`);

async function api(method, path, body) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 401 && path !== '/auth/login' && path !== '/auth/password') {
    if (state.user) logout(false); // la sesión venció mientras se usaba la app
    throw new Error('Sesión vencida, volvé a ingresar');
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Error ${res.status}`), { details: data.details });
  // Cotizaciones que se cayeron porque esta reserva quedó firme: se avisa después del mensaje normal de la acción.
  if (data && Array.isArray(data.dropped) && data.dropped.length) {
    setTimeout(() => toast(`Se ${data.dropped.length === 1 ? 'canceló la cotización' : 'cancelaron las cotizaciones'} ${data.dropped.join(', ')}: pedía${data.dropped.length === 1 ? '' : 'n'} el mismo auto y fechas`, true), 3200);
  }
  return data;
}
const GET = (p) => api('GET', p);
const POST = (p, b) => api('POST', p, b || {});
const PUT = (p, b) => api('PUT', p, b);
const DEL = (p) => api('DELETE', p);

let toastTimer;
function toast(msg, isError = false) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', isError);
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), isError ? 6000 : 3000);
}
/** Aviso con "Deshacer" (6 segundos): para lo que se toca sin querer, como "Pagado". */
function toastUndo(msg, onUndo) {
  const t = $('#toast');
  t.innerHTML = `<span>${esc(msg)}</span> <button type="button" class="toast-undo">Deshacer</button>`;
  t.classList.remove('err', 'hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), 6000);
  $('.toast-undo', t).addEventListener('click', () => {
    t.classList.add('hidden');
    onUndo();
  });
}

/** Ejecuta una acción mostrando el error como toast. */
async function run(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(e.message, true);
    throw e;
  }
}

function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'file') continue;
    if (el.type === 'checkbox') out[el.name] = el.checked ? 1 : 0;
    else if (el.type === 'number') out[el.name] = el.value === '' ? null : Number(el.value);
    else out[el.name] = el.value === '' ? null : el.value;
  }
  return out;
}

/** Enviar un formulario una sola vez: ni mientras se guarda ni después de guardado (`fn` devuelve true). Un doble toque cargaba dos reservas. */
function onSubmitOnce(form, fn) {
  let busy = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    busy = true;
    let saved;
    try {
      saved = await fn(e);
    } finally {
      busy = saved === true;
    }
  });
}

/* ---------- Modal ---------- */
function openModal(title, html, onSubmit, { wide = false } = {}) {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = html;
  $('.modal-box').style.maxWidth = wide ? '960px' : '720px';
  $('#modal').classList.remove('hidden');
  const form = $('#modal-body form');
  if (form && onSubmit) {
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const btn = form.querySelector('[type=submit]');
      if (btn) btn.disabled = true;
      try {
        // false = el usuario se arrepintió en una confirmación: la ventana queda abierta con lo cargado.
        if ((await onSubmit(formData(form), form)) !== false) closeModal();
      } catch (e) {
        toast(e.message, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    });
    const first = form.querySelector('input:not([type=hidden]), select, textarea');
    if (first) first.focus();
  }
}
function closeModal() {
  $('#modal').classList.add('hidden');
  $('#modal-body').innerHTML = '';
}
/**
 * Pregunta antes de hacer algo (en lugar del cartelito del navegador). Se abre encima de cualquier ventana.
 * `danger`: la acción no tiene vuelta atrás, va en rojo y con aviso. El botón seguro ("Volver") queda elegido.
 * Devuelve una promesa con true (sí) o false (volver, Escape o tocar afuera).
 */
function confirmModal({ title, text, ok = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    const box = document.createElement('div');
    box.className = 'modal confirm-modal';
    box.setAttribute('role', 'alertdialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-labelledby', 'confirm-title');
    box.innerHTML = `<div class="modal-box card confirm-box${danger ? ' danger' : ''}">
        <span class="confirm-ic" aria-hidden="true">${danger ? ICON.alert : ICON.help}</span>
        <h2 id="confirm-title">${esc(title)}</h2>
        <p>${esc(text)}</p>
        ${danger ? '<p class="confirm-warn">Esta acción no se puede deshacer.</p>' : ''}
        <div class="actions"><button class="btn" type="button" data-no>Volver</button><button class="btn ${danger ? 'danger-solid' : 'primary'}" type="button" data-yes>${esc(ok)}</button></div>
      </div>`;
    const done = (v) => {
      document.removeEventListener('keydown', onKey, true);
      box.remove();
      resolve(v);
    };
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      e.stopImmediatePropagation(); // que Escape no cierre también la ventana de abajo
      done(false);
    };
    document.addEventListener('keydown', onKey, true);
    box.addEventListener('click', (e) => {
      if (e.target === box || e.target.closest('[data-no]')) done(false);
      else if (e.target.closest('[data-yes]')) done(true);
    });
    document.body.appendChild(box);
    $('[data-no]', box).focus();
  });
}
document.addEventListener('click', (e) => {
  if (e.target.matches('[data-close]') || e.target.id === 'modal') closeModal();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') closeModal();
});

/* ---------- Formularios genéricos ---------- */
function field(f, value) {
  if (f.when && !f.when()) return ''; // campos que solo van en un tipo de negocio
  const v = value === undefined || value === null ? (f.default ?? '') : value;
  const cls = f.full ? ' class="full"' : '';
  const req = f.required ? ' required' : '';
  if (f.type === 'html') return f.html;
  if (f.type === 'photos') {
    return `<label class="full">${esc(f.label)}<input name="${f.name}" type="file" accept="image/*,application/pdf${settingOn('inspection_videos') ? ',video/*' : ''}" multiple/><button class="btn small" type="button" data-camera style="margin-top:6px">📷 Sacar foto</button>
      <small class="muted">Desde el celular podés sacar las fotos de a una o elegirlas de la galería: se van sumando. Tocá una miniatura para sacarla.${settingOn('inspection_videos') ? ` También podés sumar videos cortos (hasta ${MAX_VIDEO_MB} MB cada uno, unos 20 segundos).` : ''}</small>
      <div class="thumbs photo-preview" style="margin-top:8px"></div></label>`;
  }
  if (f.type === 'checkbox') {
    return `<label class="check${f.full ? ' full' : ''}"><input type="checkbox" name="${f.name}" ${Number(v) ? 'checked' : ''}/> ${esc(f.label)}</label>`;
  }
  if (f.type === 'select') {
    const opts = (typeof f.options === 'function' ? f.options() : f.options)
      .map((o) => {
        const [val, lab] = Array.isArray(o) ? o : [o, STATUS_LABEL[o] || o];
        return `<option value="${esc(val)}" ${String(val) === String(v) ? 'selected' : ''}>${esc(lab)}</option>`;
      })
      .join('');
    return `<label${cls}>${esc(f.label)}<select name="${f.name}"${req}>${f.required ? '' : '<option value=""></option>'}${opts}</select></label>`;
  }
  if (f.type === 'textarea') return `<label${cls}>${esc(f.label)}<textarea name="${f.name}"${req}${f.rows ? ` rows="${Number(f.rows)}"` : ''}>${esc(v)}</textarea></label>`;
  // Ajuste date_typing: la fecha se escribe a mano (DD/MM/AAAA) o se elige con el calendario. El valor sigue en el campo de fecha de siempre, que queda oculto.
  if (f.type === 'date' && settingOn('date_typing')) {
    return `<label${cls}>${esc(f.label)}<span class="date-typed"><input type="text" inputmode="numeric" maxlength="10" placeholder="DD/MM/AAAA" autocomplete="off" data-date-text value="${dmyText(String(v))}"${req}/><button class="btn small" type="button" data-date-pick aria-label="Elegir en el calendario">${ICON.cal}</button><input name="${f.name}" type="date" value="${esc(v)}" tabindex="-1" aria-hidden="true"/></span></label>`;
  }
  const step = f.type === 'number' ? ` step="${f.step || 'any'}"` : '';
  return `<label${cls}>${esc(f.label)}<input name="${f.name}" type="${f.type || 'text'}" value="${esc(v)}"${step}${req} ${f.attrs || ''}/></label>`;
}
/* Ajuste date_typing: el texto DD/MM/AAAA y el campo de fecha de al lado se mantienen iguales, se escriba o se elija en el calendario. */
const dmyText = (iso) => (/^\d{4}-\d{2}-\d{2}/.test(iso) ? `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}` : '');
/** "09121990" → "1990-12-09" si esa fecha existe (30/02 no) y es de 1900 en adelante; si no, ''. */
function typedDate(digits) {
  if (digits.length !== 8) return '';
  const iso = `${digits.slice(4)}-${digits.slice(2, 4)}-${digits.slice(0, 2)}`;
  const d = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === iso && iso >= '1900-01-01' ? iso : '';
}
document.addEventListener('input', (e) => {
  const t = e.target;
  if (!t.matches || !t.matches('[data-date-text]')) return;
  const digits = t.value.replace(/\D/g, '').slice(0, 8);
  t.value = [digits.slice(0, 2), digits.slice(2, 4), digits.slice(4)].filter(Boolean).join('/');
  const real = t.parentElement.querySelector('input[type=date]');
  const iso = typedDate(digits);
  t.setCustomValidity(!digits || iso ? '' : 'Escribí la fecha completa como DD/MM/AAAA, por ejemplo 09/12/1990');
  if (real.value === iso) return;
  real.value = iso;
  real.dispatchEvent(new Event('change', { bubbles: true })); // por si la pantalla recalcula algo con esa fecha
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (!e.isTrusted || t.type !== 'date' || !t.closest('.date-typed')) return;
  const text = t.parentElement.querySelector('[data-date-text]');
  text.value = dmyText(t.value);
  text.setCustomValidity('');
});
document.addEventListener('click', (e) => {
  const b = e.target.closest && e.target.closest('[data-date-pick]');
  if (b) b.nextElementSibling.showPicker();
});
/* Fotos: cada elección se suma a las anteriores (con la cámara del celular sale una foto por vez) y se ven en miniatura. */
const pickedFiles = new WeakMap();
function setPhotos(input, files) {
  const dt = new DataTransfer();
  files.forEach((f) => dt.items.add(f));
  input.files = dt.files;
  pickedFiles.set(input, files);
  const box = input.parentElement.querySelector('.photo-preview');
  if (!box) return;
  box.querySelectorAll('img').forEach((img) => URL.revokeObjectURL(img.src));
  box.innerHTML = files
    .map((f, i) => `<button type="button" class="thumb" data-unpick="${i}" title="Sacar ${esc(f.name)}">${f.type.startsWith('image/') ? `<img alt="${esc(f.name)}" src="${URL.createObjectURL(f)}"/>` : fileWord(f)}</button>`)
    .join('') + (files.length ? `<small class="muted">${files.length} archivo${files.length > 1 ? 's' : ''} elegido${files.length > 1 ? 's' : ''}</small>` : '');
}
document.addEventListener('change', (e) => {
  if (e.target.matches('input[type=file][name=fotos]')) setPhotos(e.target, [...(pickedFiles.get(e.target) || []), ...e.target.files]);
});
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-unpick]');
  if (!b) return;
  e.preventDefault(); // el botón está dentro del <label>: que no abra el selector de archivos
  const input = b.closest('label').querySelector('input[type=file]');
  setPhotos(input, (pickedFiles.get(input) || []).filter((_, i) => i !== Number(b.dataset.unpick)));
});

/* Botón "Sacar foto": abre directo la cámara del celular (en la compu, el selector de archivos) y suma la foto al campo de al lado. */
document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-camera]');
  if (!b) return;
  e.preventDefault(); // está dentro del <label>: que no abra también el selector
  const target = b.closest('label').querySelector('input[type=file]');
  const cam = Object.assign(document.createElement('input'), { type: 'file', accept: 'image/*' });
  cam.setAttribute('capture', 'environment');
  cam.addEventListener('change', () => {
    if (!cam.files.length) return;
    if (target.name === 'fotos') return setPhotos(target, [...(pickedFiles.get(target) || []), ...cam.files]);
    const dt = new DataTransfer();
    dt.items.add(cam.files[0]);
    target.files = dt.files;
  });
  cam.click();
});

const formHtml = (fields, values = {}, submit = 'Guardar') =>
  `<form><div class="form-grid">${fields.map((f) => field(f, values[f.name])).join('')}</div>
   <div class="actions" style="margin-top:16px"><button class="btn primary" type="submit">${esc(submit)}</button><button class="btn" type="button" data-close>Cancelar</button></div></form>`;

/* ============================================================
   Sesión
   ============================================================ */
async function loadCatalogs() {
  const [settings, branches, categories, extras] = await Promise.all([GET('/settings'), GET('/branches'), GET('/categories'), GET('/extras')]);
  Object.assign(state, { settings, branches, categories, extras, agents: settings.insurance_agent === '1' ? await GET('/agents') : [] });
  $('#brand').textContent = settings.company_name || 'Floty';
  const logo = $('.brand img');
  logo.dataset.floty ??= logo.getAttribute('src'); // el de Floty, para volver a él si la agencia no tiene logo
  logo.src = settings.company_logo || logo.dataset.floty;
  $('.brand small').classList.toggle('hidden', !settings.company_name); // "Floty con Floty" no
  document.title = settings.company_name ? `${settings.company_name} · Floty` : 'Floty · Gestión para rent a car';
  renderBranchPick();
}

// Selector de sucursal: con dos o más, Hoy, el calendario, las reservas y los autos muestran solo la elegida. Se recuerda en este navegador.
const BRANCH_KEY = 'floty-sucursal';
const branchQS = (sep = '?') => (state.branch ? `${sep}branch=${state.branch}` : '');
function renderBranchPick() {
  const list = state.branches.filter((b) => b.active && !b.pickup_only); // los puntos de entrega no son sucursales
  let saved = null;
  try {
    saved = localStorage.getItem(BRANCH_KEY); // '' = eligió "Todas"; null = nunca eligió
  } catch {}
  // Sin una elegida en este navegador, arranca en la sucursal asignada al usuario (si tiene).
  const mine = Number(state.user.branch_id);
  state.branch = list.length < 2 || saved === '' ? null : list.some((b) => b.id === Number(saved)) ? Number(saved) : list.some((b) => b.id === mine) ? mine : null;
  $('#branch-pick').classList.toggle('hidden', list.length < 2 || !!state.user.owner_mode);
  $('#branch-select').innerHTML = `<option value="">${L('Todas', 'All')}</option>${list.map((b) => `<option value="${b.id}"${b.id === state.branch ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}`;
}
$('#branch-select').addEventListener('change', (e) => {
  state.branch = Number(e.target.value) || null;
  try {
    localStorage.setItem(BRANCH_KEY, state.branch || '');
  } catch {}
  route();
});

async function startSession() {
  try {
    state.user = await GET('/auth/me');
  } catch {
    return showLogin();
  }
  if (state.user.must_change_password) return showForcedPasswordChange();
  $('#pwchange-screen')?.remove();
  $('#login').classList.add('hidden');
  $('#shell').classList.remove('hidden');
  $('#user-name').textContent = state.user.name;
  $('#acct-btn').textContent = String(state.user.name || '?').trim().slice(0, 1).toUpperCase();
  $$('.admin-only').forEach((el) => el.classList.toggle('hidden', state.user.role !== 'admin'));
  // Contabilidad también ve las estadísticas.
  if (isContable()) $('[data-route=estadisticas]')?.classList.remove('hidden');
  // Panel de Floty: sólo el dueño de Floty (empresas y dominios), nunca las agencias.
  $('#floty-panel').classList.toggle('hidden', !state.user.platform_admin);
  await loadCatalogs();
  $('[data-route=choferes]')?.classList.toggle('hidden', !boardOn());
  // El dueño de Floty no alquila autos: ve solo su panel administrativo.
  document.body.classList.toggle('owner', !!state.user.owner_mode);
  if (state.user.owner_mode) {
    $('#brand').textContent = 'Panel de Floty';
    $('.brand small').classList.add('hidden');
    document.title = 'Panel de Floty';
  }
  checkStale();
  route();
}

/** Si el programa de la ventana negra es más viejo que estas pantallas, avisar cómo reiniciarlo. */
async function checkStale() {
  const h = await fetch('/api/health').then((r) => r.json()).catch(() => ({}));
  if (!h.stale) return;
  const bar = document.createElement('div');
  bar.className = 'stale-bar';
  bar.innerHTML = '<b>La app se actualizó, pero sigue abierto el programa anterior.</b> Cerrá todas las ventanas negras y volvé a abrir <b>iniciar-windows</b>. Mientras tanto, algunas pantallas pueden fallar.';
  document.body.appendChild(bar);
}

function showLogin() {
  $('#pwchange-screen')?.remove();
  $('#shell').classList.add('hidden');
  $('#login').classList.remove('hidden');
}

function logout(callApi = true) {
  if (callApi) POST('/auth/logout').catch(() => {});
  state.user = null;
  closeModal();
  const pw = $('#login-form [name=password]');
  if (pw) pw.value = '';
  showLogin();
}

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#login-error').textContent = '';
  const btn = e.target.querySelector('[type=submit]');
  btn.disabled = true;
  try {
    await api('POST', '/auth/login', formData(e.target));
    startSession();
  } catch (err) {
    $('#login-error').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
});
$('#logout').addEventListener('click', () => logout());
// Menú de cuenta del Panel de Floty: se abre con el botón redondo y se cierra al tocar afuera o con Escape.
const acctMenu = (open) => {
  $('.user-box').classList.toggle('open', open);
  $('#acct-btn').setAttribute('aria-expanded', String(open));
};
$('#acct-btn').addEventListener('click', (e) => {
  e.stopPropagation();
  acctMenu(!$('.user-box').classList.contains('open'));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('#acct-menu')) acctMenu(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') acctMenu(false);
});
$('#change-pw').addEventListener('click', () =>
  openModal('Cambiar mi contraseña', passwordFormHtml(), async (d) => {
    await submitPasswordChange(d);
    toast('Contraseña cambiada. Las otras sesiones abiertas se cerraron.');
  }),
);

const PASSWORD_HINT = 'Mínimo 8 caracteres, con letras y números. Evitá datos fáciles de adivinar.';

function passwordFormHtml(submit = 'Cambiar contraseña') {
  return `<form><div class="form-grid">
    <label class="full">Contraseña actual<input name="current" type="password" required autocomplete="current-password"/></label>
    <label>Contraseña nueva<input name="password" type="password" required minlength="8" autocomplete="new-password"/></label>
    <label>Repetir contraseña nueva<input name="password2" type="password" required minlength="8" autocomplete="new-password"/></label>
    <p class="muted full" style="margin:0">${PASSWORD_HINT}</p>
  </div><div class="actions" style="margin-top:16px"><button class="btn primary" type="submit">${esc(submit)}</button></div></form>`;
}

async function submitPasswordChange(d) {
  if (d.password !== d.password2) throw new Error('Las contraseñas nuevas no coinciden');
  await api('POST', '/auth/password', { current: d.current, password: d.password });
}

/** Primer ingreso con una contraseña de fábrica o puesta por el administrador: hay que cambiarla. */
function showForcedPasswordChange() {
  $('#shell').classList.add('hidden');
  $('#login').classList.add('hidden');
  $('#pwchange-screen')?.remove();
  const wrap = document.createElement('div');
  wrap.id = 'pwchange-screen';
  wrap.className = 'login';
  wrap.innerHTML = `<div class="card login-card"><h1>Elegí tu contraseña</h1>
    <p class="muted">Por seguridad, antes de empezar cambiá la contraseña que te dieron por una propia.</p>
    ${passwordFormHtml('Guardar y entrar')}<p class="error" id="pwchange-error"></p>
    <button type="button" class="btn link" id="pwchange-out">Salir</button></div>`;
  document.body.appendChild(wrap);
  $('#pwchange-out', wrap).addEventListener('click', () => logout());
  $('form', wrap).addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#pwchange-error').textContent = '';
    try {
      await submitPasswordChange(formData(e.target));
      toast('Contraseña guardada');
      startSession();
    } catch (err) {
      $('#pwchange-error').textContent = err.message;
    }
  });
}

/* ============================================================
   Router
   ============================================================ */
const routes = [];
const on = (pattern, handler, navKey) => routes.push({ pattern, handler, navKey });

// Menú corto: "Ajustes" agrupa varias pantallas, que se eligen con pestañas arriba. El taller se maneja desde cada auto.
// Sección del menú que queda marcada (Ajustes, Reservas y Clientes están en "Más").
// detalle: una reserva se abre desde Hoy, el Calendario o Más; el menú deja marcada la sección de la que venías.
const NAV_MENU = { ajustes: 'mas', reservas: 'mas', clientes: 'mas', completa: 'mas', detalle: null };
const NAV_GROUP = { tarifas: 'ajustes', cotizador: 'ajustes', config: 'ajustes', usuarios: 'ajustes', importar: 'ajustes', asistente: 'ajustes' };
const SUBNAV = {
  ajustes: [
    ['tarifas', '#/tarifas', 'Tarifas y sucursales'],
    ['config', '#/config', 'Empresa y contrato', true],
    ['usuarios', '#/usuarios', 'Usuarios', true],
    ['cotizador', '#/cotizador', 'Cotizador web', true, true],
    ['asistente', '#/asistente', 'Link de reservas', true, true],
    ['importar', '#/importar', 'Importar datos', true],
  ],
};
function renderSubnav(group, current) {
  const nav = $('#subnav');
  // tourism: solo para alquiler turístico (en el modo autos para trabajo no aparece).
  const items = (SUBNAV[group] || []).filter(([, , , only, tourism]) => (!only || (only === 'platform' ? state.user.platform_admin : isAdmin())) && !(tourism && choferesMode()));
  nav.classList.toggle('hidden', items.length < 2);
  nav.innerHTML = items.map(([key, href, label]) => `<a href="${href}" class="${key === current ? 'active' : ''}">${esc(label)}</a>`).join('');
}

async function route() {
  if (!state.user) return;
  const hash = location.hash.replace(/^#/, '') || '/panel';
  if (state.user.owner_mode && !/^\/empresas(\/\d+\/estadisticas)?$/.test(hash)) {
    location.hash = '#/empresas'; // vuelve a entrar acá por hashchange
    return;
  }
  // El auxiliar de flota solo tiene Hoy, el calendario, los autos y su cuenta.
  if (isAux() && !/^\/(panel|planning|flota|mas)$/.test(hash)) {
    location.hash = '#/panel';
    return;
  }
  for (const r of routes) {
    const m = hash.match(r.pattern);
    if (m) {
      const group = NAV_GROUP[r.navKey];
      const key = group || r.navKey;
      const menu = key in NAV_MENU ? NAV_MENU[key] : group || r.navKey;
      if (menu !== null) $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.route === menu));
      $('#fab').classList.toggle('hidden', isAux() || isContable() || ['nueva', 'completa'].includes(r.navKey));
      renderSubnav(group, r.navKey);
      closeModal(); // un cartel abierto no queda encima de otra pantalla
      const view = $('#view');
      view.innerHTML = '<p class="muted">Cargando…</p>';
      try {
        await r.handler(view, ...m.slice(1));
        view.classList.remove('enter');
        void view.offsetWidth; // reinicia la animación de entrada
        view.classList.add('enter');
      } catch (e) {
        view.innerHTML = `<div class="card"><p class="error">${esc(e.message)}</p></div>`;
      }
      return;
    }
  }
  location.hash = '#/panel';
}
window.addEventListener('hashchange', route);

/* ============================================================
   Panel
   ============================================================ */
// Lista de primeros pasos para una empresa nueva: sólo la ve el administrador y desaparece al completarla.
function setupCard(setup) {
  if (!setup || !isAdmin() || setup.done === setup.total) return '';
  return `<div class="card setup"><h2>Primeros pasos <span class="count">${setup.done}/${setup.total}</span></h2>
    <p class="muted">Para empezar a trabajar con el sistema completá estos pasos. Esta lista desaparece cuando estén todos hechos.</p>
    <ul class="steps">${setup.steps
      .map((x) => `<li class="${x.done ? 'done' : ''}">${x.done ? '✔' : '○'} ${x.done ? esc(x.label) : `<a href="${esc(x.href)}">${esc(x.label)}</a>`}</li>`)
      .join('')}</ul></div>`;
}

// Pantalla Hoy: lo que el dueño mira primero. Quién sale y quién vuelve hoy, con un botón para cada cosa.
const WEEKDAYS = () => L(['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'], ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);
const dayName = (s) => `${WEEKDAYS()[new Date(String(s).slice(0, 10) + 'T12:00').getDay()]} ${fmtD(s).slice(0, 5)}`;
const WA_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11.5a8.4 8.4 0 0 1-12.4 7.4L3 20.5l1.6-5.4A8.4 8.4 0 1 1 21 11.5z"/></svg>';
// Íconos de línea (se pintan con el color del texto).
const svgIcon = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`;
const ICON = {
  check: svgIcon('M5 12.5l4.5 4.5L19 7.5'),
  key: svgIcon('M14.5 9.5a4 4 0 1 0-3.9 4.9L9 16H7v2H5v2H3v-2.6l6.1-6.1M15 8h.01'),
  in: svgIcon('M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h10'),
  car: svgIcon('M5 16l1.5-5h11L19 16M5 16h14v3H5zM7.5 19v1.5M16.5 19v1.5'),
  road: svgIcon('M4 12h12M12 6l6 6-6 6M20 5v14'),
  wrench: svgIcon('M14.7 6.3a4 4 0 0 0 5 5l-8.4 8.4a2.1 2.1 0 0 1-3-3zM14.7 6.3L17 4'),
  calm: svgIcon('M12 3v2M12 19v2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M3 12h2M19 12h2M5.6 18.4L7 17M17 7l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z'),
  cal: svgIcon('M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM3 10h18M8 3v4M16 3v4'), // el mismo calendario del menú
  list: svgIcon('M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01'),
  plus: svgIcon('M12 5v14M5 12h14'),
  user: svgIcon('M20 21a8 8 0 0 0-16 0M12 13a4 4 0 1 0 0-8 4 4 0 0 0 0 8z'),
  help: svgIcon('M9.1 9a3 3 0 0 1 5.8 1c0 2-3 2.5-3 4.5M12 17.5h.01M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z'),
  doc: svgIcon('M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9zM14 3v6h6M8 13h8M8 17h5'),
  tag: svgIcon('M20.6 13.4l-7.2 7.2a2 2 0 0 1-2.8 0L3 13V3h10l7.6 7.6a2 2 0 0 1 0 2.8zM7.5 7.5h.01'),
  building: svgIcon('M4 21V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v16M16 9h2a2 2 0 0 1 2 2v10M3 21h18M8 7h4M8 11h4M8 15h4'),
  users: svgIcon('M17 21a6 6 0 0 0-12 0M11 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM21 21a5 5 0 0 0-4-4.9M16 3.1a4 4 0 0 1 0 7.8'),
  globe: svgIcon('M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18'),
  link: svgIcon('M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'),
  sheet: svgIcon('M4 4h16v16H4zM4 10h16M4 15h16M10 4v16'),
  lock: svgIcon('M6 11h12v10H6zM8 11V7a4 4 0 0 1 8 0v4'),
  out: svgIcon('M9 20H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h3M16 16l4-4-4-4M20 12H10'),
  panel: svgIcon('M12 3l8 4v5c0 5-3.5 8-8 9-4.5-1-8-4-8-9V7z'),
  money: svgIcon('M3 7h18v10H3zM12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM6 10v.01M18 14v.01'),
  send: svgIcon('M21 3L10 14M21 3l-7 18-4-7-7-4z'),
  backup: svgIcon('M12 3c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3'),
  disk: svgIcon('M3 14h18v6H3zM5 14l2.5-9h9L19 14M7 17h.01M11 17h.01'),
  alert: svgIcon('M12 3.5l9.5 16.5h-19zM12 10v4.5M12 17.5h.01'),
  trash: svgIcon('M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3'),
  chart: svgIcon('M4 20V10M10 20V4M16 20v-7M22 20H2'),
  copy: svgIcon('M9 9h11v11H9zM5 15H4V4h11v1'),
  reset: svgIcon('M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5'),
};
/** Enlace para escribirle por WhatsApp al cliente de una reserva. Con Callbell conectado abre su chat ahí. */
const waLink = (r) => {
  const n = String(r.customer_phone || '').replace(/\D/g, '');
  return n ? `<a class="btn wa" href="${state.settings.callbell ? `/api/reservations/${r.id}/chat` : `https://wa.me/${n}`}" target="_blank" rel="noopener" aria-label="Escribirle por WhatsApp">${WA_ICON}<span>WhatsApp</span></a>` : '';
};

on(/^\/panel$/, async (view) => {
  const d = await GET(`/dashboard${branchQS()}`);
  if (isAux()) return auxPanel(view, d);
  const car = (r) => (r.vehicle_plate ? `${esc([r.vehicle_brand, r.vehicle_model].filter(Boolean).join(' ') || r.category_name)} · ${esc(r.vehicle_plate)}` : `${esc(r.category_name)} · sin auto asignado`);
  const owes = (r) => {
    const due = Math.round((Number(r.total) - Number(r.paid)) * 100) / 100;
    return due > 0 ? `<span class="pill debe">Debe ${money(due)}</span>` : '<span class="pill ok">Pagado</span>';
  };
  // Iniciales con un color fijo por nombre: cada cliente se reconoce de un vistazo.
  const avatar = (name) => {
    const n = String(name || '?').trim();
    const ini = n.split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
    const h = [...n].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
    return `<span class="avatar" style="--h:${h}" aria-hidden="true">${esc(ini)}</span>`;
  };
  const who = (r, lines) => `<div class="trip-who">${avatar(r.customer_name)}<div><b>${esc(r.customer_name)}</b>${lines}</div></div>`;
  const trip = (r, kind) => {
    const out = kind === 'out';
    const at = out ? r.pickup_at : r.return_at;
    const where = out ? r.pickup_branch_name : r.return_branch_name;
    const late = at.slice(0, 10) < d.now.slice(0, 10);
    // Frases con datos en el medio: se arman en cada idioma (i18n.js no las puede traducir por pedazos).
    const when = !out && r.received_at
      ? `Recibido el ${fmtDT(r.received_at)} · falta la inspección`
      : late
      ? `${out ? L('Tenía que salir el', 'Was due out on') : L('Tenía que volver el', 'Was due back on')} ${dayName(at)}`
      : `${fmtDT(at).slice(11)}${where ? ` ${L('en', 'at')} ${esc(where)}` : ''}`;
    const extra = out ? ` · ${L('vuelve el', 'returns on')} ${dayName(r.return_at)}` : '';
    const action = out
      ? `<a class="btn primary" href="#/reservas/${r.id}?accion=checkout">${ICON.key}Entregar el auto</a>`
      : `<a class="btn back" href="#/reservas/${r.id}?accion=checkin">${ICON.in}${r.received_at ? 'Completar la inspección' : 'Recibir el auto'}</a>`;
    return `<div class="trip ${kind}">
      <div class="trip-top" data-href="#/reservas/${r.id}">
        ${who(r, `<small>${car(r)}</small><small>${when}${extra}</small>`)}
        ${owes(r)}
      </div>
      <div class="trip-actions">${action}${waLink(r)}</div>
    </div>`;
  };
  // Pedidos sin confirmar (del link de reservas, del cotizador o cargados como pendientes).
  // Lo que conviene saber antes de confirmar: falta auto, falta licencia, o la reserva tiene notas.
  const pendAlerts = (r) =>
    [!r.vehicle_plate && 'Sin auto asignado', !r.customer_license && 'Falta la licencia del cliente', r.notes && 'Tiene notas'].filter(Boolean);
  // El lugar de retiro (no dónde se tomó la reserva: "Mostrador" se leía como lugar de entrega).
  const pend = (r) => `<div class="trip pend">
      <div class="trip-top" data-href="#/reservas/${r.id}">
        ${who(r, `<small>${esc(r.category_name)}${r.pickup_branch_name ? ` · ${L('retira en', 'pick-up at')} ${esc(r.pickup_branch_name)}` : ''}${sourceBadge(r.source)}</small><small>${dayName(r.pickup_at)} ${fmtDT(r.pickup_at).slice(11)} → ${dayName(r.return_at)}</small>`)}
        <span class="pill">${money(r.total)}</span>
      </div>
      ${pendAlerts(r).length ? `<p class="pend-alerts">${ICON.alert}${pendAlerts(r).map(esc).join(' · ')}</p>` : ''}
      <div class="trip-actions"><button class="btn primary" type="button" data-confirm="${r.id}">${ICON.check}Confirmar</button><a class="btn" href="#/reservas/${r.id}">Ver detalle</a>${waLink(r)}</div>
    </div>`;
  // Salen y Vuelven hoy se pueden cerrar: quedan cerrados en este dispositivo hasta que los abran.
  const shut = foldedHoy();
  const column = (title, icon, color, rows, kind, empty) => `<div class="hoy-col">
      <h2><svg viewBox="0 0 24 24" stroke="${color}" aria-hidden="true"><path d="${icon}"/></svg>${title}${rows.length ? ` <span class="count">${rows.length}</span>` : ''}
        <button type="button" class="btn small" style="margin-left:auto" data-fold="${kind}" aria-expanded="${!shut[kind]}">${shut[kind] ? 'Abrir ▼' : 'Cerrar ▲'}</button></h2>
      <div data-fold-body${shut[kind] ? ' hidden' : ''}>${rows.length ? rows.map((r) => trip(r, kind)).join('') : `<p class="hoy-empty">${ICON.calm}${empty}</p>`}</div>
    </div>`;
  const now = new Date();
  const first = String(state.user.name || '').split(' ')[0];
  const hour = now.getHours();
  const hello = hour < 13 ? L('Buen día', 'Good morning') : hour < 20 ? L('Buenas tardes', 'Good afternoon') : L('Buenas noches', 'Good evening');
  const out = [...d.late_pickups, ...d.pickups_today];
  // Ajuste overdue_column: los que no devolvieron a tiempo van en su columna.
  const apart = settingOn('overdue_column');
  const back = apart ? d.returns_today.filter((r) => !d.overdue.some((x) => x.id === r.id)) : [...d.overdue, ...d.returns_today];
  const tomorrow = d.tomorrow || { pickups: 0, returns: 0 };
  view.innerHTML = `
    <div class="hoy-head">
      <div><div class="date">${esc(now.toLocaleDateString(L('es-AR', 'en-US'), { weekday: 'long', day: 'numeric', month: 'long' }))}</div><h1>${hello}, ${esc(first)}</h1>
        <p class="hello">${out.length + back.length ? L(`Hoy hay ${plural(out.length + back.length, 'movimiento', 'movimientos')} de autos.`, `${plural(out.length + back.length, 'car movement', 'car movements')} today.`) : L('Día tranquilo: hoy no se mueve ningún auto.', 'Quiet day: no cars moving today.')}</p></div>
      <svg class="hoy-art" viewBox="0 0 260 120" preserveAspectRatio="xMaxYMax meet" aria-hidden="true"><path d="M10 110 C 80 110, 90 60, 150 60 S 220 20, 250 14"/><circle class="pin" cx="250" cy="14" r="6"/><g transform="translate(132 40)"><path class="car-ic" d="M0 12a4 4 0 0 1 4-4h2l5-7h12l6 7h1a4 4 0 0 1 4 4v6H0z" style="stroke:none"/><circle cx="8" cy="18" r="4" fill="#0f1a2e" style="stroke:none"/><circle cx="26" cy="18" r="4" fill="#0f1a2e" style="stroke:none"/></g></svg>
    </div>
    <div class="hoy-counts">
      <a href="#/flota?estado=disponible"><i class="ic free" aria-hidden="true">${ICON.car}</i><b>${d.fleet.disponible || 0}</b><span>autos libres</span></a>
      <a href="#/flota?estado=alquilado"><i class="ic out" aria-hidden="true">${ICON.road}</i><b>${d.fleet.alquilado || 0}</b><span>alquilados</span></a>
      <a href="#/flota?estado=mantenimiento"><i class="ic shop" aria-hidden="true">${ICON.wrench}</i><b>${d.fleet.mantenimiento || 0}</b><span>en el taller</span></a>
    </div>
    ${d.quote_errors ? `<div class="notice warn">Hay <b>${plural(d.quote_errors, 'solicitud', 'solicitudes')}</b> del cotizador o del formulario web con error. <a href="#/cotizador">Revisar bandeja</a></div>` : ''}
    ${
      (d.reminders || []).length
        ? `<div class="card"><h2>Recordatorios para mandar <span class="count">${d.reminders.length}</span></h2>
            <p class="muted">Clientes que retiran su auto en las próximas 12 horas.</p>
            <div class="daylist">${d.reminders
              .map(
                (r) => `<div class="reminder-row"><span><b>${esc(r.customer_name)}</b> · ${fmtDT(r.pickup_at)}${r.reminder_at === 'error' ? ' <small class="error">No salió solo</small>' : ''}</span>
                  <a class="btn small ok" data-remind="${r.id}" href="${esc(waText(r, r.text))}" target="_blank" rel="noopener">${WA_ICON}Mandar recordatorio</a></div>`,
              )
              .join('')}</div></div>`
        : ''
    }
    ${d.pending.length ? `<div class="hoy-col"><h2>Para confirmar <span class="count">${d.pending_confirmation}</span></h2><div class="hoy-pending">${d.pending.map(pend).join('')}</div></div>` : ''}
    <div class="hoy-cols${apart ? ' three' : ''}">
      ${column('Salen hoy', 'M5 12h14M13 6l6 6-6 6', 'var(--primary)', out, 'out', 'Hoy no sale ningún auto.')}
      ${column('Vuelven hoy', 'M19 12H5M11 6l-6 6 6 6', '#c2410c', back, 'back', 'Hoy no vuelve ningún auto.')}
      ${apart ? column('Morosos', 'M12 3.5l9.5 16.5h-19zM12 10v4.5M12 17.5h.01', '#b91c1c', d.overdue, 'late', 'Nadie está atrasado con la devolución.') : ''}
    </div>
    ${
      (d.open_contracts || []).length
        ? `<div class="card"><h2>Contratos pendientes de cierre <span class="count">${d.open_contracts.length}</span></h2><div class="daylist">${d.open_contracts
            .map((r) => `<div class="dayrow click" data-href="#/reservas/${r.id}"><span class="plate">${esc(r.vehicle_plate || '—')}</span><div class="who"><b>${esc(r.customer_name)}</b><small>${esc(r.code)} · ${esc(r.pending_note || '')}</small></div><span></span><span></span></div>`)
            .join('')}</div></div>`
        : ''
    }
    <p class="hoy-next">Mañana: ${tomorrow.pickups === 1 ? 'sale 1 auto' : `salen ${tomorrow.pickups} autos`}, ${tomorrow.returns === 1 ? 'vuelve 1' : `vuelven ${tomorrow.returns}`}. <a href="#/planning">Ver calendario</a></p>
    ${d.choferes ? choferesCards(d.choferes) : ''}
    ${/* Lo del día va primero; los primeros pasos de una empresa nueva, abajo. */ setupCard(d.setup)}
    ${
      !d.choferes && isAdmin() && (d.alerts.rates || []).length
        ? `<div class="card"><h2>Tarifas por completar <span class="count">${d.alerts.rates.length}</span></h2>
            <div class="notice warn">${d.alerts.rates.map(esc).join('<br>')}</div><p class="muted"><a href="#/tarifas">Ir a Tarifas</a></p></div>`
        : ''
    }
    ${
      d.alerts.documents.length
        ? `<div class="card"><h2>Vencimientos de los próximos 30 días <span class="count">${d.alerts.documents.length}</span></h2>
            <p class="muted">Seguro, ${inspectionWord()}, cédula de circulación y service de cada auto: avisa un mes antes.</p>
            <div class="daylist">${d.alerts.documents.map(dueRow).join('')}</div></div>`
        : ''
    }
    ${
      // En el modo choferes esta lista ya sale en su propia tarjeta.
      !d.choferes && (d.alerts.service_km || []).length
        ? `<div class="card"><h2>Les toca service por kilómetros <span class="count">${d.alerts.service_km.length}</span></h2><div class="daylist">${d.alerts.service_km
            .map((v) => `<div class="dayrow"><span class="plate">${esc(v.plate)}</span><div><small>Tiene</small><b>${num(v.km)} km</b></div><div><small>Service a los</small><b>${num(v.next_service_km)} km</b></div><span></span></div>`)
            .join('')}</div></div>`
        : ''
    }`;
  // Antes de confirmar se ve lo importante (auto, notas, lo que falta); al confirmar se abre el voucher.
  // Con el WhatsApp de la agencia conectado lo manda el sistema; si no, se abre WhatsApp con el mensaje escrito y queda anotado.
  $$('[data-fold]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const body = b.closest('.hoy-col').querySelector('[data-fold-body]');
      body.hidden = !body.hidden;
      b.textContent = body.hidden ? 'Abrir ▼' : 'Cerrar ▲';
      b.setAttribute('aria-expanded', String(!body.hidden));
      saveFoldedHoy({ ...foldedHoy(), [b.dataset.fold]: body.hidden });
    }),
  );
  $$('[data-remind]', view).forEach((a) =>
    a.addEventListener('click', async (e) => {
      if (state.settings.whatsapp_api) e.preventDefault();
      await run(() => POST(`/reservations/${a.dataset.remind}/reminder`), state.settings.whatsapp_api ? 'Recordatorio enviado' : null).catch(() => {});
      route();
    }),
  );
  $$('[data-confirm]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const r = d.pending.find((x) => x.id === Number(b.dataset.confirm));
      const alerts = pendAlerts(r).filter((a) => a !== 'Tiene notas');
      openModal(
        `Confirmar ${r.code}`,
        `<dl class="confirm-facts">
          <div><dt>Cliente</dt><dd>${esc(r.customer_name)}</dd></div>
          <div><dt>Retira</dt><dd>${fmtDT(r.pickup_at)}${r.pickup_branch_name ? ` · ${esc(r.pickup_branch_name)}` : ''}</dd></div>
          <div><dt>Devuelve</dt><dd>${fmtDT(r.return_at)}</dd></div>
          <div><dt>Auto</dt><dd>${r.vehicle_plate ? `<span class="plate">${esc(r.vehicle_plate)}</span> ${esc([r.vehicle_brand, r.vehicle_model].filter(Boolean).join(' '))}` : `<span class="warn-text">Sin auto asignado</span> · ${esc(r.category_name)}`}</dd></div>
          <div><dt>Total</dt><dd>${money(r.total)}</dd></div>
          ${r.notes ? `<div class="wide"><dt>Notas</dt><dd class="notes-box">${esc(r.notes)}</dd></div>` : ''}
        </dl>
        ${alerts.length ? `<div class="notice warn">${alerts.map(esc).join('. ')}. Podés confirmarla igual y completarlo antes de la entrega.</div>` : ''}
        <form class="form"><div class="actions"><a class="btn" href="#/reservas/${r.id}" data-close>Abrir la reserva</a><button class="btn primary" type="submit">${ICON.check}Confirmar reserva</button></div></form>`,
        async () => {
          await POST(`/reservations/${r.id}/status`, { status: 'confirmada' });
          toast('Reserva confirmada');
          location.hash = `#/reservas/${r.id}?accion=voucher`;
        },
      );
    }),
  );
  if (!tourSeen()) showTour();
}, 'panel');

/* ---------- Guía: recorrido corto la primera vez que se entra a Hoy ---------- */
const TOUR = [
  [null, 'Bienvenido a Floty', 'Te mostramos en un minuto cómo se usa. Son cinco pasos.'],
  ['#nav a[data-route=panel]', 'Hoy', 'Lo primero que mirás cada mañana: quién retira y quién devuelve un auto, cuánto debe cada uno y los pedidos para confirmar.'],
  ['#fab', 'Nueva reserva', 'Fechas, auto y cliente en un minuto. Después le mandás el voucher por WhatsApp.'],
  ['#nav a[data-route=planning]', 'Calendario', 'Qué auto está ocupado cada día. Tocá un espacio libre para reservar ahí.'],
  ['#nav a[data-route=mas]', 'Más', 'Todas las reservas, los clientes, el taller, los precios y los ajustes. Los pedidos que llegan de tu página web te aparecen en Hoy, en "Para confirmar".'],
];
const tourSeen = () => {
  try {
    return localStorage.getItem('floty_tour') === '1';
  } catch {
    return true; // sin almacenamiento no se puede recordar: mejor no mostrarlo cada vez
  }
};
function showTour(step = 0) {
  $('#tour')?.remove();
  $$('.tour-hi').forEach((el) => el.classList.remove('tour-hi'));
  const end = () => {
    $('#tour')?.remove();
    $$('.tour-hi').forEach((el) => el.classList.remove('tour-hi'));
    try {
      localStorage.setItem('floty_tour', '1');
    } catch {}
  };
  if (step >= TOUR.length) return end();
  const [target, title, text] = TOUR[step];
  const el = target && $(target);
  // getClientRects y no offsetParent: el botón "Nueva reserva" es fijo y no tiene offsetParent.
  if (el && el.getClientRects().length) el.classList.add('tour-hi');
  const box = document.createElement('div');
  box.id = 'tour';
  box.className = 'tour';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-label', 'Cómo funciona Floty');
  box.innerHTML = `<div class="card tour-card">
      <div class="tour-dots" aria-hidden="true">${TOUR.map((_, i) => `<i class="${i === step ? 'on' : ''}"></i>`).join('')}</div>
      <h2>${esc(title)}</h2><p>${esc(text)}</p>
      <div class="actions"><button class="btn primary" type="button" data-next>${step === TOUR.length - 1 ? 'Listo' : 'Siguiente'}</button><button class="btn link" type="button" data-skip>Saltar</button></div>
    </div>`;
  document.body.appendChild(box);
  $('[data-next]', box).addEventListener('click', () => showTour(step + 1));
  $('[data-skip]', box).addEventListener('click', end);
  $('[data-next]', box).focus();
}
on(/^\/guia$/, () => {
  location.hash = '#/panel';
  showTour();
}, 'panel');

// Los menús "Más acciones" se cierran al elegir una opción o al tocar afuera.
document.addEventListener('click', (e) => {
  $$('details.menu[open]').forEach((d) => {
    if (!d.contains(e.target) || e.target.closest('.menu-list button')) d.removeAttribute('open');
  });
});
document.addEventListener('click', (e) => {
  const tr = e.target.closest('[data-href]');
  if (tr && !e.target.closest('button, a, input, select')) location.hash = tr.dataset.href;
});

/* ============================================================
   Auxiliar de flota: fotos, km y combustible. No entra a las reservas ni ve precios.
   ============================================================ */
const isAux = () => !!state.user && state.user.role === 'auxiliar';
// Qué listas de Hoy cerró esta persona (sólo en este dispositivo; si el navegador no guarda, quedan abiertas).
const foldedHoy = () => {
  try {
    return JSON.parse(localStorage.getItem('floty_hoy_cerrado')) || {};
  } catch {
    return {};
  }
};
const saveFoldedHoy = (v) => {
  try {
    localStorage.setItem('floty_hoy_cerrado', JSON.stringify(v));
  } catch {}
};
const ROLE_LABEL = { admin: 'Administrador', operador: 'Operador', auxiliar: 'Auxiliar de flota', contable: 'Contabilidad (consulta y gastos)' };
const isContable = () => !!state.user && state.user.role === 'contable';
// Ajuste customer_notes_docs: notas del cliente en la reserva, el contrato y la factura; las internas las ven administrador y operador.
const custNotesOn = () => settingOn('customer_notes_docs');
const seesInternalNotes = () => custNotesOn() && !!state.user && ['admin', 'operador'].includes(state.user.role);
// Palabra que se entiende en todos los países; Panamá (Ancon) pidió "Revisado".
const inspectionWord = () => (state.settings.country === 'PA' ? 'Revisado' : 'Inspección técnica');
/** Vencimientos de un auto: seguro, inspección y cédula de circulación (rojo si venció, ámbar si falta poco). */
const dueList = (v) => [
  ['Seguro', v.insurance_expiry],
  [inspectionWord(), v.vtv_expiry],
  ...(state.settings.country === 'AR' ? [] : [['Cédula de circulación', v.registration_expiry]]),
  ...(choferesMode() ? [['Habilitación', v.permit_expiry]] : []),
  ['Service', v.service_due],
];
/** Un renglón por auto con todos sus vencimientos. */
const dueRow = (v) => `<div class="dayrow docs" style="grid-template-columns:120px repeat(${dueList(v).length},minmax(0,1fr))"><span class="plate">${esc(v.plate)}</span>${dueDocs(v)}</div>`;
const dueDocs = (v) =>
  dueList(v)
    .map(([label, d]) => `<div><small>${label}</small><b class="doc-${d ? dueTone(d) : 'wait'}">${fmtD(d) || '—'}</b></div>`)
    .join('');

/** Km y combustible de un auto: quedan como punto de partida de la entrega y de la devolución. */
const auxReadingFields = (v) => [
  // Texto y no número: "41.200" o "41,200" el navegador los rechazaba y el auxiliar no podía guardar.
  { name: 'km', label: `Km (tiene ${num(v.km || 0)})`, required: true, attrs: 'inputmode="numeric" autocomplete="off"' },
  { name: 'fuel', label: 'Combustible (octavos)', type: 'select', options: [['', 'Elegí…'], ...FUEL_OPTS], required: true },
  // Funciones en prueba: el saldo de Panapass lo carga la oficina, no el auxiliar.
  ...(proOn() ? [] : panapassField('panapass', `Saldo de Panapass${v.panapass === null || v.panapass === undefined ? '' : ` (tiene ${num(v.panapass)})`}`)),
];
const auxSaveReading = (v, d) => {
  d = { ...d, km: Number(String(d.km).replace(/\D/g, '')) }; // sólo los dígitos: los puntos y comas son de miles
  if (d.km < (Number(v.km) || 0)) throw new Error(`El km no puede ser menor al que ya tiene el auto (${num(v.km)})`);
  const panapass = d.panapass === undefined || d.panapass === '' || d.panapass === null ? v.panapass : Number(d.panapass);
  return d.km !== v.km || Number(d.fuel) !== v.fuel || panapass !== v.panapass ? PUT(`/vehicles/${v.id}`, { km: d.km, fuel: Number(d.fuel), ...(panapassOn() ? { panapass } : {}) }) : null;
};

/** Lo que hace el auxiliar con un alquiler: ver y sumar fotos de entrega y devolución, y cargar km y combustible. */
async function auxTrip(r) {
  const canAssign = settingOn('aux_assign') && ['pendiente', 'confirmada'].includes(r.status);
  const [files, v, free] = await Promise.all([GET(`/reservations/${r.id}/files`), r.vehicle_id ? GET(`/vehicles/${r.vehicle_id}`) : null, canAssign ? GET(`/reservations/${r.id}/available-vehicles`) : []]);
  // Ajuste aux_assign: los autos libres que hoy están en la playa, más el que ya tiene puesto.
  const plates = free.filter((x) => x.status !== 'alquilado' && x.id !== r.vehicle_id).map((x) => [x.id, `${x.plate} · ${x.brand} ${x.model}`]);
  if (v) plates.unshift([v.id, `${v.plate} · ${v.brand} ${v.model}`]);
  const canSend = settingOn('aux_send_photos') && files.some((f) => f.mime.startsWith('image/'));
  const thumbs = (stage) => {
    const list = files.filter((f) => f.stage === stage);
    return `<h3 style="margin-top:12px">${STAGE_LABEL[stage]} <small class="muted">(${list.length})</small></h3>
      <div class="thumbs">${
        list
          .map((f) => `<a class="thumb" target="_blank" rel="noopener" title="${esc(f.name)}">${f.mime.startsWith('image/') ? `<img alt="${esc(f.name)}" data-thumb="${f.id}"/>` : `<span data-thumb="${f.id}">${fileWord(f)}</span>`}</a>`)
          .join('') || '<span class="muted">Sin fotos todavía.</span>'
      }</div>`;
  };
  openModal(
    `${r.code} · ${v ? v.plate : 'sin auto asignado'}`,
    `<p class="muted">${esc(r.customer_name)} · ${fmtDT(r.pickup_at)} → ${fmtDT(r.return_at)}</p>
     ${thumbs('entrega')}${thumbs('devolucion')}
     ${canSend ? (r.customer_phone ? `<p style="margin-top:12px"><button class="btn wa" type="button" id="aux-send-photos">${WA_ICON}<span>Mandar las fotos al cliente</span></button></p>` : '<p class="muted" style="margin-top:12px">El cliente no tiene teléfono cargado: las fotos se las manda la oficina.</p>') : ''}
     ${formHtml(
       [
         ...(canAssign ? [{ name: 'assign_plate', label: v ? 'Placa' : 'Placa (elegí el auto para cargar el km y el combustible)', type: 'select', options: plates, full: true }] : []),
         { name: 'stage', label: 'Las fotos nuevas son de', type: 'select', options: [['entrega', 'La entrega'], ['devolucion', 'La devolución']], required: true },
         { name: 'fotos', label: 'Fotos del auto (frente, laterales, cola, interior, tablero con km y combustible)', type: 'photos' },
         ...(v ? auxReadingFields(v) : []),
         { name: 'note', label: 'Notas (queda en el historial de la reserva)', type: 'textarea', full: true, rows: 2 },
       ],
       // El km y el combustible no vienen puestos: los carga quien tiene el auto delante.
       { stage: r.status === 'en_curso' ? 'devolucion' : 'entrega', ...(v || {}), km: '', fuel: '', assign_plate: r.vehicle_id || '' },
     )}`,
    async (d, form) => {
      // Funciones en prueba: al recibir el auto las fotos no son obligatorias; el km y el combustible sí.
      const photosOptional = proOn() && d.stage === 'devolucion';
      if (!photosOptional && !form.fotos.files.length && !files.some((f) => f.stage === d.stage && f.mime.startsWith('image/'))) {
        toast('Faltan las fotos del auto: sacá al menos una', true);
        return false;
      }
      if (v) await auxSaveReading(v, d);
      await uploadFiles(r.id, d.stage, form.fotos.files);
      if (String(d.note || '').trim()) await POST(`/reservations/${r.id}/note`, { note: `${STAGE_LABEL[d.stage]}: ${String(d.note).trim()}` });
      toast('Guardado');
      route();
    },
  );
  // Elegir la placa la asigna en el momento y vuelve a abrir la ventana, ya con los campos de km y combustible de ese auto.
  $('#modal-body [name=assign_plate]')?.addEventListener('change', (e) =>
    run(async () => {
      if (!e.target.value) return;
      const done = await POST(`/reservations/${r.id}/assign`, { vehicle_id: Number(e.target.value) });
      toast(`Placa ${done.vehicle_plate} asignada`);
      await auxTrip({ ...r, vehicle_id: done.vehicle_id, vehicle_plate: done.vehicle_plate });
    }),
  );
  $('#aux-send-photos')?.addEventListener('click', () => {
    const tab = window.open('', '_blank'); // se abre antes de pedir el link: después del pedido el navegador la bloquea
    run(async () => {
      const s = await POST(`/reservations/${r.id}/photos-link`);
      const url = waText(r, `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L('Fotos del auto', 'Car photos')}${r.vehicle_plate ? ` ${r.vehicle_plate}` : ''}: ${clientLink('fotos', s.photos_token)}`);
      if (tab) tab.location = url;
      else location.href = url;
    });
  });
  $$('#modal-body [data-thumb]').forEach((el) =>
    fileUrl(Number(el.dataset.thumb))
      .then((u) => {
        if (el.tagName === 'IMG') el.src = u;
        el.closest('a').href = u;
      })
      .catch(() => {}),
  );
}

/** Hoy del auxiliar: qué autos salen y vuelven, y los vencimientos. */
function auxPanel(view, d, day) {
  const today = d.now.slice(0, 10);
  day = day || today;
  const when = day === today ? 'hoy' : `el ${fmtD(day)}`;
  const none = day === today ? 'Hoy' : 'Ese día';
  const out = [...d.late_pickups, ...d.pickups_today];
  const back = [...d.overdue, ...d.returns_today];
  const trips = [...out, ...back];
  const row = (r, isOut) => `<div class="dayrow"><span class="plate">${esc(r.vehicle_plate || '—')}</span>
      <div class="who"><b>${esc(r.customer_name)}</b><small>${esc([r.vehicle_brand, r.vehicle_model].filter(Boolean).join(' ') || r.category_name)} · ${esc((isOut ? r.pickup_branch_name : r.return_branch_name) || '')}</small></div>
      <div class="when"><b>${fmtDT(isOut ? r.pickup_at : r.return_at).slice(11)}</b><small>${dayName(isOut ? r.pickup_at : r.return_at)}</small></div>
      <button class="btn small" type="button" data-trip="${r.id}">Fotos y km</button></div>`;
  const list = (title, rows, isOut, empty) =>
    `<div class="card"><h2>${title}${rows.length ? ` <span class="count">${rows.length}</span>` : ''}</h2>${rows.length ? `<div class="daylist">${rows.map((r) => row(r, isOut)).join('')}</div>` : `<p class="muted">${empty}</p>`}</div>`;
  const docs = d.alerts.documents;
  // Pedidos que entraron y nadie confirmó todavía (por ejemplo, de noche): para escribirle al cliente a la mañana.
  const fresh = d.pending || [];
  view.innerHTML = `
    <div class="page-head"><h1>Hoy</h1>${searchOn() ? `<label>Día <input type="date" id="aux-day" value="${day}"/></label>` : ''}</div>
    ${
      fresh.length
        ? `<div class="card"><h2>Reservas nuevas para contactar <span class="count">${fresh.length}</span></h2><div class="daylist">${fresh
            .map(
              (r) => `<div class="dayrow"><span class="plate">${esc(r.vehicle_plate || '—')}</span>
      <div class="who"><b>${esc(r.customer_name)}</b><small>${esc(r.category_name)} · ${esc(r.pickup_branch_name || '')}</small></div>
      <div class="when"><b>${fmtDT(r.pickup_at).slice(11)}</b><small>${dayName(r.pickup_at)}</small></div>
      ${waLink(r) || '<small class="muted">Sin teléfono</small>'}</div>`,
            )
            .join('')}</div></div>`
        : ''
    }
    ${list(`Salen ${when}`, out, true, `${none} no sale ningún auto.`)}
    ${list(`Vuelven ${when}`, back, false, `${none} no vuelve ningún auto.`)}
    <div class="card"><h2>Vencimientos de los próximos 30 días${docs.length ? ` <span class="count">${docs.length}</span>` : ''}</h2>
      ${docs.length ? `<div class="daylist">${docs.map(dueRow).join('')}</div>` : '<p class="muted">Ningún seguro, inspección, cédula ni service por vencer.</p>'}
    </div>`;
  $$('[data-trip]', view).forEach((b) => b.addEventListener('click', () => run(() => auxTrip(trips.find((r) => r.id === Number(b.dataset.trip))))));
  $('#aux-day', view)?.addEventListener('change', (e) =>
    run(async () => {
      const v = e.target.value || today;
      auxPanel(view, await GET(`/dashboard?date=${v}${branchQS('&')}`), v);
    }),
  );
}

/** Autos del auxiliar: dónde está cada uno, su km y combustible y sus vencimientos. Puede moverlos de sucursal. */
async function auxFleet(view) {
  const rows = await GET(`/vehicles${branchQS()}`);
  const branches = fleetBranchOptions();
  view.innerHTML = `
    <div class="page-head"><h1>Autos</h1></div>
    ${searchOn() ? '<div class="fleet-bar"><input id="aux-fleet-q" type="search" placeholder="Buscar por placa, marca o modelo" aria-label="Buscar auto"/></div>' : ''}
    <div class="table-wrap"><table><thead><tr><th>Placa</th><th>Auto</th><th>Estado</th><th>Sucursal</th><th>Km</th><th>Combustible</th><th>Vencimientos</th><th></th></tr></thead><tbody>
    ${rows
      .map(
        (v) => `<tr data-id="${v.id}" data-find="${esc([v.plate, v.brand, v.model].filter(Boolean).join(' ').toLowerCase())}"><td class="nowrap"><span class="plate">${esc(v.plate)}</span></td><td>${esc([v.brand, v.model].filter(Boolean).join(' '))}</td><td>${badge(v.status)}</td>
          <td>${
            v.status === 'alquilado' || branches.length < 2
              ? esc(v.branch_name || '—')
              : `<select data-move style="min-width:150px" aria-label="Sucursal de ${esc(v.plate)}">${v.branch_id ? '' : '<option value=""></option>'}${branches.map(([id, name]) => `<option value="${id}"${id === v.branch_id ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>`
          }</td>
          <td class="right">${num(v.km || 0)}</td><td>${fuel(v.fuel) || '—'}</td>
          <td><div class="dayrow docs" style="grid-template-columns:repeat(${dueList(v).length},minmax(84px,1fr));padding:0;border:0">${dueDocs(v)}</div></td>
          <td class="nowrap"><button class="btn small" type="button" data-reading>Km y combustible</button>${proOn() ? ` <button class="btn small" type="button" data-shop>${inShop(v) ? 'Sacar del taller' : 'Mandar al taller'}</button>` : ''}</td></tr>`,
      )
      .join('')}</tbody></table></div>`;
  const of = (el) => rows.find((v) => v.id === Number(el.closest('tr').dataset.id));
  $('#aux-fleet-q', view)?.addEventListener('input', (e) => {
    const t = e.target.value.trim().toLowerCase();
    $$('tbody tr', view).forEach((tr) => (tr.style.display = !t || tr.dataset.find.includes(t) ? '' : 'none'));
  });
  $$('[data-move]', view).forEach((sel) =>
    sel.addEventListener('change', async () => {
      // Funciones en prueba: se confirma antes de mover, por si fue un toque sin querer.
      if (settingOn('move_confirm') ? !(await confirmMove(of(sel), sel.value)) : proOn() && !(await confirmModal({ title: `Mover ${of(sel).plate}`, text: `El auto pasa a ${sel.selectedOptions[0].text}.`, ok: 'Mover' }))) return route();
      await run(() => PUT(`/vehicles/${of(sel).id}`, { branch_id: Number(sel.value) }), 'Auto movido de sucursal');
      route();
    }),
  );
  // Funciones en prueba: el auxiliar manda un auto al taller (con el motivo) y lo saca cuando vuelve.
  $$('[data-shop]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const v = of(b);
      const today = localISO(new Date()).slice(0, 10); // el día de acá, no el de UTC: de noche caía en mañana
      if (!inShop(v)) {
        return openModal(
          `Mandar al taller · ${v.plate}`,
          formHtml(
            [
              { name: 'kind', label: 'Qué se le hace', type: 'select', required: true, options: MAINT_KINDS },
              { name: 'description', label: 'Justificación (por qué va al taller)', type: 'textarea', full: true, rows: 2, required: true },
            ],
            { kind: 'service' },
            'Mandar al taller',
          ) + (v.status === 'alquilado' ? SHOP_RENTED : '<p class="muted">Mientras esté en el taller no se puede reservar ni entregar.</p>'),
          async (d) => {
            await POST('/maintenance', { ...d, vehicle_id: v.id, start_date: today, km: v.km, status: 'abierto' });
            toast(`${v.plate} quedó en el taller`);
            route();
          },
        );
      }
      const open = (await GET(`/maintenance?q=${encodeURIComponent(v.plate)}`)).filter((m) => m.vehicle_id === v.id && m.status === 'abierto');
      if (!open.length) return toast('Este auto se puso en taller a mano: lo saca un administrador desde Autos', true);
      if (!(await confirmModal({ title: `Sacar del taller · ${v.plate}`, text: v.status === 'alquilado' ? 'El auto vuelve con su chofer y el alquiler se cobra de nuevo.' : 'El auto vuelve a Disponible.', ok: 'Sacar del taller' }))) return;
      await run(async () => {
        for (const m of open) await PUT(`/maintenance/${m.id}`, { status: 'cerrado', end_date: today });
      }, `${v.plate} volvió a la flota`);
      route();
    }),
  );
  $$('[data-reading]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const v = of(b);
      openModal(`Km y combustible · ${v.plate}`, formHtml(auxReadingFields(v), v), async (d) => {
        await auxSaveReading(v, d);
        toast('Guardado');
        route();
      });
    }),
  );
}

/* ============================================================
   Reservas: listado
   ============================================================ */
// Filtros por estado, en el orden en que avanza una reserva. "" = activas (lo que hay que atender).
const RES_FILTERS = [
  ['', 'Activas'],
  ['pendiente', 'Para confirmar'],
  ['confirmada', 'Confirmadas'],
  ['en_curso', 'En la calle'],
  ['finalizada', 'Terminadas'],
  ['cancelada,no_show', 'Canceladas y no show'],
  ['all', 'Todas'],
];
// Terminadas de choferes: con deuda o pagadas. 'al_dia' = cubre con días que todavía no se sumaron: ni debe ni está pagado.
const DEBT_FILTERS = [['', 'Todas'], ['deben', 'Deben'], ['pagadas', 'Pagadas']];
const debtOf = (r) => (r.due_today > 0.005 ? 'deben' : r.pending > 0.005 ? 'al_dia' : 'pagadas');
const DEBT_CELL = {
  deben: (r) => `<b class="error">${money(r.due_today)}</b>`,
  pagadas: () => '<span class="badge b-disponible">Pagada</span>',
  al_dia: () => '<span class="muted">Al día</span>',
};
on(/^\/reservas$/, async (view) => {
  view.innerHTML = `
    <div class="page-head"><h1>Reservas</h1>${excelButton()}</div>
    <form class="toolbar" id="res-filter">
      <label>Buscar<input name="q" placeholder="Código, cliente, documento, placa…"/></label>
      <input type="hidden" name="status" value=""/>
      <button class="btn">Buscar</button>
      <div class="chips status-chips" role="group" aria-label="Estado">${RES_FILTERS.map(([v, l], i) => `<button type="button" class="chip${i ? '' : ' on'}" data-st="${v}" aria-pressed="${!i}">${l}</button>`).join('')}</div>
      <details class="more-opts filters"><summary>Más filtros</summary><div class="toolbar">
      <label>Origen<select name="source"><option value="">Todos</option><option value="manual">Mostrador</option><option value="cotizador">Cotizador</option><option value="web">Por internet</option><option value="importado">Importadas</option></select></label>
      <label>Desde<input type="date" name="from"/></label>
      <label>Hasta<input type="date" name="to"/></label>
      </div></details>
    </form>
    <div class="toolbar hidden" id="res-debts">
      <div class="chips" role="group" aria-label="Pago">${DEBT_FILTERS.map(([v, l]) => `<button type="button" class="chip" data-debt="${v}">${l} <span class="chip-n"></span></button>`).join('')}</div>
      <button class="btn" type="button" id="debts-pdf">PDF de deudas</button>
    </div>
    <div class="table-wrap" id="res-table"></div>`;
  let rows = [];
  let debt = '';
  const query = () => {
    const f = formData($('#res-filter'));
    const qs = new URLSearchParams();
    if (f.q) qs.set('q', f.q);
    if (!f.status) qs.set('status', 'pendiente,confirmada,en_curso');
    else if (f.status !== 'all') qs.set('status', f.status);
    if (f.source) qs.set('source', f.source);
    if (f.from) qs.set('from', f.from);
    if (f.to) qs.set('to', f.to);
    if (state.branch) qs.set('branch', state.branch);
    return qs;
  };
  const load = async () => {
    const debts = choferesMode() && $('#res-filter [name=status]').value === 'finalizada';
    rows = await GET(`/reservations?${query()}${debts ? '&limit=2000' : ''}`); // con todas: el PDF no puede dejar deudas viejas afuera
    $('#res-debts').classList.toggle('hidden', !debts);
    draw(debts);
  };
  const draw = (debts) => {
    const list = debts ? rows.filter((r) => !debt || debtOf(r) === debt) : rows;
    $$('[data-debt]', view).forEach((b) => {
      b.classList.toggle('on', b.dataset.debt === debt);
      b.setAttribute('aria-pressed', String(b.dataset.debt === debt));
      $('.chip-n', b).textContent = rows.filter((r) => !b.dataset.debt || debtOf(r) === b.dataset.debt).length;
    });
    $('#debts-pdf').disabled = !rows.some((r) => debtOf(r) === 'deben');
    $('#res-table').innerHTML = list.length
      ? `<table><thead><tr><th>Código</th><th>Cliente</th>${debts ? '<th class="right">Debe</th>' : ''}<th>Retiro</th><th>Devolución</th><th>Cat.</th><th>Vehículo</th><th>Estado</th><th class="right">Total</th></tr></thead><tbody>
        ${list
          .map(
            (r) => `<tr class="click" data-href="#/reservas/${r.id}">
              <td class="nowrap"><b>${esc(r.code)}</b>${sourceBadge(r.source)}</td>
              <td>${esc(r.customer_name)}</td>${debts ? `<td class="right nowrap">${DEBT_CELL[debtOf(r)](r)}</td>` : ''}
              <td class="nowrap">${fmtDT(r.pickup_at)}<br><small class="muted">${esc(r.pickup_branch_name || '')}</small></td>
              <td class="nowrap">${fmtDT(r.return_at)}<br><small class="muted">${esc(r.return_branch_name || '')}</small></td>
              <td>${esc(r.category_code)}</td>
              <td>${r.vehicle_plate ? esc(r.vehicle_plate) : '<span class="muted">—</span>'}</td>
              <td>${badge(r.status)}</td>
              <td class="right nowrap">${money(r.total)}</td></tr>`,
          )
          .join('')}</tbody></table>`
      : '<div class="card muted">No hay reservas con esos filtros.</div>';
  };
  $$('[data-debt]', view).forEach((b) =>
    b.addEventListener('click', () => {
      debt = b.dataset.debt;
      draw(true);
    }),
  );
  $('#debts-pdf').addEventListener('click', () => {
    if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
    const { doc, filename } = buildDebtsPdf(rows.filter((r) => debtOf(r) === 'deben'));
    doc.save(filename);
  });
  $('[data-excel]', view)?.addEventListener('click', async () => {
    const rows = await run(() => GET(`/reservations?${query()}&limit=2000`));
    if (rows.length === 2000) toast('Son muchas: se bajaron las 2000 más nuevas. Filtrá por fechas para las demás.', true);
    downloadList(
      'reservas-y-contratos',
      ['Reserva', 'Contrato', 'Cliente', 'Teléfono', 'Retiro', 'Lugar de retiro', 'Devolución', 'Lugar de devolución', 'Días', 'Categoría', 'Placa', 'Estado', 'Total de la reserva'],
      rows.map((r) => [r.code, r.contract_number, r.customer_name, plainPhone(r.customer_phone), fmtDT(r.pickup_at), r.pickup_branch_name, fmtDT(r.return_at), r.return_branch_name, r.days, r.category_name, r.vehicle_plate, STATUS_LABEL[r.status] || r.status, r.total]),
    );
  });
  $('#res-filter').addEventListener('submit', (e) => {
    e.preventDefault();
    run(load);
  });
  // Un toque en una pastilla filtra al instante.
  $$('[data-st]', view).forEach((b) =>
    b.addEventListener('click', () => {
      $$('[data-st]', view).forEach((x) => {
        x.classList.toggle('on', x === b);
        x.setAttribute('aria-pressed', String(x === b));
      });
      $('#res-filter [name=status]').value = b.dataset.st;
      run(load);
    }),
  );
  await load();
}, 'reservas');

/* ============================================================
   Alquileres activos: los autos que están en la calle
   ============================================================ */
/** Baja una planilla del servidor (?format=csv). Con coma decimal en la compu, Excel separa por punto y coma. */
async function downloadCsv(path, filename) {
  const sep = (1.1).toLocaleString().includes(',') ? ';' : ',';
  const res = await fetch(`/api${path}${path.includes('?') ? '&' : '?'}format=csv&sep=${encodeURIComponent(sep)}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('No se pudo armar la planilla');
  downloadBlob(await res.blob(), filename);
}
/** Baja a Excel lo que está en la lista (ajuste excel_lists). Los números van con la coma o el punto de la compu. */
function downloadList(name, headers, rows, when = ymd(new Date())) {
  const comma = (1.1).toLocaleString().includes(',');
  const cell = (v) => {
    let s = v === null || v === undefined ? '' : typeof v === 'number' && comma ? String(v).replace('.', ',') : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`; // un texto que empieza como fórmula no se ejecuta en Excel
    return /["\r\n,;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = [headers, ...rows].map((r) => r.map(cell).join(comma ? ';' : ',')).join('\r\n');
  downloadBlob(new Blob(['\ufeff', text, '\r\n'], { type: 'text/csv;charset=utf-8' }), `${name}-${when}.csv`);
}
const plainPhone = (p) => String(p || '').replace(/^\+/, ''); // sin el + adelante: Excel lo toma como una cuenta
const excelButton = () => (settingOn('excel_lists') ? '<button class="btn" type="button" data-excel>Descargar Excel</button>' : '');

on(/^\/alquileres$/, async (view) => {
  const rows = await GET(`/rentals/active${branchQS()}`);
  const branch = state.branch && state.branches.find((b) => String(b.id) === String(state.branch));
  view.innerHTML = `
    <div class="page-head"><h1>Alquileres activos</h1><button class="btn" id="act-csv"${rows.length ? '' : ' disabled'}>Exportar a Excel</button></div>
    <p class="muted">${plural(rows.length, 'auto en la calle', 'autos en la calle')} · ${branch ? esc(branch.name) : 'todas las sucursales'}</p>
    ${
      rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>Referencia</th><th>Placa</th><th>Cliente</th><th>Salida</th><th>Hora</th><th>Devolución prevista</th></tr></thead><tbody>
        ${rows
          .map(
            (r) => `<tr class="click" data-href="#/reservas/${r.id}">
              <td class="nowrap"><b>${esc(r.code)}</b></td><td class="nowrap">${esc(r.plate || '—')}</td><td>${esc(r.customer_name)}</td>
              <td class="nowrap">${fmtD(r.out_at)}</td><td>${esc(String(r.out_at).slice(11, 16))}</td>
              <td class="nowrap">${fmtDT(r.return_at)}<br><small class="muted">${esc(r.return_branch_name || '')}</small></td></tr>`,
          )
          .join('')}</tbody></table></div>`
        : '<div class="card muted">No hay autos alquilados en este momento.</div>'
    }`;
  $('#act-csv').addEventListener('click', () => run(() => downloadCsv(`/rentals/active${branchQS()}`, `alquileres-activos-${ymd(new Date())}.csv`)));
}, 'reservas');

/* ============================================================
   Caja: lo que entró y salió en el día (o entre dos fechas), por sucursal y por cuenta
   ============================================================ */
/** PDF del cierre de caja (A4): una fila por movimiento y los totales por forma de pago. Con `account`, los movimientos de esa sola cuenta. */
function buildCashPdf(c, branchName, account = '') {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const M = 15;
  const oneDay = c.date === c.to;
  const day = oneDay ? fmtD(c.date) : `${fmtD(c.date)} - ${fmtD(c.to)}`;
  // Con el ajuste public_branding, el logo va arriba a la izquierda, en lugar del nombre.
  const logo = String(state.settings.public_branding) === '1' && /^data:image\/(png|jpeg)/.test(state.settings.company_logo || '') ? state.settings.company_logo : null;
  if (logo) {
    const p = doc.getImageProperties(logo);
    const lh = Math.min(16, (p.height / p.width) * 45);
    doc.addImage(logo, p.fileType, M, 9, (p.width / p.height) * lh, lh);
  } else doc.setFont('helvetica', 'bold').setFontSize(16).text(state.settings.company_name || '', M, 20);
  doc.setFont('helvetica', 'bold').setFontSize(12).text(oneDay && !account ? 'CAJA DIARIA' : 'MOVIMIENTOS DE CAJA', 210 - M, 19, { align: 'right' });
  doc.setFont('helvetica', 'normal').setFontSize(10).text(`${day} · ${branchName}`, 210 - M, 25, { align: 'right' });
  if (account) doc.text(account, 210 - M, 30, { align: 'right' });
  const styles = { fontSize: 9, cellPadding: 1.5, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] };
  const headStyles = { fillColor: [31, 41, 55], textColor: 255 };
  table({
    theme: 'grid',
    startY: account ? 36 : 32,
    margin: { left: M, right: M },
    styles,
    headStyles,
    columnStyles: { 5: { halign: 'right' } },
    head: [[oneDay ? 'Hora' : 'Fecha', 'Referencia', 'Cliente', 'Movimiento', 'Forma de pago', 'Monto']],
    body: c.rows.length
      ? c.rows.map((p) => [oneDay ? p.at.slice(11, 16) : `${fmtD(p.at)} ${p.at.slice(11, 16)}`, [p.code, p.reference].filter(Boolean).join(' · '), p.customer_name, PAYMENT_KINDS[p.kind] || p.kind, p.method, money(p.amount)])
      : [[{ content: 'Sin movimientos', colSpan: 6 }]],
  });
  table({
    theme: 'grid',
    startY: doc.lastAutoTable.finalY + 6,
    pageBreak: 'avoid', // los totales, juntos en una misma hoja
    margin: { left: 210 - M - 80, right: M },
    styles,
    headStyles,
    columnStyles: { 1: { halign: 'right' } },
    head: [['Totales', '']],
    body: [...c.by_method.map((m) => [m.method, money(m.amount)]), [{ content: oneDay ? 'Total del día' : 'Total', styles: { fontStyle: 'bold' } }, { content: money(c.total), styles: { fontStyle: 'bold' } }]],
  });
  doc.setFontSize(8).setTextColor(120).text(`Emitido el ${new Date().toLocaleString(locale())} por ${state.user.name}.`, M, 290);
  const name = ['caja', c.date, oneDay ? '' : `a-${c.to}`, account.replace(/[^\p{L}\d]+/gu, '-')].filter(Boolean).join('-');
  return { doc, filename: `${name}.pdf` };
}
/** PDF de las reservas terminadas que deben (César, 02/01): número, apellido y nombre, e importe. Por nombre, así las de un mismo chofer quedan juntas. */
function buildDebtsPdf(rows) {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const M = 15;
  const bold = (content) => ({ content, styles: { fontStyle: 'bold', fillColor: [230, 235, 240] } });
  const list = [...rows].sort((a, b) => a.customer_name.localeCompare(b.customer_name) || a.id - b.id);
  doc.setFont('helvetica', 'bold').setFontSize(15).text('RESERVAS TERMINADAS CON DEUDA', M, 18);
  doc.setFont('helvetica', 'normal').setFontSize(10).text(`${state.settings.company_name || ''} · ${fmtD(ymd(new Date()))}`, M, 25);
  table({
    theme: 'grid',
    startY: 31,
    margin: { left: M, right: M },
    styles: { fontSize: 10, cellPadding: 1.8, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] },
    headStyles: { fillColor: [31, 41, 55], textColor: 255 },
    columnStyles: { 0: { cellWidth: 38 }, 2: { halign: 'right', cellWidth: 42 } },
    head: [['Reserva', 'Apellido y nombre', 'Importe']],
    body: [...list.map((r) => [r.code, r.customer_name, money(r.due_today)]), ['', bold('TOTAL'), bold(money(list.reduce((a, r) => a + r.due_today, 0)))]],
  });
  return { doc, filename: `deudas-${ymd(new Date())}.pdf` };
}
/**
 * Resumen para el chofer (A4), con el formato que pidió César (24/12): alquileres y cargos, menos pagos y descuentos, y el saldo.
 * `d` es lo mismo que ve en su link de pagos; el saldo es su "debe hasta hoy" (sin las jornadas que todavía no se sumaron).
 */
function buildStatementPdf(r, d) {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const M = 15;
  const bold = (content) => ({ content, styles: { fontStyle: 'bold', fillColor: [230, 235, 240] } });
  const dm = (x) => fmtD(x).slice(0, 5);
  const sum = (list) => Math.round(list.reduce((a, x) => a + x.amount, 0) * 100) / 100;
  const base = {
    theme: 'grid',
    margin: { left: M, right: M },
    styles: { fontSize: 9, cellPadding: 1.5, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] },
    headStyles: { fillColor: [31, 41, 55], textColor: 255 },
    columnStyles: { 0: { cellWidth: 32 }, 2: { halign: 'right', cellWidth: 40 } },
  };
  const title = (text) => {
    const y = doc.lastAutoTable ? doc.lastAutoTable.finalY + 9 : 40;
    doc.setFont('helvetica', 'bold').setFontSize(11).text(text, M, y);
    return y + 3;
  };
  const shift = r.shift ? `turno ${SHIFT_TITLE[r.shift][0].toLowerCase()}` : '';
  const due = (r.periods.length ? r.periods : r.cover_days || []).filter((p) => d.due_periods.includes(p.n));
  const owed = [
    ...due.map((p) => ({ at: p.start_at, when: `${dm(p.start_at)} al ${dm(p.end_at)}`, what: p.amount > 0 ? [r.periods.length ? 'Alquiler' : 'Cubre', shift].filter(Boolean).join(' ') : 'Día libre', amount: p.amount })),
    // Las garantías no son parte del alquiler, y los descuentos van con los pagos.
    ...r.charges.filter((c) => c.kind !== 'descuento' && c.kind !== 'cubre').map((c) => ({ at: c.date || '', when: c.date ? dm(c.date) : '', what: `${c.description || 'Cargo'}${c.km ? ` (${num(c.km)} km)` : ''}`, amount: c.amount })),
    ...(r.late_fee && r.late_fee.total ? [{ at: '9', when: dm(ymd(new Date())), what: 'Recargo por atraso', amount: r.late_fee.total }] : []),
  ];
  const paid = [
    ...r.payments.filter((p) => p.kind === 'pago' || p.kind === 'devolucion').map((p) => ({ at: stampLocal(p.created_at), what: `${PAYMENT_KINDS[p.kind]} · ${p.method}`, amount: p.kind === 'pago' ? p.amount : -p.amount })),
    ...r.charges.filter((c) => c.kind === 'descuento' || c.kind === 'cubre').map((c) => ({ at: c.date, what: `${c.kind === 'cubre' ? 'Cubre' : 'Descuento'} · ${c.description}`, amount: -c.amount })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  const charges = sum(owed);
  const credits = sum(paid);
  const balance = Math.round((charges - credits) * 100) / 100;

  doc.setFont('helvetica', 'bold').setFontSize(15).text('RESUMEN DE ALQUILER Y PAGOS', 105, 18, { align: 'center' });
  const nameW = doc.setFontSize(11).getTextWidth(state.settings.company_name || '');
  doc.text(state.settings.company_name || '', M, 26);
  doc.setFont('helvetica', 'normal').text(['', r.customer_name, r.vehicle_plate && `Dominio ${r.vehicle_plate}`, r.code].filter((x) => x !== null && x !== undefined && x !== false).join(' · '), M + nameW, 26);
  doc.setFontSize(9).text([`Fecha: ${fmtD(ymd(new Date()))}`, r.shift && `Turno ${SHIFT_TITLE[r.shift][0].toLowerCase()}`, due.length && `Período: ${fmtD(due[0].start_at)} al ${fmtD(due[due.length - 1].end_at)}`].filter(Boolean).join(' · '), M, 32);

  table({
    ...base,
    startY: title('1. Detalle de alquileres y cargos'),
    head: [['Fecha / período', 'Detalle', 'Importe']],
    body: [...owed.map((x) => [x.when, x.what, money(x.amount)]), ['', bold('TOTAL ALQUILERES Y CARGOS'), bold(money(charges))]],
  });
  table({
    ...base,
    startY: title('2. Pagos y descuentos registrados'),
    head: [['Fecha', 'Concepto', 'Importe']],
    body: paid.length ? [...paid.map((p) => [dm(p.at), p.what, money(p.amount)]), ['', bold('TOTAL PAGOS Y DESCUENTOS'), bold(money(credits))]] : [[{ content: 'Todavía no hay pagos registrados', colSpan: 3 }]],
  });
  table({
    ...base,
    startY: title('3. Saldo final'),
    pageBreak: 'avoid', // el saldo, entero en una misma hoja
    columnStyles: { 1: { halign: 'right', cellWidth: 40 } },
    head: [['Concepto', 'Importe']],
    body: [
      ['Total alquileres y cargos', money(charges)],
      ['Menos pagos y descuentos registrados', money(credits)],
      [bold(balance < -0.005 ? 'SALDO A FAVOR' : 'SALDO PENDIENTE'), bold(money(Math.abs(balance)))],
      ...d.plans.map((p) => [`Plan de pagos (${p.description}): van ${p.charged} de ${p.installments} cuotas`, `${money(p.each)} por día`]),
    ],
  });
  return { doc, filename: `resumen-${r.code}-${ymd(new Date())}.pdf` };
}
/** Cuentas por cobrar (ajuste receivables): contratos con el auto devuelto y saldo sin cobrar. El pago parcial se carga en la reserva. */
function buildReceivablesPdf(f, branchName) {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const M = 15;
  const opts = localizeTable({
    theme: 'grid',
    startY: 32,
    margin: { left: M, right: M },
    styles: { fontSize: 9, cellPadding: 1.5, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] },
    headStyles: { fillColor: [31, 41, 55], textColor: 255 },
    columnStyles: { 5: { halign: 'right' }, 6: { halign: 'right' }, 7: { halign: 'right' } },
    head: [['Devolución', 'Contrato', 'Cliente', 'Teléfono', 'Auto', 'Total', 'Cobrado', 'Saldo']],
    body: [
      ...f.rows.map((x) => [fmtD(x.in_at), x.number, x.customer_name, x.customer_phone || '', x.plate || '', money(x.total), money(x.paid), money(x.pending)]),
      [{ content: 'Total adeudado', colSpan: 7, styles: { fontStyle: 'bold', halign: 'right' } }, { content: money(f.pending), styles: { fontStyle: 'bold' } }],
    ],
  });
  doc.setFont('helvetica', 'bold').setFontSize(16).text(state.settings.company_name || '', M, 20);
  doc.setFontSize(12).text('CUENTAS POR COBRAR', 210 - M, 19, { align: 'right' });
  doc.setFont('helvetica', 'normal').setFontSize(10).text(`${fmtD(ymd(new Date()))} · ${branchName}`, 210 - M, 25, { align: 'right' });
  if (typeof window.autoTable === 'function') window.autoTable(doc, opts);
  else doc.autoTable(opts);
  return { doc, filename: `cuentas-por-cobrar-${ymd(new Date())}.pdf` };
}
on(/^\/cobrar$/, async (view) => {
  const f = await GET(`/receivables${branchQS()}`);
  const branch = state.branch && state.branches.find((b) => String(b.id) === String(state.branch));
  const off = f.rows.length ? '' : ' disabled';
  view.innerHTML = `
    <div class="page-head"><h1>Cuentas por cobrar</h1><div class="actions"><button class="btn" id="rec-csv"${off}>Exportar a Excel</button><button class="btn" id="rec-pdf"${off}>PDF</button></div></div>
    <div class="chips"><span class="chip">Contratos con saldo: <b>${f.rows.length}</b></span><span class="chip on">Total adeudado: <b>${money(f.pending)}</b></span><span class="chip">${branch ? esc(branch.name) : 'Todas las sucursales'}</span></div>
    ${
      f.rows.length
        ? `<div class="table-wrap"><table><thead><tr><th>Devolución</th><th>Contrato</th><th>Cliente</th><th>Auto</th><th>Estado</th><th class="right">Total</th><th class="right">Cobrado</th><th class="right">Saldo</th></tr></thead><tbody>
        ${f.rows
          .map(
            (x) => `<tr class="click" data-href="#/reservas/${x.id}">
              <td class="nowrap">${fmtDT(x.in_at)}</td><td class="nowrap"><b>${esc(x.number)}</b><br><small class="muted">${esc(x.code)}</small></td>
              <td>${esc(x.customer_name)}<br><small class="muted nowrap">${esc(x.customer_phone || '')}</small></td><td><span class="plate">${esc(x.plate || '—')}</span></td>
              <td>${x.closed_at ? '<span class="badge b-confirmada">Cerrado</span>' : '<span class="badge b-pendiente">Pendiente de cierre</span>'}</td>
              <td class="right nowrap">${money(x.total)}</td><td class="right nowrap">${money(x.paid)}</td><td class="right nowrap"><b class="error">${money(x.pending)}</b></td></tr>`,
          )
          .join('')}</tbody></table></div>`
        : '<div class="card muted">No hay contratos con saldo sin cobrar.</div>'
    }
    <p class="muted">Para cargar un pago, aunque sea una parte, tocá el renglón: se abre la reserva y se cobra ahí. Cuando el saldo llega a cero, el contrato sale de esta lista.</p>`;
  $('#rec-csv').addEventListener('click', () => run(() => downloadCsv(`/receivables${branchQS()}`, `cuentas-por-cobrar-${ymd(new Date())}.csv`)));
  $('#rec-pdf').addEventListener('click', () => {
    if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
    const { doc, filename } = buildReceivablesPdf(f, branch ? branch.name : 'Todas las sucursales');
    downloadBlob(doc.output('blob'), filename);
  });
}, 'reservas');

/** Facturas del mes (ajuste invoice_naming): un renglón por contrato con el auto devuelto ese mes. */
on(/^\/facturas$/, async (view) => {
  let month = ymd(new Date()).slice(0, 7);
  // Ajuste invoice_filters: ver sólo las cerradas o las pendientes, y ordenar por fecha o por número de factura.
  let only = '';
  let sort = 'fecha';
  const load = async () => {
    const f = await GET(`/closed-contracts?month=${month}${branchQS('&')}`);
    if (settingOn('invoice_filters')) {
      const sum = (k) => Math.round(f.rows.reduce((a, x) => a + x[k], 0) * 100) / 100;
      f.rows = f.rows.filter((x) => !only || (only === 'cerrada') === Boolean(x.closed_at));
      if (sort === 'numero') f.rows.sort((a, b) => String(a.number).localeCompare(String(b.number), undefined, { numeric: true }));
      Object.assign(f, { total: sum('total'), paid: sum('paid'), pending: sum('pending') });
    }
    const opts = (list, cur) => list.map(([v, t]) => `<option value="${v}"${v === cur ? ' selected' : ''}>${t}</option>`).join('');
    view.innerHTML = `
      <div class="page-head"><h1>Facturas del mes</h1>${f.rows.length ? excelButton() : ''}</div>
      <div class="toolbar"><label>Mes<input type="month" id="inv-month" value="${month}" max="${ymd(new Date()).slice(0, 7)}"/></label>${
        settingOn('invoice_filters')
          ? `<label>Estado<select id="inv-only">${opts([['', 'Todas'], ['cerrada', 'Cerradas'], ['pendiente', 'Pendientes de cierre']], only)}</select></label>
             <label>Ordenar por<select id="inv-sort">${opts([['fecha', 'Fecha de devolución'], ['numero', 'Número de factura']], sort)}</select></label>`
          : ''
      }</div>
      <div class="chips"><span class="chip">Facturas: <b>${f.rows.length}</b></span><span class="chip on">Total: <b>${money(f.total)}</b></span><span class="chip">Cobrado: <b>${money(f.paid)}</b></span><span class="chip">Saldo: <b>${money(f.pending)}</b></span></div>
      ${
        f.rows.length
          ? `<div class="table-wrap"><table><thead><tr><th>Devolución</th><th>Factura</th><th>Cliente</th><th>Auto</th><th>Estado</th><th class="right">Total</th><th class="right">Cobrado</th><th class="right">Saldo</th></tr></thead><tbody>
          ${f.rows
            .map(
              (x) => `<tr class="click" data-href="#/reservas/${x.id}">
                <td class="nowrap">${fmtDT(x.in_at)}</td><td class="nowrap"><b>${esc(x.number)}</b><br><small class="muted">${esc(x.code)}</small></td>
                <td>${esc(x.customer_name)}</td><td><span class="plate">${esc(x.plate || '—')}</span></td>
                <td>${x.closed_at ? '<span class="badge b-confirmada">Cerrada</span>' : '<span class="badge b-pendiente">Pendiente de cierre</span>'}</td>
                <td class="right nowrap">${money(x.total)}</td><td class="right nowrap">${money(x.paid)}</td><td class="right nowrap">${x.pending > 0.005 ? `<b class="error">${money(x.pending)}</b>` : money(x.pending)}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
          : `<div class="card muted">${only ? 'No hay facturas en ese estado en el mes.' : 'No hay autos devueltos en ese mes.'}</div>`
      }
      <p class="muted">Entra cada contrato en el mes en que se devolvió el auto. El total incluye los cargos de la devolución y los cargos sueltos.</p>`;
    $('[data-excel]', view)?.addEventListener('click', () =>
      downloadList(
        'facturas',
        ['Devolución', 'Factura', 'Reserva', 'Cliente', 'Placa', 'Estado', 'Total', 'Cobrado', 'Saldo'],
        f.rows.map((x) => [fmtDT(x.in_at), x.number, x.code, x.customer_name, x.plate, x.closed_at ? 'Cerrada' : 'Pendiente de cierre', x.total, x.paid, x.pending]),
        month,
      ),
    );
    $('#inv-month').addEventListener('change', (e) => {
      month = e.target.value || month;
      run(load);
    });
    $('#inv-only')?.addEventListener('change', (e) => ((only = e.target.value), run(load)));
    $('#inv-sort')?.addEventListener('change', (e) => ((sort = e.target.value), run(load)));
  };
  await load();
}, 'reservas');

on(/^\/caja$/, async (view) => {
  let date = ymd(new Date());
  let to = date;
  let account = ''; // una sola forma de pago, para comparar con el resumen del banco
  let hFrom = ''; // cobros entre dos horas, por la hora en que se cargaron (pedido de Rental Driver, 28/12)
  let hTo = '';
  // "Hasta" no incluye ese minuto, así dos rangos seguidos no cuentan dos veces el mismo cobro; si es menor que "desde" cruza la medianoche (12:00 a 00:00, 19:00 a 07:00).
  const inHours = (h) => (hFrom && hTo && hTo <= hFrom ? h >= hFrom || h < hTo : (!hFrom || h >= hFrom) && (!hTo || h < hTo));
  const hours = () => (hFrom || hTo ? ` · de ${hFrom || '00:00'} a ${hTo || '00:00'}` : '');
  const branchName = () => (state.branches.find((b) => String(b.id) === String(state.branch)) || { name: 'Todas las sucursales' }).name;
  const load = async () => {
    const asked = date + to;
    const got = await GET(`/cash?date=${date}&to=${to}${branchQS('&')}`);
    if (asked !== date + to) return; // respuesta vieja: al tipear la fecha salen varios pedidos y uno lento pisaba el total con el de otro rango
    const turn = hFrom || hTo;
    const rows = turn ? got.rows.filter((p) => inHours(p.at.slice(11, 16))) : got.rows;
    const sums = {};
    for (const p of rows) sums[p.method] = Math.round(((sums[p.method] || 0) + p.amount) * 100) / 100;
    const all = turn ? { ...got, rows, by_method: Object.entries(sums).map(([method, amount]) => ({ method, amount })), total: Math.round(rows.reduce((a, p) => a + p.amount, 0) * 100) / 100 } : got;
    const accounts = all.by_method.map((m) => m.method);
    if (account && !accounts.includes(account)) accounts.push(account);
    const by_method = all.by_method.filter((m) => m.method === account);
    const cash = account ? { ...all, rows: all.rows.filter((p) => p.method === account), by_method, total: by_method.length ? by_method[0].amount : 0 } : all;
    const oneDay = date === to;
    const today = ymd(new Date());
    view.innerHTML = `
      <div class="page-head"><h1>Caja diaria</h1><button class="btn primary" id="cash-pdf">PDF para enviar</button></div>
      <div class="toolbar"><label>Desde<input type="date" id="cash-date" value="${date}" max="${today}"/></label><label>Hasta<input type="date" id="cash-to" value="${to}" max="${today}"/></label>
        <label>Cuenta<select id="cash-account"><option value="">Todas</option>${accounts.map((m) => `<option value="${esc(m)}"${m === account ? ' selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
        <label>Hora desde<input type="time" id="cash-hfrom" value="${hFrom}"/></label><label>Hora hasta<input type="time" id="cash-hto" value="${hTo}"/></label><span class="muted">${esc(branchName())}</span></div>
      <div class="chips">${cash.by_method.map((m) => `<span class="chip">${esc(m.method)}: <b>${money(m.amount)}</b></span>`).join('')}<span class="chip on">${oneDay ? 'Total del día' : 'Total'}: <b>${money(cash.total)}</b></span></div>
      ${
        cash.rows.length
          ? `<div class="table-wrap"><table><thead><tr><th>${oneDay ? 'Hora' : 'Fecha'}</th><th>Referencia</th><th>Cliente</th><th>Movimiento</th><th>Forma de pago</th><th class="right">Monto</th></tr></thead><tbody>
          ${cash.rows
            .map(
              (p) => `<tr class="click" data-href="#/reservas/${p.reservation_id}">
                <td>${oneDay ? '' : `${fmtD(p.at)} `}${esc(p.at.slice(11, 16))}</td><td class="nowrap"><b>${esc(p.code)}</b>${p.reference ? `<br><small class="muted">${esc(p.reference)}</small>` : ''}</td>
                <td>${esc(p.customer_name)}</td><td>${esc(PAYMENT_KINDS[p.kind] || p.kind)}</td><td>${esc(p.method)}</td><td class="right nowrap">${money(p.amount)}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
          : `<div class="card muted">No hay movimientos de caja ${oneDay ? 'ese día' : 'en esas fechas'}.</div>`
      }
      <p class="muted">${settingOn('split_payments') ? 'Las garantías suman a la caja y su devolución resta. El check-in con tarjeta de crédito no entra: no es plata cobrada.' : 'La garantía en efectivo suma a la caja y su devolución resta. La garantía con tarjeta no entra: es una preautorización.'} Los gastos no están en esta lista.</p>`;
    // Al elegir otro "Desde" queda ese solo día, como siempre; "Hasta" lo estira.
    $('#cash-date').addEventListener('change', (e) => {
      const was = date;
      date = e.target.value || date;
      if (to === was || to < date) to = date;
      run(load);
    });
    $('#cash-to').addEventListener('change', (e) => {
      to = e.target.value || date;
      if (to < date) date = to;
      run(load);
    });
    $('#cash-account').addEventListener('change', (e) => {
      account = e.target.value;
      run(load);
    });
    $('#cash-hfrom').addEventListener('change', (e) => {
      hFrom = e.target.value;
      run(load);
    });
    $('#cash-hto').addEventListener('change', (e) => {
      hTo = e.target.value;
      run(load);
    });
    $('#cash-pdf').addEventListener('click', () => {
      if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
      const { doc, filename } = buildCashPdf(cash, branchName() + hours(), account);
      const file = new File([doc.output('blob')], filename, { type: 'application/pdf' });
      // En el celular se abre el menú de compartir (WhatsApp, email); en la compu se descarga (Chrome de Windows también sabe compartir).
      if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [file] })) navigator.share({ files: [file], title: filename }).catch(() => {});
      else downloadBlob(file, filename);
    });
  };
  await load();
}, 'reservas');

/* ============================================================
   Nueva reserva / cotización en mostrador
   ============================================================ */
const branchOptions = () => state.branches.filter((b) => b.active).map((b) => [b.id, b.name]);
// Dónde puede estar un auto: las sucursales de verdad, sin los puntos de entrega (aeropuertos).
const fleetBranchOptions = () => state.branches.filter((b) => b.active && !b.pickup_only).map((b) => [b.id, b.name]);
// Lugares de retiro y devolución: las sucursales y, al final, el hotel del cliente.
const placeOptions = () => [...branchOptions(), ...(choferesMode() ? [] : [['hotel', 'Hotel (se lo llevamos)']])];

on(/^\/reservas\/completa(?:\?(.*))?$/, async (view, query) => {
  const now = new Date();
  now.setMinutes(0, 0, 0);
  let p0 = reserveNow() || addDays(now, 1);
  if (!reserveNow()) p0.setHours(10);
  let r0 = addDays(p0, 3);
  const sel = { category_id: null, customer_id: null };
  // Datos que llegan al arrastrar sobre el Planning: ?vehiculo=ID&desde=AAAA-MM-DD&hasta=AAAA-MM-DD
  const pre = new URLSearchParams(query || '');
  let preVehicle = null;
  if (pre.get('vehiculo')) preVehicle = await GET(`/vehicles/${Number(pre.get('vehiculo'))}`).catch(() => null);
  // Fecha sola (desde el Planning, a las 10) o fecha y hora (desde la reserva rápida, con "Más opciones").
  const dayAt10 = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? new Date(`${d}T10:00`) : /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(d || '') ? new Date(d) : null);
  if (dayAt10(pre.get('desde')) && dayAt10(pre.get('hasta'))) {
    p0 = dayAt10(pre.get('desde'));
    r0 = dayAt10(pre.get('hasta'));
  }
  if (preVehicle) sel.category_id = preVehicle.category_id;
  // Cliente escrito en la reserva rápida: se busca por su documento; si no está, se carga al guardar.
  // Sin documento se busca por su WhatsApp, salvo con las funciones en prueba (ahí el teléfono no identifica a nadie).
  const preName = (pre.get('nombre') || '').trim();
  const prePhone = (pre.get('tel') || '').trim();
  const preDoc = (pre.get('doc') || '').trim();
  let preCustomer = await customerByDoc(preDoc);
  if (!preDoc && !proOn() && prePhone.replace(/\D/g, '').length >= 6) {
    const digits = prePhone.replace(/\D/g, '');
    preCustomer = (await GET(`/customers?q=${encodeURIComponent(digits.slice(-6))}`).catch(() => [])).find((x) => String(x.phone || '').replace(/\D/g, '') === digits) || null;
  }
  view.innerHTML = `
    <div class="page-head"><h1>Nueva reserva</h1></div>
    ${
      preVehicle
        ? `<div class="card" style="border-color:var(--primary);margin-bottom:16px">Reserva para <b>${esc(preVehicle.plate)}</b> ${esc(preVehicle.brand || '')} ${esc(preVehicle.model || '')}, del ${fmtD(localISO(p0))} al ${fmtD(localISO(r0))}. Completá lo que falta y guardá.</div>`
        : ''
    }
    <form id="new-res" class="stack">
      <div class="card">
        <h2>1 · Fechas y lugares</h2>
        <div class="form-grid">
          <label>Retiro <span class="req">*</span><input type="datetime-local" name="pickup_at" value="${localISO(p0)}" required/></label>
          <label>Devolución <span class="req">*</span><input type="datetime-local" name="return_at" value="${localISO(r0)}" required/></label>
          <p class="field-warn full hidden" id="nr-past">${ICON.alert}El retiro es en el pasado. Revisá la fecha antes de guardar.</p>
          <div class="full actions" id="durations"><small class="muted">Duración rápida:</small>${(choferesMode() ? [7, 14, 30] : [1, 2, 3, 5, 7, 14])
            .map((n) => `<button type="button" class="btn small" data-days="${n}">${n === 7 ? '1 semana' : n === 14 ? '2 semanas' : n === 30 ? '1 mes' : `${n} día${n > 1 ? 's' : ''}`}</button>`)
            .join('')}</div>
          ${field({ name: 'pickup_branch_id', label: 'Lugar de retiro', type: 'select', options: placeOptions, required: true })}
          ${field({ name: 'return_branch_id', label: 'Lugar de devolución', type: 'select', options: placeOptions, required: true })}
          ${insurances().length && !choferesMode() ? `<div class="full">${insuranceSelect()}</div>` : ''}
          ${termsFields()}
        </div>
        <div class="qr-hotel hidden" id="nr-hotel">
          ${hotelFee() ? `<p class="hotel-fee">${ICON.money}<span>La entrega en hotel tiene un costo extra de <b>${money(hotelFee())}</b>. Ya está sumado en los precios de abajo.</span></p>` : ''}
          <p class="muted">Datos del hotel. Si todavía no los sabés, dejalos vacíos: al guardar te damos un link para que el cliente los complete.</p>
          <div class="qr-hotel-grid">${hotelInputs({}, '')}</div>
          ${fleetBranchOptions().length > 1 ? `<label class="hidden" data-from>El auto sale de<select name="branch_from">${fleetBranchOptions().map(([id, n]) => `<option value="${id}">${esc(n)}</option>`).join('')}</select></label>` : ''}
        </div>
        <details class="more-opts">
        <summary>${choferesMode() ? 'Más opciones: descuento y notas' : 'Más opciones: adicionales, recargos, descuento y vuelo'}</summary>
        <div class="actions" style="margin-top:12px">${state.extras
          .filter((x) => !choferesMode() && x.active && !['seguro', 'recargo'].includes(x.kind) && String(x.code).toUpperCase() !== 'HOTEL') // el hotel se suma solo; el seguro se elige arriba
          .map(
            (x) =>
              `<label class="check"><input type="checkbox" name="extra_${x.id}"/> ${esc(x.name)} <small class="muted">(${money(x.price)}${x.charge_type === 'dia' ? '/día' : ''})</small></label>`,
          )
          .join('')}</div>
        ${state.extras.some((x) => x.active && x.kind === 'recargo') ? recBox(state.extras
          .filter((x) => x.active && x.kind === 'recargo') // los que carga la agencia en Tarifas > Recargos
          .map(
            (x) =>
              `<label class="check"><input type="checkbox" name="extra_${x.id}"/> ${esc(x.name)} <small class="muted">(${money(x.price)}${x.charge_type === 'dia' ? '/día' : ''})</small></label>`,
          )
          .join('')) : ''}
        ${state.categories.some((c) => c.no_deposit_fee > 0) ? `<label class="check" style="margin-top:12px"><input type="checkbox" name="no_deposit"/> Sin depósito <small class="muted">(suma el recargo por día de la categoría y deja el depósito en 0)</small></label>` : ''}
        ${choferesMode() ? '' : '<label class="check" style="margin-top:12px"><input type="checkbox" name="express"/> Entrega no presencial <small class="muted">(el cliente retira sin nadie de la agencia: suma la pre-entrega con sus datos y las fotos del auto)</small></label>'}
        <div class="form-grid" style="margin-top:12px">
          <label>Descuento %<input type="number" name="discount_pct" min="0" max="100" step="any" value="0"/></label>
          <label>Descuento en $ <small class="muted">(para redondear, ej. 10.000)</small><input type="number" name="discount_amount" min="0" step="any" value="0"/></label>
          ${agreedOn() ? '<label>Precio final acordado <small class="muted">(opcional: reemplaza al precio de tarifa)</small><input type="number" name="price_override" min="0" step="any"/></label>' : ''}
          <label>Vuelo / referencia<input name="flight"/></label>
        </div>
        </details>
      </div>
      <div class="card">
        <h2>2 · Categoría disponible</h2>
        <div id="cats" class="cat-cards"><p class="muted">Cargando…</p></div>
      </div>
      <div class="card">
        <h2>3 · Cliente</h2>
        <div class="toolbar">
          <label style="flex:1">Buscar cliente existente<input id="cust-q" placeholder="Nombre, documento, email o teléfono"/></label>
          <button type="button" class="btn" id="cust-new">+ Cliente nuevo</button>
        </div>
        <div id="cust-results"></div>
        <div id="cust-selected" class="muted">Ningún cliente seleccionado.</div>
      </div>
      <div class="grid cols-2">
        <div class="card">
          <h2>4 · Vehículo y notas</h2>
          <div class="form-grid">
            <label class="full">Vehículo (opcional, se puede asignar después)<select name="vehicle_id" id="veh-select"><option value="">Asignar después</option></select></label>
            <label class="full">Notas<textarea name="notes"></textarea></label>
          </div>
        </div>
        <div class="card">
          <h2>Resumen</h2>
          <div id="summary" class="muted">Elegí una categoría.</div>
          <div class="actions" style="margin-top:16px">
            <button class="btn primary" type="submit" data-status="confirmada">Crear y confirmar</button>
            <button class="btn" type="submit" data-status="pendiente">Guardar como pendiente</button>
          </div>
        </div>
      </div>
    </form>`;
  const form = $('#new-res');
  formOpenedAt = Date.now();
  form.tariff?.addEventListener('change', () => {
    const c = state.categories.find((x) => x.id === Number(form.tariff.value));
    if (!c) return;
    form.day_rate.value = c.daily_rate || '';
    form.weekend_rate.value = c.weekend_rate || '';
    form.weekend_from.value = c.weekend_from;
  });
  if (form.shift && pre.get('turno')) form.shift.value = pre.get('turno');
  if (form.tariff && pre.get('tarifa')) {
    form.tariff.value = pre.get('tarifa');
    form.tariff.dispatchEvent(new Event('change'));
  }
  const pb = form.pickup_branch_id;
  if (state.branch && [...pb.options].some((o) => Number(o.value) === state.branch)) pb.value = state.branch;
  if (preVehicle && preVehicle.branch_id && branchOptions().some(([id]) => id === preVehicle.branch_id)) pb.value = preVehicle.branch_id;
  if (pre.get('lugar') && [...pb.options].some((o) => o.value === pre.get('lugar'))) pb.value = pre.get('lugar');
  form.return_branch_id.value = pb.value;
  const checkPast = () => $('#nr-past').classList.toggle('hidden', !(form.pickup_at.value && isPast(new Date(form.pickup_at.value))));
  checkPast();
  form.pickup_at.addEventListener('change', checkPast);
  // "Hotel" en retiro o devolución abre los datos del hotel; con hotel en el retiro, se elige de qué sucursal sale el auto.
  const syncHotel = () => {
    const deliver = pb.value === 'hotel';
    const back = form.return_branch_id.value === 'hotel';
    $('#nr-hotel').classList.toggle('hidden', !deliver && !back);
    $('[data-from]', form)?.classList.toggle('hidden', !deliver);
  };
  pb.addEventListener('change', () => {
    form.return_branch_id.value = pb.value;
    syncHotel();
  });
  form.return_branch_id.addEventListener('change', syncHotel);
  // La devolución queda a N días del retiro, a la misma hora.
  $('#durations').addEventListener('click', (e) => {
    const b = e.target.closest('[data-days]');
    if (!b || !form.pickup_at.value) return;
    form.return_at.value = localISO(addDays(new Date(form.pickup_at.value), Number(b.dataset.days)));
    refresh();
  });

  const params = () => {
    const f = formData(form);
    const extras = state.extras.filter((x) => f[`extra_${x.id}`]).map((x) => x.id);
    // Con hotel: las sucursales reales (de dónde sale y adónde vuelve el auto) y el costo del hotel en el precio.
    const hotel = { deliver: f.pickup_branch_id === 'hotel', return: f.return_branch_id === 'hotel' };
    const from = Number(f.branch_from) || Number(fleetBranchOptions()[0] && fleetBranchOptions()[0][0]);
    const pickup = hotel.deliver ? from : Number(f.pickup_branch_id);
    const back = hotel.return ? pickup : Number(f.return_branch_id);
    const fee = state.extras.find((x) => String(x.code).toUpperCase() === 'HOTEL' && x.active && x.price > 0);
    if (fee && (hotel.deliver || hotel.return)) extras.push(fee.id);
    if (Number(f.insurance)) extras.push(Number(f.insurance));
    return { ...f, extras, hotel, pickup_branch_id: pickup, return_branch_id: back };
  };

  let quotes = [];
  const refresh = async () => {
    const f = params();
    if (!f.pickup_at || !f.return_at) return;
    const qs = new URLSearchParams({
      pickup_at: f.pickup_at,
      return_at: f.return_at,
      pickup_branch_id: f.pickup_branch_id || '',
      return_branch_id: f.return_branch_id || '',
      discount_pct: f.discount_pct || 0,
      discount_amount: f.discount_amount || 0,
      no_deposit: f.no_deposit ? 1 : '',
      extras: f.extras.join(','),
      customer_id: sel.customer_id || '', // recargo por conductor menor
      ...termsOf(f),
    });
    try {
      quotes = await GET(`/availability?${qs}`);
    } catch (e) {
      $('#cats').innerHTML = `<p class="error">${esc(e.message)}</p>`;
      return;
    }
    // Si con las fechas nuevas la categoría elegida se quedó sin autos, se saca (no se cotiza sin disponibilidad).
    if (sel.category_id && !quotes.some((x) => x.id === sel.category_id && x.available)) {
      if (quotes.some((x) => x.id === sel.category_id)) toast('No quedan autos libres en esa categoría para esas fechas. Elegí otra.', true);
      sel.category_id = null;
      $('#summary').classList.add('muted');
      $('#summary').textContent = 'Elegí una categoría con autos libres.';
    }
    $('#cats').innerHTML = quotes
      .map(
        (c) => `<div class="cat-card ${c.available ? '' : 'none'} ${sel.category_id === c.id ? 'selected' : ''}" data-cat="${c.id}">
          <div class="cat-name"><span class="cat-code">${esc(c.code)}</span>${esc(c.name)}</div>
          <div class="muted">${plural(c.available, 'disponible', 'disponibles')} · ${plural(c.quote.days, 'día', 'días')}</div>
          <div class="price">${money(c.quote.total)} <small class="muted">total</small></div>
          <small class="muted">${money(c.quote.total / (c.quote.days || 1))} promedio por día</small>
          <small class="muted">Garantía ${money(c.quote.deposit)}</small></div>`,
      )
      .join('');
    renderSummary();
    loadVehicles();
  };

  const renderSummary = () => {
    const c = quotes.find((x) => x.id === sel.category_id);
    if (!c) return;
    $('#summary').classList.remove('muted');
    $('#summary').innerHTML = breakdownHtml(c.quote);
  };

  const loadVehicles = async () => {
    const s = $('#veh-select');
    const current = s.value;
    if (!sel.category_id) return;
    const f = params();
    const list = await GET(`/available-vehicles?${new URLSearchParams({ category_id: sel.category_id, pickup_at: f.pickup_at, return_at: f.return_at, shift: f.shift || '' })}`);
    s.innerHTML =
      '<option value="">Asignar después</option>' +
      list.map((v) => `<option value="${v.id}">${esc(v.plate)} · ${esc(v.brand)} ${esc(v.model)} (${esc(v.branch_name || '')})</option>`).join('');
    if (list.some((v) => String(v.id) === current)) s.value = current;
    else if (preVehicle && list.some((v) => v.id === preVehicle.id)) s.value = preVehicle.id;
  };

  $('#cats').addEventListener('click', (e) => {
    const card = e.target.closest('[data-cat]');
    if (!card) return;
    if (card.classList.contains('none')) return toast('No hay autos libres en esa categoría para esas fechas.', true);
    sel.category_id = Number(card.dataset.cat);
    $$('.cat-card').forEach((c) => c.classList.toggle('selected', c === card));
    renderSummary();
    loadVehicles();
  });
  form.addEventListener('change', (e) => {
    if (e.target.name !== 'vehicle_id' && e.target.name !== 'notes') refresh();
  });

  // Cliente
  const pickCustomer = (c) => {
    sel.customer_id = c.id;
    $('#cust-results').innerHTML = '';
    $('#cust-q').value = '';
    $('#cust-selected').classList.remove('muted');
    // Conductor menor: lleva el seguro de menor franquicia (el servidor lo exige igual al guardar).
    if (form.insurance && isYoungDriver(c.birth_date, form.pickup_at.value, youngCfg(state.settings))) {
      form.insurance.value = bestInsurance(insurances()).id;
      syncInsAgent(form.insurance);
      toast('Conductor menor: va con su recargo o su tarifa y lleva el seguro de menor franquicia');
    }
    refresh(); // el precio puede sumar el recargo por conductor menor
    $('#cust-selected').innerHTML = `✔ <b>${esc(c.full_name)}</b> · ${c.doc_number ? esc(docTypeOf(c.doc_type)) : ''} ${esc(c.doc_number || '')} · ${esc(c.phone || '')} · ${esc(c.email || '')}
      ${c.doc_number && c.phone && c.address && c.birth_date && c.license_expiry ? '' : `<br><span class="error">Le faltan datos al cliente${quickDelivery() ? '' : ' (se piden al entregar)'}.</span>`}`;
  };
  let t;
  $('#cust-q').addEventListener('input', (e) => {
    clearTimeout(t);
    const q = e.target.value.trim();
    if (q.length < 2) return ($('#cust-results').innerHTML = '');
    t = setTimeout(async () => {
      const rows = await GET(`/customers?q=${encodeURIComponent(q)}`);
      $('#cust-results').innerHTML = rows.length
        ? `<table><tbody>${rows
            .slice(0, 8)
            .map((c) => `<tr class="click" data-cust="${c.id}"><td><b>${esc(c.full_name)}</b></td><td>${esc(c.doc_number || '')}</td><td>${esc(c.phone || '')}</td><td>${esc(c.email || '')}</td></tr>`)
            .join('')}</tbody></table>`
        : `<p class="muted">No está cargado. <button type="button" class="btn small primary" id="cust-new-q">+ Cargar «${esc(q)}» como cliente nuevo</button></p>`;
      $$('[data-cust]').forEach((tr) => tr.addEventListener('click', () => pickCustomer(rows.find((c) => c.id === Number(tr.dataset.cust)))));
      $('#cust-new-q')?.addEventListener('click', () => newCustomer(q));
    }, 250);
  });
  $('#cust-q').addEventListener('keydown', (e) => e.key === 'Enter' && e.preventDefault());
  // Lo que se escribió en la búsqueda pasa al formulario: así no hay que tipearlo dos veces.
  const newCustomer = (q = '') => {
    // El documento va como se escribió (con sus guiones o letras: E-8-12345).
    const pre = q.includes('@') ? { email: q } : q.startsWith('+') ? { phone: q } : /\d/.test(q) ? { doc_number: q } : { full_name: q };
    openModal('Cliente nuevo', formHtml(CUSTOMER_FIELDS, pre), async (data) => {
      const c = await POST('/customers', data).catch(existingCustomer);
      if (!c) return false; // "Volver": la ventana queda abierta con lo cargado
      pickCustomer(c);
    });
  };
  $('#cust-new').addEventListener('click', () => newCustomer($('#cust-q').value.trim()));
  if (preCustomer) pickCustomer(preCustomer);
  else if (preName) {
    $('#cust-selected').classList.remove('muted');
    $('#cust-selected').innerHTML = `Cliente nuevo: <b>${esc(preName)}</b>${preDoc ? ` · ${esc(preDoc)}` : ''}${prePhone ? ` · ${esc(prePhone)}` : ''} <span class="muted">(se carga al guardar)</span>`;
  }
  syncHotel();

  onSubmitOnce(form, async (e) => {
    const status = e.submitter ? e.submitter.dataset.status : 'pendiente';
    // Todo lo que falta, junto, debajo de cada parte (no de a un aviso por vez).
    const missing = [!sel.category_id && ['cats', 'Elegí una categoría.'], !sel.customer_id && !preName && ['cust-selected', 'Elegí o cargá un cliente.']].filter(Boolean);
    $$('.field-error[data-for]', form).forEach((p) => p.remove());
    for (const [id, msg] of missing) $(`#${id}`).insertAdjacentHTML('afterend', `<p class="field-error" data-for="${id}">${esc(msg)}</p>`);
    if (missing.length) return $(`#${missing[0][0]}`).scrollIntoView({ block: 'center', behavior: 'smooth' });
    const f = params();
    if (isPast(new Date(f.pickup_at)) && !(await confirmModal({ title: 'El retiro es en el pasado', text: `La reserva se retira el ${fmtDT(f.pickup_at)}, que ya pasó. ¿La guardás igual?`, ok: 'Guardar igual' }))) return;
    const c = quotes.find((x) => x.id === sel.category_id);
    if (!c || !c.available) return toast('No hay autos libres en esa categoría para esas fechas. Elegí otra.', true);
    if (!sel.customer_id) sel.customer_id = (await run(() => POST('/customers', { full_name: preName, phone: prePhone, doc_number: preDoc || undefined }))).id;
    const body = {
      customer_id: sel.customer_id,
      category_id: sel.category_id,
      vehicle_id: f.vehicle_id ? Number(f.vehicle_id) : null,
      pickup_branch_id: Number(f.pickup_branch_id),
      return_branch_id: Number(f.return_branch_id),
      pickup_at: f.pickup_at,
      return_at: f.return_at,
      discount_pct: f.discount_pct || 0,
      discount_amount: f.discount_amount || 0,
      // Vacío llega como null: no es un precio acordado de 0 (antes la reserva se guardaba con total 0).
      price_override: f.price_override ?? undefined,
      no_deposit: !!f.no_deposit,
      express: !!f.express,
      flight: f.flight,
      notes: f.notes,
      extras: f.extras.map((id) => ({ extra_id: id, quantity: 1 })),
      status,
      hotel: f.hotel.deliver || f.hotel.return ? { ...hotelFrom(form), ...f.hotel } : undefined,
      ...termsOf(f),
    };
    const r = await run(() => POST('/reservations', body), 'Reserva creada');
    location.hash = `#/reservas/${r.id}${status === 'confirmada' ? '?accion=voucher' : ''}`;
    return true;
  });

  await refresh();
}, 'completa');

/* ============================================================
   Nueva reserva rápida: fechas, auto libre, nombre y WhatsApp. Se hace en un minuto desde el celular.
   Lo demás (adicionales, descuento, vuelo, otro lugar de devolución) está en "Reserva con más opciones".
   ============================================================ */
/* ---------- Entrega en hotel: los datos los carga la agencia o el cliente con su link ---------- */
const HOTEL_FIELDS = [
  ['name', 'Hotel', 'Ej.: Hotel Arakur'],
  ['address', 'Dirección', 'Calle y número, o cómo llegar'],
  ['room', 'Habitación', ''],
  ['contact', 'Teléfono o contacto en el hotel', 'Recepción, nombre…'],
  ['notes', 'Indicaciones', 'A qué hora, a quién se lo damos…'],
];
const HOME_LABELS = () => ({
  name: [L('Hotel, oficina o residencia', 'Hotel, office or residence'), L('Ej.: nombre del hotel, de la empresa o "Casa"', 'E.g. hotel name, company name or "Home"')],
  room: [L('Habitación, piso o apartamento', 'Room, floor or apartment'), ''],
  contact: [L('Teléfono o contacto en el lugar', 'Phone or contact there'), L('Recepción, nombre…', 'Front desk, name…')],
});
const hotelInputs = (h = {}, cls = 'qr-field', own = {}) =>
  HOTEL_FIELDS.map(([k, ...def]) => [k, ...(own[k] || def)]).map(([k, label, ph]) => `<label class="${cls}${k === 'notes' || k === 'address' ? ' full' : ''}">${label}<input name="h_${k}" maxlength="${k === 'notes' ? 500 : 200}" value="${esc(h[k] || '')}" placeholder="${esc(ph)}"/></label>`).join('');
/* ---------- Seguros: los carga la agencia (Precios y lugares → Seguros); en cada reserva se elige uno ---------- */
const insurances = () => (state.extras || []).filter((e) => e.kind === 'seguro' && e.active).sort((a, b) => a.price - b.price);
const insurancePrice = (x, days) => {
  const a = x.charge_type === 'fijo' ? x.price : (days === 1 && x.one_day_price > 0 ? x.one_day_price : x.price) * days; // igual que src/pricing.js
  return x.max_price > 0 ? Math.min(a, x.max_price) : a;
};
const insuranceNote = (x) => (String(state.settings.hide_deductible) === '1' ? insuranceNoteFull(x).replace(/^[^·]*· /, '') : insuranceNoteFull(x));
const insuranceNoteFull = (x) =>
  x ? `${x.deductible ? `Franquicia: ${money(x.deductible)} (lo que paga el cliente si hay un daño)` : 'Sin franquicia: si hay un daño, el cliente no paga nada'}${x.price ? ` · ${money(x.price)}${x.charge_type === 'dia' ? ' por día' : ' por alquiler'}` : ' · incluido en la tarifa'}${x.one_day_price > 0 && x.charge_type !== 'fijo' ? ` · ${money(x.one_day_price)} si el alquiler es de 1 día` : ''}` : '';
// Viene elegido el más barato (normalmente el incluido en la tarifa). Abajo, la franquicia del elegido.
// Conductor menor: edad al día del retiro, igual que src/pricing.js. Vale sólo si la agencia cargó el recargo.
const youngCfg = (s) => (Number(s.young_driver_fee) > 0 || (state.categories || []).some((c) => c.young_rate > 0) ? { age: Number(s.young_driver_age) || 21, fee: Number(s.young_driver_fee) } : null);
const isYoungDriver = (birth, day, y) => Boolean(y && birth && day && day.slice(0, 4) - birth.slice(0, 4) - (day.slice(5, 10) < birth.slice(5, 10) ? 1 : 0) < y.age);
const bestInsurance = (list) => [...list].sort((a, b) => (a.deductible || 0) - (b.deductible || 0) || b.price - a.price)[0];
const insuranceSelect = (cls = '') => {
  const list = insurances();
  if (!list.length) return '';
  return `<label class="${cls}">Seguro<select name="insurance">${list
    .map((x) => `<option value="${x.id}">${esc(x.name)}${x.price ? ` (+${money(x.price)}${x.charge_type === 'dia' ? '/día' : ''})` : ''}</option>`)
    .join('')}</select></label><small class="ins-note" data-ins-note>${esc(insuranceNote(list[0]))}</small>${agentSelect(list[0], null, cls)}`;
};
// Ajuste insurance_agent: quién vendió la cobertura, sólo si se cobra aparte (para la comisión del agente). Oculto, no se manda.
const agentSelect = (ins, current, cls = '') => {
  if (!settingOn('insurance_agent')) return '';
  const on = !!(ins && ins.price > 0);
  const pick = current || (state.user && state.user.id);
  return `<label class="${cls}${on ? '' : ' hidden'}" data-ins-agent>Agente que vendió la cobertura<select name="insurance_agent_id"${on ? '' : ' disabled'}><option value="">Ninguno</option>${(state.agents || [])
    .map((a) => `<option value="${a.id}"${a.id === pick ? ' selected' : ''}>${esc(a.name)}</option>`)
    .join('')}</select></label>`;
};
const syncInsAgent = (sel) => {
  const box = sel && sel.closest('form') && sel.closest('form').querySelector('[data-ins-agent]');
  if (!box) return;
  const x = (state.extras || []).find((e) => e.id === Number(sel.value));
  const on = !!(x && x.price > 0);
  const s = box.querySelector('select');
  box.classList.toggle('hidden', !on);
  s.disabled = !on;
  if (on && !s.value && state.user) s.value = state.user.id;
};
document.addEventListener('change', (e) => {
  if (e.target.name === 'insurance' || e.target.matches('[data-edit-ins]')) syncInsAgent(e.target);
  if (e.target.name !== 'insurance') return;
  const note = e.target.closest('form')?.querySelector('[data-ins-note]');
  if (note) note.textContent = insuranceNote(insurances().find((x) => x.id === Number(e.target.value)));
});
/** Seguro de una reserva ya hecha (o null) y los adicionales sin el seguro. */
// Recargos propios de la agencia (Tarifas > Recargos): casillas para tildar en la reserva rápida y en la entrega.
const surcharges = () => (state.extras || []).filter((x) => x.kind === 'recargo' && x.active);
// Los recargos van en un desplegable con buscador: son muchos para mostrarlos todos de una.
const recCount = (n) => (n ? `(${n} elegido${n > 1 ? 's' : ''})` : '');
const recBox = (labels, n = 0) =>
  `<details class="more-opts rec-box"${n ? ' open' : ''}><summary>Recargos <small class="muted" data-rec-count>${recCount(n)}</small></summary><input type="search" data-rec-search placeholder="Buscar recargo…" aria-label="Buscar recargo"/><div class="actions">${labels}</div></details>`;
document.addEventListener('input', (e) => {
  const box = e.target.closest('.rec-box');
  if (!box) return;
  if (e.target.matches('[data-rec-search]')) {
    const q = e.target.value.trim().toLowerCase();
    $$('label.check', box).forEach((l) => (l.hidden = !l.textContent.toLowerCase().includes(q)));
  } else $('[data-rec-count]', box).textContent = recCount($$('input[type=checkbox]:checked', box).length);
});
const surchargeChecks = (current = []) =>
  surcharges().length
    ? `<div class="full">${recBox(surcharges()
        .map((x) => `<label class="check"><input type="checkbox" data-rec="${x.id}" ${current.some((e) => e.extra_id === x.id) ? 'checked' : ''}/> ${esc(x.name)} <small class="muted">(${money(x.price)}${x.charge_type === 'dia' ? '/día' : ''})</small></label>`)
        .join(''), current.filter((e) => surcharges().some((x) => x.id === e.extra_id)).length)}</div>`
    : '';
const pickedSurcharges = (form) => $$('[data-rec]:checked', form).map((x) => ({ extra_id: Number(x.dataset.rec), quantity: 1 }));
// Entrega: si cambiaron los recargos tildados, se actualiza la reserva (y su precio) antes de entregar.
async function saveSurcharges(r, form) {
  const before = (r.extras || []).filter((e) => e.kind === 'recargo');
  const after = pickedSurcharges(form);
  const ids = (l) => l.map((e) => e.extra_id).sort().join();
  if (!surcharges().length || ids(before) === ids(after)) return;
  const body = { extras: [...(r.extras || []).filter((e) => e.kind !== 'recargo'), ...after] };
  // Con precio acordado el sistema no recalcula el total: se le suma (o resta) la diferencia de recargos.
  if (r.pricing && r.pricing.calculated_total !== undefined) {
    const sum = (l) => l.reduce((a, e) => a + insurancePrice(state.extras.find((x) => x.id === e.extra_id) || { price: 0 }, r.days), 0);
    const tax = r.pricing.tax_included || !r.pricing.tax_rate ? 1 : 1 + r.pricing.tax_rate / 100;
    body.price_override = Math.max(0, r.total + (sum(after) - sum(before)) * tax);
  }
  await PUT(`/reservations/${r.id}`, body);
}
const resInsurance = (r) => (r.extras || []).find((x) => x.kind === 'seguro') || null;
const resAddons = (r) => (r.extras || []).filter((x) => x.kind !== 'seguro');

/** Costo de la entrega en hotel: el adicional "Entrega en hotel" (código HOTEL), por alquiler. 0 = sin costo. */
const hotelFee = () => {
  const x = (state.extras || []).find((e) => String(e.code).toUpperCase() === 'HOTEL' && e.active);
  return x ? Number(x.price) || 0 : 0;
};
const hotelFrom = (form) => Object.fromEntries(HOTEL_FIELDS.map(([k]) => [k, (form.elements[`h_${k}`] || {}).value || '']));
/** Link para que el cliente complete los datos del hotel (lleva la agencia si no es la principal). */
function hotelLink(r) {
  return clientLink('hotel', r.hotel_token);
}
/** Links del cliente: con dominio propio van por ese dominio (sin la dirección de Floty); si no, llevan la agencia si no es la principal. */
const clientLink = (path, token) => {
  const co = state.user && state.user.company;
  if (co && co.domain) return `https://${co.domain}/${path}${token ? `/${token}` : ''}`;
  return `${location.origin}/${path}${token ? `/${token}` : ''}${co && !co.principal ? `?empresa=${encodeURIComponent(co.slug)}` : ''}`;
};
const waText = (r, text) => neutroLink(`https://wa.me/${String(r.customer_phone || '').replace(/\D/g, '')}?text=${encodeURIComponent(text)}`);
const contractMessage = (r, link) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Este es el contrato de tu alquiler con ${state.settings.company_name}. Leelo y firmalo desde el celular`, `This is your rental agreement with ${state.settings.company_name}. Read and sign it from your phone`)}: ${link}`;
// Links de pago de la agencia: primero la reserva; cuando se registra ese pago, la garantía.
const payLinkMessage = (r, link = state.settings.payment_link_url) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Para confirmar tu reserva ${r.code} en ${state.settings.company_name} pagá ${money(r.balance.pending)} desde este link`, `To confirm your booking ${r.code} at ${state.settings.company_name}, pay ${money(r.balance.pending)} with this link`)}: ${link}${amexNote()}`;
// Panamá: el link de pago es Visa o Mastercard; con American Express el cliente coordina con la agencia.
const amexPhone = () => (state.settings.country === 'PA' ? String(state.settings.chat_whatsapp || state.settings.company_phone || '').trim().replace(/^(?=\d)/, '+') : '');
const amexNote = () => (amexPhone() ? `\n${L(`Si pagás con American Express, escribinos al ${amexPhone()}.`, `If you pay with American Express, message us at ${amexPhone()}.`)}` : '');
const depositLinkMessage = (r) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Recibimos el pago de tu reserva ${r.code}. Para dejar la garantía${r.deposit > 0 ? ` de ${money(r.deposit)}` : ''} usá este link`, `We received the payment for your booking ${r.code}. To leave the deposit${r.deposit > 0 ? ` of ${money(r.deposit)}` : ''} use this link`)}: ${state.settings.deposit_link_url}`;
const depositLinkDue = (r) => Boolean(state.settings.deposit_link_url) && ['pendiente', 'confirmada'].includes(r.status) && !(r.balance.deposit_held > 0);
const expressMessage = (r, link) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Tu auto de ${state.settings.company_name} ya está listo. Mirá las fotos y el estado del auto y firmá el contrato desde el celular. Al firmar vas a ver dónde está`, `Your car from ${state.settings.company_name} is ready. Check the photos and condition of the car and sign the agreement from your phone. Once you sign, you will see where it is`)}: ${link}`;
const signedMessage = (r, contract, photos, place) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L('Tu contrato firmado', 'Your signed agreement')}: ${contract}\n${L('Fotos del auto', 'Car photos')}: ${photos}${place ? `\n${L('El auto quedó en', 'The car is at')}: ${place}` : ''}`;
const returnMessage = (r, link) =>
  `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Cuando dejes el auto${r.vehicle_plate ? ` ${r.vehicle_plate}` : ''}, sacale fotos y subilas acá`, `When you leave the car${r.vehicle_plate ? ` ${r.vehicle_plate}` : ''}, take photos of it and upload them here`)}: ${link}`;
/** Un envío: su propio botón de WhatsApp, para que salga en un mensaje aparte. Con el WhatsApp de la agencia conectado, sale solo. */
const sendStep = (title, hint, r, text, link) => `<div class="send-step stack">
    <b>${esc(title)}</b><small class="muted">${esc(hint)}</small>
    ${
      !r.customer_phone
        ? '<small class="error">El cliente no tiene teléfono cargado: copiá el link.</small>'
        : state.settings.whatsapp_api
          ? `<button class="btn ok" type="button" data-wa-send="${r.id}" data-text="${esc(text)}">${WA_ICON}Mandarlo por WhatsApp</button><a class="muted" href="${esc(waText(r, text))}" target="_blank" rel="noopener"><small>o mandarlo desde tu WhatsApp</small></a>`
          : `<a class="btn ok" href="${esc(waText(r, text))}" target="_blank" rel="noopener">${WA_ICON}Mandarlo por WhatsApp</a>`
    }
    <input readonly value="${esc(link)}" data-notr aria-label="Link"/>
  </div>`;

document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-wa-send]');
  if (!b || b.disabled) return;
  b.disabled = true;
  try {
    await POST(`/reservations/${b.dataset.waSend}/whatsapp`, { text: b.dataset.text });
    b.textContent = 'Enviado ✓';
    toast('Mensaje enviado por WhatsApp');
  } catch (err) {
    b.disabled = false;
    toast(err.message, true);
  }
});

// Comprobantes del link de pagos (pantalla Hoy): confirmar registra el pago; rechazar se lo avisa al chofer en su link.
document.addEventListener('click', (e) => {
  const ok = e.target.closest('[data-proof-ok]');
  const no = e.target.closest('[data-proof-no]');
  if (ok)
    openModal(
      `Confirmar pago · ${ok.dataset.who}`,
      formHtml([{ name: 'amount', label: 'Importe que entró (corregilo si el comprobante dice otro)', type: 'number', required: true, full: true }], { amount: ok.dataset.amount }) +
        '<p class="muted">Queda registrado como pago con la cuenta que eligió el chofer. Si es la semana adelantada con descuento, el descuento se aplica solo.</p>',
      async (d) => {
        await POST(`/pay-proofs/${ok.dataset.proofOk}/confirm`, d);
        toast('Pago registrado');
        route();
      },
    );
  if (no)
    openModal('Rechazar comprobante', formHtml([{ name: 'reason', label: 'Motivo (lo ve el chofer en su link)', full: true }], {}), async (d) => {
      await POST(`/pay-proofs/${no.dataset.proofNo}/reject`, d);
      toast('Comprobante rechazado');
      route();
    });
});

/** La tarjeta que dejó el cliente: identifica la tarjeta, no permite cobrar. */
function clientCardHtml(r) {
  if (choferesMode() || ['cancelada', 'no_show'].includes(r.status)) return '';
  const c = r.signature && r.signature.card;
  const open = ['pendiente', 'confirmada', 'en_curso'].includes(r.status);
  const ask = open ? `<div class="actions no-print" style="margin-top:12px"><button class="btn" type="button" data-act="card">${c ? 'Pedirle otra tarjeta' : 'Pedirle la tarjeta'}</button></div>` : '';
  return `<div class="card"><h2>Tarjeta del cliente</h2>${
    c
      ? `<p><b>${esc(c.brand)} terminada en ${esc(c.last4)}</b> · vence ${esc(c.exp)}<br><small class="muted">${esc(c.holder)} · ${fmtDT(stampLocal(c.at))}</small></p><p class="muted">Pedile esta tarjeta al entregar el auto. Con estos datos no se le puede cobrar: el cobro o la garantía se hacen con tu terminal.</p>`
      : '<p class="muted">Todavía no dejó ninguna.</p>'
  }${ask}</div>`;
}

/** Conductores adicionales que ya firmaron este mismo contrato (para la reserva, el contrato impreso y el PDF). */
const signedDrivers = (r) => (!choferesMode() && r.signature && !r.signature.stale ? (r.signature.drivers || []).filter((d) => d.signed_at) : []);

/** Dentro de "Firma del contrato": cada conductor adicional, si firmó o falta, y el botón para mandarle su link. Sólo con funciones en prueba. */
function driverSignsHtml(r) {
  const s = r.signature;
  if (!proOn() || choferesMode() || !s || !s.requested || !(s.drivers || []).length || !['pendiente', 'confirmada', 'en_curso'].includes(r.status)) return '';
  return `<h3 style="margin-top:14px">Conductores adicionales</h3>${s.drivers
    .map(
      (d, i) =>
        `<p style="margin:6px 0"><b>${esc(d.name)}</b>${d.doc ? ` · ${esc(d.doc)}` : ''} ${
          d.signed_at
            ? `<span class="badge b-confirmada">Firmó</span> <small class="muted">${fmtDT(stampLocal(d.signed_at))}</small>`
            : `<span class="badge b-pendiente">Falta firmar</span> <button class="btn small no-print" type="button" data-driver-sign="${i}">${d.requested ? 'Volver a mandar su link' : 'Mandar su link de firma'}</button>`
        }</p>`,
    )
    .join('')}`;
}

function signatureCardHtml(r) {
  const html = signatureCardBase(r);
  return html ? html.replace(/<\/div>$/, `${driverSignsHtml(r)}</div>`) : html;
}

function signatureCardBase(r) {
  if (['cancelada', 'no_show'].includes(r.status)) return '';
  const s = r.signature;
  const open = ['pendiente', 'confirmada', 'en_curso'].includes(r.status);
  // Ajuste sign_here: el cliente firma en la tablet o la computadora de la agencia, sin pasar por el link.
  const here = settingOn('sign_here') ? '<button class="btn primary" type="button" data-act="signHere">Firmar en esta pantalla</button>' : '';
  const ask = open ? `<div class="actions no-print" style="margin-top:12px">${here}<button class="btn" type="button" data-act="sign">${s && s.requested ? 'Volver a mandar el link de firma' : 'Pedir la firma del cliente'}</button></div>` : '';
  if (s && s.signed_at && !s.stale) {
    return `<div class="card"><h2>Firma del contrato</h2>
      <p><span class="badge b-confirmada">Firmado</span> por <b>${esc(s.name)}</b> · ${esc(s.doc)}</p>
      <img class="sign-image" src="${esc(s.image)}" alt="Firma del cliente"/>
      <small class="muted">${fmtDT(stampLocal(s.signed_at))} · IP ${esc(s.ip || '')} · Huella ${esc(String(s.hash).slice(0, 16))}</small>
      <div class="actions no-print" style="margin-top:12px"><button class="btn" type="button" data-act="sendSigned">${ICON.send}Mandar contrato firmado y fotos</button></div></div>`;
  }
  if (s && s.signed_at) return `<div class="card"><h2>Firma del contrato</h2><p class="notice warn">Firmó ${esc(s.name)}, pero la reserva cambió después. Pedile la firma de nuevo.</p>${ask}</div>`;
  if (s && s.pre_delivery) return `<div class="card"><h2>Firma del contrato</h2><p class="notice warn">Pre-entrega lista: el auto quedó en ${esc(s.left_place || '')}. El alquiler arranca cuando el cliente firme.</p></div>`;
  return `<div class="card"><h2>Firma del contrato</h2><p class="muted">${s && s.requested ? 'Le pediste la firma: todavía no firmó.' : 'El cliente lo firma desde el celular, con el dedo.'}</p>${ask}</div>`;
}

const hotelAsk = (r) => {
  const text = `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L('Para llevarte el auto al hotel necesitamos unos datos. Completalos acá', 'To bring the car to your hotel we need a few details. Fill them in here')}: ${hotelLink(r)}`;
  const n = String(r.customer_phone || '').replace(/\D/g, '');
  return `https://wa.me/${n}?text=${encodeURIComponent(text)}`;
};

on(/^\/reservas\/nueva(?:\?(.*))?$/, async (view, query) => {
  const pre = new URLSearchParams(query || '');
  const dayAt10 = (s) => (/^\d{4}-\d{2}-\d{2}$/.test(s || '') ? new Date(`${s}T10:00`) : null);
  const start = new Date();
  start.setHours(10, 0, 0, 0);
  let from = dayAt10(pre.get('desde')) || reserveNow() || addDays(start, 1);
  let to = dayAt10(pre.get('hasta')) || addDays(from, choferesMode() ? 7 : 3);
  // Con turnos, el horario lo pone el turno: noche sale 19:00 y vuelve 7:00 del último día.
  const shifts = payModes();
  let shift = shifts ? (pre.get('turno') === 'noche' ? 'noche' : 'manana') : '';
  const fitShift = (n) => {
    if (!shift) return (to = addDays(from, n));
    const [out, back] = SHIFT_HOURS[shift];
    from = new Date(from.getFullYear(), from.getMonth(), from.getDate(), out);
    to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + n - (back > out ? 1 : 0), back);
  };
  if (shifts) fitShift(Math.max(1, Math.round((to - from) / 86400000)));
  const sel = { vehicle: Number(pre.get('vehiculo')) || null };
  // Ajuste reserve_by_category: una fila por categoría y la reserva queda sin auto. Si desde el calendario llega un auto puntual, se sigue eligiendo por auto.
  const byCat = String(state.settings.reserve_by_category) === '1' && !sel.vehicle;
  let cars = [];
  const branches = state.branches.filter((b) => b.active);
  const QUICK = choferesMode()
    ? [
        [7, '1 semana'],
        [14, '2 semanas'],
        [30, '1 mes'],
      ]
    : [
        [1, '1 día'],
        [3, '3 días'],
        [7, '1 semana'],
        [14, '2 semanas'],
      ];

  view.innerHTML = `
    <form class="qr" id="qr" novalidate>
      <div class="page-head"><h1>Nueva reserva</h1><a class="btn link" href="#/reservas/completa" data-more>Más opciones (adicionales, descuento, notas)</a></div>
      <p class="muted req-note">Los campos con <span class="req">*</span> son obligatorios.</p>
      <section>
        <h2>¿Cuándo?</h2>
        ${
          shifts
            ? `<div class="qr-dates" style="margin-bottom:8px">
          <label class="qr-field">Turno<select name="shift"><option value="manana">Día · 7:00 a 19:00</option><option value="noche">Noche · 19:00 a 7:00</option><option value="">Auto entero (sin turno)</option></select></label>
          <label class="qr-field">Tarifa<select name="tariff" aria-describedby="err-tariff"></select></label>
          <label class="qr-field hidden" data-rest>Día libre <small class="muted">(no se cobra)</small><select name="rest_weekday" aria-describedby="err-rest"><option value="">Elegí el día</option>${REST_DAYS.map(([n, d]) => `<option value="${n}">${d}</option>`).join('')}</select></label>
        </div>
        <p class="field-error hidden" data-err="tariff" id="err-tariff"></p>
        <p class="field-error hidden" data-err="rest" id="err-rest"></p>`
            : ''
        }
        <div class="qr-dates">
          <label class="qr-field">Retiro <span class="req">*</span><input type="datetime-local" name="from" required></label>
          <label class="qr-field">Devolución <span class="req">*</span><input type="datetime-local" name="to" required></label>
        </div>
        <p class="field-warn hidden" id="qr-past">${ICON.alert}El retiro es en el pasado. Revisá la fecha antes de guardar.</p>
        <div class="chips">${QUICK.map(([n, label]) => `<button type="button" class="chip" data-days="${n}">${label}</button>`).join('')}</div>
        <label class="qr-field" style="margin-top:8px">Lugar de retiro<select name="place">${branches.map((b) => `<option value="${b.id}"${b.id === state.branch ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}${choferesMode() ? '' : '<option value="hotel">Hotel (se lo llevamos)</option>'}</select></label>
        <div class="qr-hotel hidden" id="qr-hotel">
          ${
            hotelFee()
              ? `<p class="hotel-fee">${ICON.money}<span>La entrega en hotel tiene un costo extra de <b>${money(hotelFee())}</b>. Se suma al total.</span></p>`
              : isAdmin()
                ? '<p class="muted">La entrega en hotel no tiene costo extra. Si la querés cobrar, ponele precio en Más → Precios y lugares → Adicionales ("Entrega en hotel").</p>'
                : ''
          }
          <p class="muted">Datos del hotel. Si todavía no los sabés, dejalos vacíos: al guardar te damos un link para que el cliente los complete.</p>
          <div class="qr-hotel-grid">${hotelInputs()}</div>
          ${
            // Con varias sucursales, de cuál sale el auto (para la disponibilidad y el contrato).
            branches.length > 1 ? `<label class="qr-field">El auto sale de<select name="branch">${branches.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('')}</select></label>` : ''
          }
          <label class="check"><input type="checkbox" name="h_return" checked/> La devolución también en el hotel</label>
        </div>
      </section>
      <section>
        <h2>¿Qué auto? <span class="req">*</span> <span class="muted" style="font-weight:400">(libres en esas fechas)</span></h2>
        <div class="cars" id="qr-cars"><p class="muted">Cargando…</p></div>
        <p class="field-error hidden" data-err="car"></p>
        ${insurances().length && !choferesMode() ? `<div style="margin-top:10px">${insuranceSelect('qr-field')}</div>` : ''}
        <label class="qr-field" style="margin-top:10px">Descuento en $ <small class="muted">(opcional, para redondear: 10.000, 20.000…)</small><input name="discount" type="number" inputmode="numeric" min="0" step="any" placeholder="0"></label>
        ${agreedOn() ? '<label class="qr-field" style="margin-top:10px">Precio final acordado <small class="muted">(opcional: reemplaza al precio de tarifa)</small><input name="agreed" type="number" inputmode="decimal" min="0" step="any"></label>' : ''}
        ${choferesMode() ? '' : surchargeChecks()}
      </section>
      <section>
        <h2>¿Quién lo alquila?</h2>
        <div style="display:flex;flex-direction:column;gap:8px">
          ${settingOn('customer_search') ? '<label class="qr-field">Buscar cliente existente<input type="search" id="qr-find" autocomplete="off" placeholder="Nombre o documento" aria-controls="qr-found"></label><div class="cars" id="qr-found" role="status"></div>' : ''}
          <label class="qr-field">Documento (${state.settings.country === 'AR' ? 'DNI, pasaporte o CUIT' : 'cédula, pasaporte o RUC'})${proOn() ? ' <span class="req">*</span>' : ''}<input name="doc" autocomplete="off" maxlength="40" aria-describedby="err-doc qr-known"></label>
          <p class="field-error hidden" data-err="doc" id="err-doc"></p>
          <p class="muted hidden" id="qr-known" role="status"></p>
          <label class="qr-field">Nombre y apellido <span class="req">*</span><input name="name" autocomplete="off" required aria-describedby="err-name"></label>
          <p class="field-error hidden" data-err="name" id="err-name"></p>
          <label class="qr-field">WhatsApp (con código de país)<input name="phone" type="tel" inputmode="tel" placeholder="${esc(phoneHint())}" aria-describedby="err-phone"></label>
          <p class="field-error hidden" data-err="phone" id="err-phone"></p>
        </div>
      </section>
      <div class="qr-total">
        <div class="sum"><span class="muted" id="qr-what">Elegí un auto</span><b id="qr-sum"></b></div>
        <button class="btn ok big" type="submit" data-send="1">${WA_ICON}Guardar y mandar por WhatsApp</button>
        <button class="btn link" type="submit">Guardar sin mandar</button>
        ${settingOn('quote_pdf') ? '<button class="btn" type="button" id="qr-quote">Cotización en PDF</button>' : ''}
      </div>
    </form>`;
  const form = $('#qr', view);
  formOpenedAt = Date.now();
  // Las tarifas del turno elegido. De día, sin elegir, vale la del auto; de noche hay que elegirla: la del auto es la de día.
  const paintTariffs = () => {
    if (!shifts) return;
    const list = state.categories.filter((c) => c.active && (!shift || isNightTariff(c) === (shift === 'noche')));
    form.tariff.innerHTML = `<option value="">${shift === 'noche' ? 'Elegí la tarifa de noche' : 'La del auto'}</option>${list.map((c) => `<option value="${c.id}">${esc(c.code)} · ${money(c.daily_rate)}${c.weekend_rate > 0 ? ` (${weekendText(c)})` : ''}</option>`).join('')}`;
  };
  if (shifts) form.shift.value = shift;
  paintTariffs();
  const noTariff = () => shift === 'noche' && !form.tariff.value;
  const tariff = () => shifts && state.categories.find((x) => x.id === Number(form.tariff.value));
  // Pedido de Fede (21/12): con las tarifas "opción 2" el chofer tiene un día libre por semana, que se elige al hacer la reserva.
  const restOn = () => !!tariff() && isRestTariff(tariff());
  const terms = () => {
    const c = tariff();
    return termsOf({ shift, ...(c ? { day_rate: c.daily_rate, weekend_rate: c.weekend_rate, weekend_from: c.weekend_from } : {}), rest_weekday: restOn() ? form.rest_weekday.value : '' });
  };
  const set = () => {
    form.from.value = localISO(from);
    form.to.value = localISO(to);
    const days = Math.round((to - from) / 86400000);
    $$('.chip', form).forEach((c) => c.classList.toggle('on', Number(c.dataset.days) === days));
    $('#qr-past', form).classList.toggle('hidden', !isPast(from));
  };
  // Los errores aparecen todos juntos, cada uno debajo de su campo.
  const showErr = (k, msg) => {
    const p = $(`[data-err="${k}"]`, form);
    p.textContent = msg || '';
    p.classList.toggle('hidden', !msg);
    const input = k === 'car' ? null : form[k];
    if (input) input.setAttribute('aria-invalid', msg ? 'true' : 'false');
  };
  // "Más opciones" lleva lo ya cargado al formulario completo.
  $('[data-more]', form).addEventListener('click', (e) => {
    e.preventDefault();
    const q = new URLSearchParams({ desde: localISO(from), hasta: localISO(to), lugar: form.place.value });
    if (sel.vehicle && !byCat) q.set('vehiculo', sel.vehicle);
    if (form.name.value.trim()) q.set('nombre', form.name.value.trim());
    if (form.phone.value.trim()) q.set('tel', form.phone.value.trim());
    if (form.doc.value.trim()) q.set('doc', form.doc.value.trim());
    if (shifts) q.set('turno', shift);
    if (shifts && form.tariff.value) q.set('tarifa', form.tariff.value);
    location.hash = `#/reservas/completa?${q}`;
  });
  const days = () => Math.max(1, Math.round((to - from) / 86400000));
  const discount = () => Math.max(0, Number(form.discount.value) || 0);
  const agreed = () => (form.agreed && form.agreed.value !== '' ? Math.max(0, Number(form.agreed.value) || 0) : null);
  const summary = () => {
    const c = cars.find((x) => x.id === sel.vehicle);
    $('#qr-what', form).textContent = c ? `${days()} ${days() === 1 ? L('día', 'day') : L('días', 'days')} · ${[c.brand, c.model].filter(Boolean).join(' ') || c.plate}` : 'Elegí un auto';
    const ins = form.insurance && insurances().find((x) => x.id === Number(form.insurance.value));
    const recs = pickedSurcharges(form).reduce((a, e) => a + insurancePrice(state.extras.find((x) => x.id === e.extra_id), days()), 0);
    const gross = c ? c.quote.total + (sel.hotel ? hotelFee() : 0) + (ins ? insurancePrice(ins, days()) : 0) + recs : 0;
    // El descuento se resta antes del impuesto (como lo calcula el sistema): si el precio no lo incluye, el total baja un poco más.
    const off = c ? Math.min(gross, discount() * (c.quote.tax_included || !c.quote.tax_rate ? 1 : 1 + c.quote.tax_rate / 100)) : 0;
    $('#qr-sum', form).textContent = c && (agreed() !== null || !noTariff()) ? money(agreed() !== null ? agreed() : gross - off) : '';
    // En el celular el resumen queda fijo abajo recién cuando hay auto elegido: antes ocupaba un tercio de la pantalla.
    $('.qr-total', form).classList.toggle('ready', Boolean(c));
  };
  const paint = () => {
    const box = $('#qr-cars', form);
    if (sel.vehicle && !cars.some((c) => c.id === sel.vehicle)) {
      // El auto elegido no está libre en las fechas nuevas: se avisa en vez de borrarlo en silencio.
      sel.vehicle = null;
      toast('El auto que habías elegido no está libre en esas fechas. Elegí otro.', true);
    }
    box.innerHTML = cars.length
      ? cars
          .map(
            (c) => `<button type="button" class="car${c.id === sel.vehicle ? ' on' : ''}" data-car="${c.id}" aria-pressed="${c.id === sel.vehicle}">
              <span><b>${esc([c.brand, c.model].filter(Boolean).join(' ') || c.plate)}</b><small>${byCat ? plural(c.free, 'libre', 'libres') : `${esc(c.category_name)} · ${esc(c.plate)}`}</small></span>
              <span class="price">${noTariff() ? '<small class="muted">Elegí la tarifa</small>' : `${money(tariff() ? tariff().daily_rate : Math.round(c.quote.total / Math.max(1, c.quote.days)))} <small class="muted">/día</small>`}</span>
            </button>`,
          )
          .join('')
      : `<p class="hoy-empty">${settingOn('fleet_by_branch') ? 'No hay autos libres en tu sucursal para esas fechas.' : 'No hay autos libres en esas fechas.'}</p>`;
    summary();
  };
  // Autos libres: cada categoría con lugar, y dentro de ella los autos sin otra reserva en esas fechas.
  const load = async () => {
    if (!(to > from)) {
      cars = [];
      $('#qr-cars', form).innerHTML = '<p class="error">La devolución tiene que ser después del retiro.</p>';
      return summary();
    }
    const q = `${new URLSearchParams({ pickup_at: localISO(from), return_at: localISO(to), ...terms() })}`;
    const cats = (await GET(`/availability?${q}`)).filter((c) => c.available > 0);
    if (byCat) cars = cats.map((c) => ({ id: c.id, category_id: c.id, brand: c.name, free: c.available, quote: c.quote }));
    else {
      const lists = await Promise.all(cats.map((c) => GET(`/available-vehicles?${q}&category_id=${c.id}`)));
      cars = lists.flatMap((vs, i) => vs.map((v) => ({ ...v, category_name: cats[i].name, quote: cats[i].quote })));
    }
    paint();
  };
  form.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-days]');
    if (chip) {
      fitShift(Number(chip.dataset.days));
      set();
      load();
    }
    const c = e.target.closest('[data-car]');
    if (c) {
      sel.vehicle = Number(c.dataset.car);
      showErr('car');
      paint();
    }
  });
  // El cliente se reconoce por el documento: si ya está cargado se usa ese, con su nombre y su WhatsApp.
  let known = null;
  let knownKey = '';
  let looking = Promise.resolve();
  const setKnown = (c) => {
    // Al cambiar el documento por el de otro, no quedan el nombre y el WhatsApp del cliente anterior.
    if (known && !c) form.name.value = form.phone.value = '';
    known = c;
    $('#qr-known', form).textContent = c ? `✔ Ya es cliente: ${c.full_name}` : '';
    $('#qr-known', form).classList.toggle('hidden', !c);
    form.name.readOnly = Boolean(c);
    if (!c) return;
    form.name.value = c.full_name;
    form.phone.value = c.phone || form.phone.value;
    showErr('name');
  };
  const lookup = () => {
    const key = docKey(form.doc.value);
    if (key === knownKey) return looking;
    knownKey = key;
    return (looking = customerByDoc(form.doc.value).then((c) => {
      if (key !== knownKey) return; // ya se escribió otro documento
      // Elegido en el buscador y sin documento cargado: el que se escribe ahora es el suyo, salvo que sea de otro cliente.
      if (!c && key && known && !known.doc_number) return;
      setKnown(c);
    }));
  };
  // Desde Asignaciones o Choferes llega el chofer elegido (?cliente=ID).
  if (pre.get('cliente'))
    GET(`/customers/${Number(pre.get('cliente'))}`)
      .then((c) => {
        form.doc.value = c.doc_number || '';
        knownKey = docKey(form.doc.value);
        setKnown(c);
      })
      .catch(() => {});
  // Ajuste customer_search: buscar al cliente ya cargado por nombre o documento, sin pasar por "Más opciones".
  const find = $('#qr-find', form);
  if (find) {
    const box = $('#qr-found', form);
    let rows = [];
    let t;
    find.addEventListener('input', () => {
      clearTimeout(t);
      const q = find.value.trim();
      if (q.length < 2) return (box.innerHTML = '');
      t = setTimeout(async () => {
        const got = (await GET(`/customers?by=full_name,doc_number&q=${encodeURIComponent(q)}`).catch(() => [])).slice(0, 8);
        if (q !== find.value.trim()) return; // ya se escribió otra cosa
        rows = got;
        box.innerHTML = rows.length
          ? rows.map((c) => `<button type="button" class="car" data-pick="${c.id}"><span><b>${esc(c.full_name)}</b><small>${esc([c.doc_number, c.phone].filter(Boolean).join(' · '))}</small></span></button>`).join('')
          : '<p class="muted">No está cargado. Completá sus datos acá abajo.</p>';
      }, 250);
    });
    find.addEventListener('keydown', (e) => e.key === 'Enter' && e.preventDefault());
    box.addEventListener('click', (e) => {
      const b = e.target.closest('[data-pick]');
      const c = b && rows.find((x) => x.id === Number(b.dataset.pick));
      if (!c) return;
      form.doc.value = c.doc_number || '';
      form.phone.value = c.phone || '';
      knownKey = docKey(form.doc.value);
      looking = Promise.resolve();
      setKnown(c);
      showErr('doc');
      showErr('phone');
      find.value = box.innerHTML = '';
    });
  }
  $('#qr-quote', form)?.addEventListener('click', async () => {
    const c = cars.find((x) => x.id === sel.vehicle);
    showErr('car', c ? '' : 'Elegí un auto de la lista.');
    if (!c) return $('[data-err="car"]', form).scrollIntoView({ block: 'center', behavior: 'smooth' });
    await lookup();
    const branch = sel.hotel ? (form.branch ? Number(form.branch.value) : branches[0] && branches[0].id) : Number(form.place.value);
    const fee = sel.hotel && state.extras.find((x) => String(x.code).toUpperCase() === 'HOTEL' && x.active && x.price > 0);
    const q = await run(() =>
      POST('/quote', {
        customer_id: known ? known.id : undefined,
        category_id: c.category_id,
        vehicle_id: byCat ? null : c.id,
        pickup_branch_id: branch || null,
        return_branch_id: branch || null,
        pickup_at: localISO(from),
        return_at: localISO(to),
        extras: [...(form.insurance ? [{ extra_id: Number(form.insurance.value), quantity: 1 }] : []), ...pickedSurcharges(form), ...(fee ? [{ extra_id: fee.id, quantity: 1 }] : [])],
        discount_amount: discount(),
        ...terms(),
      }),
    );
    const total = agreed() !== null ? agreed() : q.total;
    sendQuote({
      customer_name: form.name.value.trim(),
      customer_phone: form.phone.value.trim(),
      customer_email: known ? known.email : '',
      car: [c.brand, c.model].filter(Boolean).join(' ') || c.category_name,
      place: form.place.selectedOptions[0].text,
      pickup_at: localISO(from),
      return_at: localISO(to),
      days: q.days,
      total,
      pricing: agreed() !== null ? { ...q, source: 'acordado', calculated_total: q.total, total } : q,
    });
  });
  const setShift = (v) => {
    const n = days();
    shift = v;
    fitShift(n);
    paintTariffs();
    showErr('tariff');
  };
  form.addEventListener('input', (e) => ['discount', 'agreed'].includes(e.target.name) && summary());
  form.addEventListener('change', (e) => {
    if (e.target.name === 'insurance' || e.target.dataset.rec) return summary();
    // El WhatsApp se revisa al salir del campo: así el voucher no se manda a un número mal cargado.
    if (e.target.name === 'phone') return showErr('phone', validPhone(e.target.value.trim()) ? '' : phoneError());
    if (e.target.name === 'name') return showErr('name', e.target.value.trim() ? '' : 'Escribí el nombre y apellido del cliente.');
    if (e.target.name === 'doc') {
      showErr('doc');
      return lookup();
    }
    // "Hotel" en el lugar de entrega abre el formulario del hotel ahí mismo.
    if (e.target.name === 'place') {
      sel.hotel = e.target.value === 'hotel';
      $('#qr-hotel', form).classList.toggle('hidden', !sel.hotel);
      if (sel.hotel) form.h_name.focus();
      summary(); // el total suma (o saca) el costo del hotel
      return;
    }
    if (e.target.name === 'shift') {
      setShift(e.target.value);
      $('[data-rest]', form).classList.add('hidden');
      set();
      return load();
    }
    if (e.target.name === 'tariff') {
      showErr('tariff');
      $('[data-rest]', form).classList.toggle('hidden', !restOn());
      return load();
    }
    if (e.target.name === 'rest_weekday') {
      showErr('rest');
      return load();
    }
    if (e.target.name !== 'from' && e.target.name !== 'to') return;
    const f = new Date(form.from.value);
    const t = new Date(form.to.value);
    if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) return;
    // Si cambia la salida, la vuelta se corre igual: se mantienen los días elegidos.
    if (e.target.name === 'from') to = shift ? new Date(f.getTime() + (to - from)) : addDays(f, days());
    else to = t;
    from = f;
    // Una salida a la hora del otro turno cambia el turno: de 13:00 a 3:59 es noche.
    const other = f.getHours() >= 13 || f.getHours() < 4 ? 'noche' : 'manana';
    if (shift && e.target.name === 'from' && shift !== other) {
      setShift(other);
      form.shift.value = other;
    }
    set();
    load();
  });
  let created = null; // cliente cargado en un intento que no llegó a reservar: al reintentar se usa ese
  onSubmitOnce(form, async (e) => {
    const send = Boolean(e.submitter && e.submitter.dataset.send);
    await lookup();
    const c = cars.find((x) => x.id === sel.vehicle);
    const name = form.name.value.trim();
    const phone = form.phone.value.trim();
    const doc = form.doc.value.trim();
    // Con las funciones en prueba no se guarda sin documento: es lo que identifica al cliente.
    const docOk = Boolean(docKey(doc)) || !proOn();
    showErr('doc', docOk ? '' : 'Escribí el documento del cliente.');
    const tariffOk = !noTariff() || agreed() !== null;
    if (shifts) showErr('tariff', tariffOk ? '' : 'Elegí la tarifa de noche.');
    const restOk = !(shifts && restOn() && form.rest_weekday.value === '');
    if (shifts) showErr('rest', restOk ? '' : 'Elegí el día libre del chofer.');
    showErr('car', c ? '' : 'Elegí un auto de la lista.');
    showErr('name', name ? '' : 'Escribí el nombre y apellido del cliente.');
    showErr('phone', validPhone(phone) ? '' : phoneError());
    if (!c || !name || !validPhone(phone) || !docOk || !tariffOk || !restOk) {
      $('.field-error:not(.hidden)', form)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    if (isPast(from) && !(await confirmModal({ title: 'El retiro es en el pasado', text: `La reserva se retira el ${fmtDT(localISO(from))}, que ya pasó. ¿La guardás igual (por ejemplo, para cargar un alquiler que ya empezó)?`, ok: 'Guardar igual' }))) return;
    // Sin documento, si ya existe un cliente con ese WhatsApp se usa ese (así no se duplica).
    const digits = phone.replace(/\D/g, '');
    let customer = known;
    if (!customer && !created && !docKey(doc) && digits.length >= 6) {
      const found = await GET(`/customers?q=${encodeURIComponent(digits.slice(-6))}`).catch(() => []);
      customer = found.find((x) => String(x.phone || '').replace(/\D/g, '') === digits) || null;
    }
    const r = await run(async () => {
      if (!customer) customer = created = created ? await PUT(`/customers/${created.id}`, { full_name: name, phone, doc_number: doc || null }) : await POST('/customers', { full_name: name, phone, doc_number: doc || undefined });
      // El WhatsApp es un dato de contacto: si cambió, se actualiza en el cliente de siempre.
      else if (known && ((phone && phone !== (known.phone || '')) || (doc && !known.doc_number))) await PUT(`/customers/${known.id}`, { ...(phone ? { phone } : {}), ...(known.doc_number ? {} : { doc_number: doc }) });
      // Sucursal: la elegida como lugar de entrega; con hotel, de la que sale el auto (o la única).
      const branch = sel.hotel ? (form.branch ? Number(form.branch.value) : branches[0] && branches[0].id) : Number(form.place.value);
      return POST('/reservations', {
        customer_id: customer.id,
        category_id: c.category_id,
        vehicle_id: byCat ? null : c.id,
        pickup_branch_id: branch || null,
        return_branch_id: branch || null,
        pickup_at: localISO(from),
        return_at: localISO(to),
        status: 'confirmada',
        hotel: sel.hotel ? { ...hotelFrom(form), deliver: true, return: form.h_return.checked } : undefined,
        extras: [...(form.insurance ? [{ extra_id: Number(form.insurance.value), quantity: 1 }] : []), ...pickedSurcharges(form)],
        ...(form.insurance_agent_id && !form.insurance_agent_id.disabled ? { insurance_agent_id: form.insurance_agent_id.value || null } : {}),
        discount_amount: discount(),
        price_override: agreed() !== null ? agreed() : undefined,
        ...terms(),
      });
    }, 'Reserva guardada');
    // Hotel sin datos: primero la reserva, donde está el botón para pedírselos al cliente.
    // Sin mandar: al calendario, con la reserva nueva resaltada (el calendario arranca el día antes de la salida).
    if (!send) planningFrom = addDays(new Date(from.getFullYear(), from.getMonth(), from.getDate()), -1);
    location.hash = r.hotel_missing ? `#/reservas/${r.id}` : send ? `#/reservas/${r.id}?accion=voucher` : `#/planning?r=${r.id}`;
    return true;
  });
  set();
  await load();
}, 'nueva');

/* ============================================================
   Más: todo lo que no se usa todos los días
   ============================================================ */
on(/^\/mas$/, async (view) => {
  const tile = (href, title, sub, icon, tone = '', attrs = '') =>
    `<a href="${href}"${attrs}><i class="ic ${tone}" aria-hidden="true">${icon}</i><div><b>${title}</b><span>${sub}</span></div></a>`;
  const admin = isAdmin();
  view.innerHTML = `
    <div class="page-head"><h1>Más</h1></div>
    ${isAux() ? '' : `${admin || isContable() ? `<div class="mas-group">Información</div><div class="mas">${tile('#/estadisticas', 'Estadísticas', 'Qué autos se piden más, categorías, seguros, ingresos, daños y taller', ICON.chart, 'green')}</div>` : ''}
    <div class="mas-group">Reservas y clientes</div>
    <div class="mas">
      ${tile('#/reservas', 'Todas las reservas', 'Buscar, filtrar y ver las anteriores', ICON.list)}
      ${tile('#/alquileres', 'Alquileres activos', 'Los autos que están en la calle, con planilla para Excel', ICON.list, 'green')}
      ${tile('#/caja', 'Caja diaria', 'Los cobros del día o entre dos fechas, por cuenta, con su PDF', ICON.money, 'green')}
      ${seesReceivables() ? tile('#/cobrar', 'Cuentas por cobrar', 'Los contratos con saldo sin cobrar, con planilla para Excel y PDF', ICON.money, 'green') : ''}
      ${invoiceNaming() && (admin || !settingOn('billing_admin')) ? tile('#/facturas', 'Facturas del mes', 'Los contratos con el auto ya devuelto, con su total, lo cobrado y el saldo', ICON.list, 'green') : ''}
      ${isContable() ? '' : tile('#/reservas/completa', 'Reserva con más opciones', 'Adicionales, descuento, vuelo, otro lugar de devolución', ICON.plus)}
      ${tile('#/clientes', 'Clientes', 'Datos, licencia y sus reservas', ICON.user)}
      ${tile('#/flota?estado=mantenimiento', 'Taller', 'Autos en el taller: mandar, sacar y su historial', ICON.wrench, 'warm')}
      ${tile('#/gastos', 'Gastos de los autos', 'Peajes, combustible, lavado, repuestos: se cargan sin mandar el auto al taller', ICON.money, 'warm')}
    </div>
    <div class="mas-group">Para explicar Floty</div>
    <div class="mas">
      ${tile('#/guia', 'Cómo funciona Floty', 'El recorrido de cinco pasos, otra vez', ICON.help, 'green')}
      ${tile('/como-funciona', 'Hoja para mostrar Floty', 'Una página para imprimir o mandar', ICON.doc, 'green')}
    </div>
    <div class="mas-group">Ajustes</div>
    <div class="mas">
      ${tile('#/tarifas', 'Precios y lugares', 'Categorías, tarifas, temporadas, adicionales y lugares', ICON.tag)}
      ${admin ? tile('#/config', 'Empresa y contrato', 'Datos de la empresa, contrato, cancelaciones y factura', ICON.building) : ''}
      ${admin ? tile('#/usuarios', 'Usuarios', 'Quién entra al sistema y qué hizo', ICON.users) : ''}
      ${admin && !choferesMode() ? tile('#/cotizador', 'Página web: formulario', 'Que las cotizaciones de tu página entren solas', ICON.globe) : ''}
      ${admin && !choferesMode() ? tile('#/asistente', 'Link de reservas (opcional)', '¿No tenés reservas por internet? Un link para Instagram y WhatsApp', ICON.link) : ''}
      ${admin ? tile('#/importar', 'Pasar datos de una planilla', 'Autos, clientes y reservas desde Excel o Drive', ICON.sheet) : ''}
    </div>`}
    <div class="mas-group">Tu cuenta</div>
    <div class="mas">
      ${state.user.platform_admin ? tile('#/empresas', 'Panel de Floty', 'Agencias y sus direcciones (solo vos lo ves)', ICON.panel, 'gray') : ''}
      ${tile('#/mas', 'Cambiar contraseña', esc(state.user.email || ''), ICON.lock, 'gray', ' data-act="pw"')}
      ${tile('#/mas', 'Salir', 'Cerrar la sesión en este dispositivo', ICON.out, 'gray', ' data-act="logout" class="out"')}
    </div>
    ${
      // Sólo en la demo del navegador (scripts/demo/runtime.js define __demoReset).
      window.__demoReset
        ? `<div class="mas-group">Demo</div><div class="mas">${tile('#/mas', 'Reiniciar datos', 'Esta demo guarda los datos solo en este navegador. Vuelve a los datos de ejemplo.', ICON.reset, 'warm', ' id="demo-reset"')}</div>`
        : ''
    }`;
  $('#demo-reset', view)?.addEventListener('click', (e) => {
    e.preventDefault();
    window.__demoReset();
  });
  // Los mismos botones de la barra de la compu (en el celular esa barra no los muestra).
  $$('[data-act]', view).forEach((a) =>
    a.addEventListener('click', (e) => {
      e.preventDefault();
      $(a.dataset.act === 'pw' ? '#change-pw' : '#logout').click();
    }),
  );
}, 'mas');

function breakdownHtml(q) {
  const row = (l, v, cls = '') => `<tr class="${cls}"><td>${l}</td><td class="right">${v}</td></tr>`;
  const name = esc(q.category ? q.category.name : '');
  // Los días con tarifa de feriado van en su renglón: así la cuenta cierra (2 días × 40 + 1 feriado × 42,80).
  const h = q.holiday;
  const normal = h ? q.days - h.dates.length : q.days;
  // Hasta 3 fechas se nombran (28/11); una temporada entera, no.
  const when = h && h.dates.length <= 3 ? ` (${h.dates.map((d) => `${Number(d.slice(8))}/${Number(d.slice(5, 7))}`).join(', ')})` : '';
  return `<table class="breakdown"><tbody>
    ${normal > 0 ? row(`${name} · ${baseLabel(q, normal)}`, money(h ? q.base - h.amount : q.base)) : ''}
    ${h ? row(`${normal > 0 ? '' : `${name} · `}${h.dates.length > 3 ? 'Feriados y temporada' : h.dates.length > 1 ? 'Feriados' : 'Feriado'}${when} · ${plural(h.dates.length, 'día', 'días')} × ${money(h.rate)}`, money(h.amount)) : ''}
    ${q.season_extra ? row('Recargo de temporada', money(q.season_extra)) : ''}
    ${q.promo_discount ? row(`Promoción: ${esc(q.promo.name)}`, '−' + money(q.promo_discount)) : ''}
    ${q.dynamic_extra ? row(`Recargo por alta demanda ${q.dynamic_pct}%`, money(q.dynamic_extra)) : ''}
    ${(q.extras || []).map((x) => row(`${esc(x.name)}${x.quantity > 1 ? ` ×${x.quantity}` : ''}`, money(x.amount))).join('')}
    ${q.one_way_fee ? row('Devolución en otra sucursal', money(q.one_way_fee)) : ''}
    ${q.young_driver_fee ? row(`Conductor menor de ${esc(q.young_driver_age)} años`, money(q.young_driver_fee)) : ''}
    ${q.after_hours_fee ? row('Fuera de hora', money(q.after_hours_fee)) : ''}
    ${q.no_deposit_fee ? row('Sin depósito', money(q.no_deposit_fee)) : ''}
    ${(q.branch_fees || []).map((b) => row(`Recargo ${esc(b.name)}`, money(b.amount))).join('')}
    ${q.extra_hours_fee ? row(`Horas adicionales (${esc(q.extra_hours)})`, money(q.extra_hours_fee)) : ''}
    ${q.discount ? row(`Descuento${q.discount_pct ? ` ${q.discount_pct}%` : ''}`, '−' + money(q.discount)) : ''}
    ${q.tax_rate ? row(`${esc(taxName())} ${q.tax_rate}% ${q.tax_included ? '(incluido)' : ''}`, money(q.tax)) : ''}
    ${q.calculated_total !== undefined ? row('<span class="muted">Precio según tarifas del sistema</span>', `<span class="muted">${money(q.calculated_total)}</span>`) : ''}
    ${row(q.source === 'acordado' ? 'Total (precio acordado)' : q.calculated_total !== undefined ? `Total (precio del ${STATUS_LABEL[q.source] || q.source})` : 'Total', money(q.total), 'total')}
    </tbody></table>
    <p class="muted">Garantía: ${money(q.deposit)}${q.km_included ? ` · Km incluidos: ${q.km_included}` : ' · Km libres'}${q.periods ? ` · Se cobra por adelantado y se renueva cada ${periodWord(1)}` : ''}</p>`;
}

/* ============================================================
   Reserva: detalle y operación (entrega, devolución, pagos)
   ============================================================ */
on(/^\/reservas\/(\d+)(?:\?accion=(\w+))?$/, async (view, id, accion) => {
  const r = await GET(`/reservations/${id}`);
  const c = r.contract;
  const canEdit = ['pendiente', 'confirmada'].includes(r.status);
  // Arriba sólo el próximo paso; lo que se usa poco va en "Más acciones".
  const actions = [];
  const more = [];
  if (r.status === 'pendiente') actions.push(`<button class="btn primary" data-act="confirm">${ICON.check}Confirmar</button>`);
  if (canEdit) {
    actions.push(`<button class="btn ${r.status === 'confirmada' ? 'ok' : ''}" data-act="checkout">${ICON.key}Entregar vehículo</button>`);
    more.push(`<button data-act="assign">${r.vehicle_id ? 'Cambiar de auto o intercambiar' : 'Asignar vehículo'}</button>`);
    more.push('<button data-act="edit">Modificar fechas o datos</button>');
  }
  if (r.status === 'en_curso' && !r.periods.length) more.push('<button data-act="extend">Extender el alquiler</button>');
  if (r.status === 'en_curso' && r.contract && !r.contract.received_at) more.push('<button data-act="changeCar">Cambiar de auto</button>');
  if (r.status === 'en_curso') more.push('<button data-act="places">Cambiar lugar de retiro o devolución</button>');
  if (r.status === 'en_curso' && !choferesMode()) more.push('<button data-act="fine">Sumar un cargo o recargo</button>');
  if (partiesOn() && ['pendiente', 'confirmada', 'en_curso'].includes(r.status)) more.push('<button data-act="parties">Titular y conductores adicionales</button>');
  const hotelOpen = ['pendiente', 'confirmada', 'en_curso'].includes(r.status);
  if (hotelOpen && !r.hotel && !choferesMode()) more.push('<button data-act="hotel">Entregar o retirar en un hotel</button>');
  // Ajuste quick_return: el auto puede volver ahora y la inspección (km, combustible, fotos) completarse después.
  const received = r.contract && r.contract.received_at;
  if (r.status === 'en_curso') actions.push(`<button class="btn ok" data-act="checkin">${ICON.in}${received ? 'Completar la inspección' : 'Registrar devolución'}</button>`);
  if (r.status === 'en_curso' && r.shift && choferesMode()) actions.push(`<button class="btn" data-act="shiftChange">${ICON.in}Finalizar turno</button>`);
  if (r.status === 'en_curso' && settingOn('quick_return') && !received && !r.periods.length) actions.push('<button class="btn" data-act="receive">Recibir sin inspección</button>');
  // La pre-entrega es sólo para la entrega no presencial (o si ya se hizo una).
  if (!choferesMode() && r.status === 'confirmada' && (r.express || (r.signature && r.signature.pre_delivery))) {
    actions.push(`<button class="btn" data-act="preDelivery">${ICON.key}${r.signature && r.signature.pre_delivery ? 'Cambiar la pre-entrega' : 'Pre-entrega'}</button>`);
    if (r.signature && r.signature.pre_delivery) actions.push(`<button class="btn" data-act="express">${ICON.send}Mandar link de firma</button>`);
  }
  if (!choferesMode() && r.status === 'en_curso') actions.push(`<button class="btn" data-act="returnPhotos">${ICON.send}Fotos de la devolución</button>`);
  // Saldo a cobrar a la vista, con el importe: un toque abre el cobro ya completado.
  if (['confirmada', 'en_curso', 'finalizada'].includes(r.status) && r.balance.pending > 0)
    actions.push(`<button class="btn ${r.status === 'finalizada' ? 'primary' : ''}" data-act="pay">${ICON.money}Cobrar${r.balance.due_today > 0 ? ` ${money(r.balance.due_today)}` : ''}</button>`);
  if ((state.settings.payment_link_url || state.settings.pay_gateway) && ['pendiente', 'confirmada'].includes(r.status) && r.balance.pending > 0) actions.push(`<button class="btn" data-act="payLink">${ICON.send}Mandar link de pago</button>`);
  if (['pendiente', 'confirmada'].includes(r.status) && !choferesMode()) more.push('<button data-act="docsLink">Pedirle datos y fotos del carnet</button>');
  if (depositLinkDue(r)) r.balance.pending > 0 ? more.push('<button data-act="depositLink">Mandar link de garantía</button>') : actions.push(`<button class="btn primary" data-act="depositLink">${ICON.send}Mandar link de garantía</button>`);
  if (['cancelada', 'no_show'].includes(r.status)) actions.push('<button class="btn" data-act="reopen">Reabrir</button>');
  if (r.status === 'finalizada' && r.contract && r.contract.in_at && isAdmin()) more.push('<button data-act="undoReturn">Deshacer la devolución</button>');
  if (!['cancelada', 'no_show'].includes(r.status)) {
    actions.push(`<button class="btn" data-act="docs">${ICON.doc}Documentación</button>`);
    if (r.status !== 'finalizada' && !choferesMode()) actions.push(`<button class="btn" data-act="voucher">${ICON.send}Enviar voucher</button>`);
    actions.push(`<button class="btn" data-act="pdf">${ICON.doc}Contrato PDF</button>`);
    more.push('<button data-act="print">Imprimir contrato</button>');
  }
  const invoiced = (r.invoices || []).some((i) => i.status === 'emitida');
  if (state.settings.invoice_provider && ['confirmada', 'en_curso', 'finalizada'].includes(r.status) && !invoiced) more.unshift('<button data-act="invoice">Facturar (prueba)</button>');
  if (canEdit) {
    // Recién cuando pasó la hora de retiro (antes de eso, es una cancelación).
    if (!choferesMode() && new Date(String(r.pickup_at).replace(' ', 'T')) <= new Date()) more.push('<button class="danger" data-act="noshow">El cliente no se presentó</button>');
    more.push('<button class="danger" data-act="cancel">Cancelar reserva</button>');
  }
  if (more.length) actions.push(`<details class="menu"><summary class="btn">Más acciones</summary><div class="menu-list">${more.join('')}</div></details>`);

  view.innerHTML = `
    <div class="page-head">
      <div><h1>${settingOn('title_by_stage') ? stageTitle(r) : `${String(state.settings.public_branding) === '1' ? '<small class="muted" style="font-size:.55em;font-weight:600;display:block">N.º de reserva</small>' : ''}${esc(r.code)}`} ${badge(r.status)}${sourceBadge(r.source)}</h1>
      ${r.external_id ? `<small class="muted">Id en cotizador: ${esc(r.external_id)}</small>` : ''}</div>
      <div class="actions no-print">${actions.join('')}</div>
    </div>
    ${r.status === 'en_curso' && received ? `<div class="notice warn no-print"><b>Auto recibido el ${fmtDT(received)}: falta la inspección.</b> El auto ya quedó libre para otro contrato. Este sigue abierto hasta cargar el km, el combustible y las fotos con "Completar la inspección".</div>` : ''}
    <div class="detail">
      <div class="col">
      <div class="card">
        <h2>Datos de la reserva</h2>
        <dl class="info">
          <dt>Cliente</dt><dd><b>${esc(r.customer_name)}</b>${r.customer_id ? ' <button class="btn small no-print" type="button" data-edit-customer style="margin-left:6px">Editar datos</button>' : ''}<br><small>${esc(r.customer_doc || '')} · ${esc(r.customer_phone || '')} · ${esc(r.customer_email || '')}</small>
            <br><button class="btn small no-print" type="button" data-docs style="margin-top:6px">Documentación</button>${!choferesMode() && ['pendiente', 'confirmada', 'en_curso'].includes(r.status) ? ' <button class="btn small no-print" type="button" data-act="addDriver" style="margin-top:6px">+ Conductor adicional</button>' : ''}</dd>
          <dt>Retiro</dt><dd>${fmtDT(r.pickup_at)} · ${esc(r.pickup_branch_name || '')}${r.express ? ' <span class="badge b-pendiente">Express</span>' : ''}</dd>
          <dt>Devolución</dt><dd>${fmtDT(r.return_at)} · ${esc(r.return_branch_name || '')}</dd>
          <dt>Categoría</dt><dd>${esc(r.category_code)} · ${esc(r.category_name)}</dd>
          <dt>Vehículo</dt><dd>${r.vehicle_plate ? `<b>${esc(r.vehicle_plate)}</b> ${esc(r.vehicle_brand)} ${esc(r.vehicle_model)}` : '<span class="badge b-pendiente">Sin asignar</span>'}</dd>
          ${
            choferesMode()
              ? ''
              : `<dt>Seguro</dt><dd>${resInsurance(r) ? `<b>${esc(resInsurance(r).name)}</b>${deductibleText(resInsurance(r))}` : '<span class="muted">Sin elegir</span>'}</dd>
          <dt>Adicionales</dt><dd>${resAddons(r).map((x) => esc(x.name)).join(', ') || '—'}</dd>`
          }
          ${r.flight ? `<dt>Vuelo</dt><dd>${esc(r.flight)}</dd>` : ''}
          <dt>Notas</dt><dd>${esc(r.notes || '—')}</dd>
          ${custNotesOn() && r.customer_notes ? `<dt>Notas del cliente</dt><dd>${esc(r.customer_notes)}</dd>` : ''}
          ${seesInternalNotes() && r.customer_internal_notes ? `<dt class="no-print">Nota interna</dt><dd class="no-print notes-box">${esc(r.customer_internal_notes)} <small class="muted">(no la ve el cliente)</small></dd>` : ''}
        </dl>
      </div>
      ${
        r.hotel
          ? `<div class="card hotel-card${r.hotel_missing ? ' missing' : ''}">
        <h2>${ICON.building} ${[r.hotel.deliver && 'Entrega', r.hotel.return && 'devolución'].filter(Boolean).join(' y ').replace(/^d/, 'D')} en hotel</h2>
        ${
          r.hotel_missing
            ? `<p class="hotel-warn">Faltan los datos del hotel. Completalos vos o pedíselos al cliente: le llega un link para completarlos desde el celular.</p>`
            : `<dl class="info">${HOTEL_FIELDS.filter(([k]) => r.hotel[k])
                .map(([k, label]) => `<dt>${label}</dt><dd>${esc(r.hotel[k])}</dd>`)
                .join('')}</dl>`
        }
        ${
          hotelOpen
            ? `<div class="actions no-print" style="margin-top:12px">
          <button class="btn${r.hotel_missing ? '' : ' small'}" type="button" data-act="hotel">${r.hotel_missing ? 'Completar yo' : 'Cambiar'}</button>
          ${r.customer_phone ? `<a class="btn${r.hotel_missing ? ' ok' : ' small'}" href="${esc(hotelAsk(r))}" target="_blank" rel="noopener">${WA_ICON}${r.hotel_missing ? 'Pedírselos por WhatsApp' : 'Mandarle el link'}</a>` : ''}
          <button class="btn small" type="button" data-hotel-copy>Copiar link</button>
        </div>`
            : ''
        }
      </div>`
          : ''
      }
      ${
        c
          ? `<div class="card"><h2>Contrato ${esc(c.number)}${c.in_at && !c.closed_at ? ' <span class="badge b-pendiente">Pendiente de cierre</span>' : ''}</h2>
        ${
          c.in_at && !c.closed_at
            ? `<div class="notice warn no-print">El auto ya volvió, pero el contrato quedó pendiente: <b>${esc(c.pending_note || 'sin motivo cargado')}</b>.${r.balance.pending > 0 ? ` Hay ${money(r.balance.pending)} sin cobrar${settingOn('receivables') && isAdmin() ? '.' : ': no se puede cerrar hasta resolverlo.'}` : ''}
                <div class="actions" style="margin-top:8px"><button class="btn small" data-act="fine">Sumar un cargo</button>${r.balance.pending > 0 ? (settingOn('receivables') && isAdmin() ? '<button class="btn small" data-act="closeDebt">Cerrar con saldo pendiente</button>' : '') : '<button class="btn small primary" data-act="closeContract">Cerrar contrato</button>'}</div></div>`
            : ''
        }
        <dl class="info">
          <dt>Salida</dt><dd>${fmtDT(c.out_at)} · ${c.out_km} km · combustible ${fuel(c.out_fuel)}</dd>
          ${c.out_notes ? `<dt>Obs. salida</dt><dd>${esc(c.out_notes)}</dd>` : ''}
          <dt>Devolución</dt><dd>${c.in_at ? `${fmtDT(c.in_at)} · ${c.in_km} km · combustible ${fuel(c.in_fuel)}` : '<span class="muted">Pendiente</span>'}</dd>
          ${c.in_notes ? `<dt>Obs. devolución</dt><dd>${esc(c.in_notes)}</dd>` : ''}
          ${panapassLine(c)}
          ${c.charges ? `<dt>Km recorridos</dt><dd>${num(c.charges.km_driven)}${c.charges.km_excess ? ` · <b class="warn-text">${num(c.charges.km_excess)} de más</b>` : ''}${c.charges.fuel_missing ? ` · <b class="warn-text">faltaron ${c.charges.fuel_missing}/8 de combustible</b>` : ''}</dd>` : ''}
        </dl>
        ${
          c.charges && c.charges.lines.length
            ? `<h3 style="margin-top:12px">Cargos adicionales</h3><table class="breakdown"><tbody>${c.charges.lines
                .map((l, i) => `<tr><td>${esc(l.concept)}</td><td class="right nowrap">${money(l.amount)}${settingOn('contract_fixes') && isAdmin() && !c.closed_at ? ` <button class="btn small no-print" type="button" data-fix-line="${i}">Editar</button> <button class="btn small danger no-print" type="button" data-drop-line="${i}">Quitar</button>` : ''}</td></tr>`)
                .join('')}<tr class="total"><td>Total final</td><td class="right">${money(c.final_total)}</td></tr></tbody></table>`
            : ''
        }</div>`
          : ''
      }
      ${
        r.holder || (r.drivers || []).length
          ? `<div class="card"><h2>Titular y conductores</h2><dl class="info">
          ${r.holder ? `<dt>Titular del contrato</dt><dd>${esc(r.holder.full_name)} · ${esc([r.holder.doc_type, r.holder.doc_number].filter(Boolean).join(' '))}</dd>` : ''}
          ${r.customer_no_drive ? '<dt>Cliente</dt><dd>No maneja: es el titular de la reserva</dd>' : ''}
          ${(r.drivers || []).map((x, i) => `<dt>${r.customer_no_drive ? 'Conductor' : 'Conductor adicional'} ${i + 1}</dt><dd>${esc(x.full_name)} · ${esc([x.doc_type, x.doc_number].filter(Boolean).join(' '))}${x.license_number ? ` · licencia ${esc(x.license_number)}` : ''}${x.birth_date ? ` · nació el ${fmtD(x.birth_date)}` : ''}</dd>`).join('')}
        </dl></div>`
          : ''
      }
      ${signatureCardHtml(r)}
      ${clientCardHtml(r)}
      ${rentalCardHtml(r)}
      ${invoicesCardHtml(r)}
      ${filesCardHtml(r)}
      </div>
      <div class="col">
      <div class="card"><h2>Precio</h2>${r.pricing ? breakdownHtml(r.pricing) : money(r.total)}${settingOn('contract_fixes') && r.status === 'en_curso' && !r.periods.length && !isContable() ? '<div class="actions no-print"><button class="btn small" type="button" data-act="rate">Corregir tarifa</button></div>' : ''}</div>
      <div class="card">
        <h2>Pagos</h2>
        <dl class="info">
          <dt>Total a cobrar</dt><dd><b>${money(r.balance.due)}</b></dd>
          <dt>Pagado</dt><dd>${money(r.balance.paid)}</dd>
          ${r.balance.due_today < r.balance.pending - 0.005 ? `<dt>Debe hasta hoy</dt><dd><b class="${r.balance.due_today > 0 ? 'error' : ''}">${money(r.balance.due_today)}</b></dd><dt>${r.source === 'cubre' ? 'Con los días que faltan' : 'Con lo que falta de la semana'}</dt><dd>${money(r.balance.pending)}</dd>` : `<dt>Saldo</dt><dd><b class="${r.balance.pending > 0 ? 'error' : ''}">${money(r.balance.pending)}</b></dd>`}
          <dt>Garantía retenida</dt><dd>${money(r.balance.deposit_held)} <small class="muted">(sugerida ${money(r.deposit)})</small></dd>
          ${r.balance.deposit_checkin > 0 ? `<dt>De eso, check-in</dt><dd>${money(r.balance.deposit_checkin)} <small class="muted">(tarjeta de crédito, no entra en la caja)</small></dd>` : ''}
        </dl>
        ${
          r.payments.length || (r.voided_payments || []).length
            ? `<div class="table-scroll"><table class="mini" style="margin-top:12px"><thead><tr><th>Fecha</th><th>Tipo</th><th>Medio</th><th class="right">Importe</th></tr></thead><tbody>${r.payments
                .map(
                  (p) =>
                    `<tr><td class="nowrap">${fmtDT(stampLocal(p.created_at)).slice(0, 5)} ${esc(stampLocal(p.created_at).slice(11, 16))}</td><td>${esc(PAYMENT_KINDS[p.kind] || p.kind)}${p.checkin === 1 ? ' · check-in' : ''}</td><td>${esc(p.method || '')} ${p.reference ? `<small class="muted">${esc(p.reference)}</small>` : ''}${p.notes ? `<br><small class="muted">${esc(p.notes)}</small>` : ''}</td><td class="right">${money(p.amount)}${canVoid(p) ? ` <button class="btn small no-print" type="button" data-void="${p.id}">Anular</button>` : ''}</td></tr>`,
                )
                .join('')}${(r.voided_payments || [])
                .map(
                  (p) =>
                    `<tr class="muted"><td class="nowrap">${fmtDT(stampLocal(p.created_at)).slice(0, 5)} ${esc(stampLocal(p.created_at).slice(11, 16))}</td><td><s>${esc(PAYMENT_KINDS[p.kind] || p.kind)}</s></td><td><s>${esc(p.method || '')}</s><br><small>Anulado${p.voided_by_name ? ` por ${esc(p.voided_by_name)}` : ''}: ${esc(p.reason || '')}</small></td><td class="right"><s>${money(p.amount)}</s></td></tr>`,
                )
                .join('')}</tbody></table></div>`
            : ''
        }
        <div class="actions no-print" style="margin-top:12px"><button class="btn" data-act="pay">+ Registrar pago / garantía</button>${payToolsOn() && r.balance.deposit_held - r.balance.deposit_checkin > 0 ? '<button class="btn" data-act="depositCharge">Descontar de la garantía</button>' : ''}</div>
      </div>
      <div class="card"><h2>Historial</h2>
        <ol class="timeline">${r.log
          .slice()
          .reverse()
          .map(
            (l) => `<li><div class="t-head"><b>${esc(LOG_LABEL[l.action] || l.action)}</b><small>${fmtDT(stampLocal(l.at))} · ${esc(l.user_name || 'sistema')}</small></div>${
              l.detail ? `<div class="t-detail">${esc(logDetail(l.detail))}</div>` : ''
            }</li>`,
          )
          .join('')}</ol>
      </div>
      </div>
    </div>
`;

  const reload = () => route();
  // Ajuste payment_tools: un administrador anula un movimiento de hoy mal cargado (los de otros días se corrigen con un movimiento contrario).
  $$('[data-void]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const p = r.payments.find((x) => x.id === Number(b.dataset.void));
      openModal(
        'Anular movimiento',
        `<p style="margin-top:0">${esc(PAYMENT_KINDS[p.kind] || p.kind)} · ${esc(p.method || '')} · <b>${money(p.amount)}</b>. Deja de contar en el saldo y en la caja, y queda a la vista como anulado.</p>` +
          formHtml([{ name: 'reason', label: 'Motivo de la anulación', required: true, full: true }], {}, 'Anular'),
        async (d) => {
          await POST(`/reservations/${r.id}/payments/${p.id}/void`, d);
          toast('Movimiento anulado');
          reload();
        },
      );
    }),
  );
  const handlers = {
    // Al confirmar se abre el envío del voucher, que es lo que sigue.
    confirm: () => run(() => POST(`/reservations/${r.id}/status`, { status: 'confirmada' }), 'Reserva confirmada').then(() => (location.hash = `#/reservas/${r.id}?accion=voucher`)),
    // Antes de cancelar se muestra cuánto corresponde devolver según la política; al confirmar queda registrado.
    cancel: async () => {
      const f = await run(() => GET(`/reservations/${r.id}/refund`));
      openModal(
        `Cancelar ${r.code}`,
        `<div class="card" style="margin-bottom:12px">
           <p style="margin:0">Según la política de la empresa (cancela <b>${esc(f.rule)}</b> del retiro) corresponde devolver
             <b>${f.percent} %</b> de lo pagado: <b style="font-size:18px">${money(f.amount)}</b>${f.paid ? ` de ${money(f.paid)}` : ' (no hay pagos registrados)'}.</p>
           ${r.balance.deposit_held > 0 ? `<p class="muted" style="margin:6px 0 0">La garantía (${money(r.balance.deposit_held)}) se devuelve aparte, completa.</p>` : ''}
         </div>
         <form><div class="form-grid"><label class="full">Motivo de la cancelación (opcional)<input name="reason"/></label></div>
         <p class="muted">El sistema sólo calcula y deja registrada la devolución: el dinero lo devolvés vos y lo anotás en Pagos como "Devolución de dinero".</p>
         <div class="actions"><button class="btn danger" type="submit">Cancelar la reserva</button><button class="btn" type="button" data-close>Volver</button></div></form>`,
        async (d) => {
          const res = await POST(`/reservations/${r.id}/status`, { status: 'cancelada', reason: d.reason });
          toast(`Reserva cancelada. Corresponde devolver ${money(res.refund ? res.refund.amount : 0)}.`);
          reload();
        },
      );
    },
    noshow: async () =>
      (await confirmModal({ title: 'El cliente no se presentó', text: `La reserva ${r.code} queda como "no show" y se libera el auto. Según tu política, no corresponde devolver dinero.`, ok: 'Marcar no show', danger: true })) &&
      run(() => POST(`/reservations/${r.id}/status`, { status: 'no_show' }), 'Marcada como no show').then(reload),
    reopen: () => run(() => POST(`/reservations/${r.id}/status`, { status: 'pendiente' }), 'Reserva reabierta').then(reload),
    undoReturn: async () => {
      if (!(await confirmModal({ title: `Deshacer la devolución · ${r.code}`, text: 'El alquiler vuelve a estar en curso, como si el auto no hubiera vuelto. Los pagos y los cargos quedan como están.', ok: 'Deshacer' }))) return;
      if (await run(() => POST(`/reservations/${r.id}/undo-return`), 'Devolución deshecha: el alquiler sigue en curso')) reload();
    },
    invoice: async () =>
      (await confirmModal({ title: 'Emitir factura de prueba', text: `Se emite por ${money(r.balance.due)}. Es de prueba: no tiene validez fiscal.`, ok: 'Emitir', danger: true })) &&
      run(() => POST(`/reservations/${r.id}/invoice`), 'Factura de prueba emitida').then(reload),
    // Entrega y/o devolución en un hotel: los datos pueden quedar vacíos (los completa el cliente con su link).
    hotel: () => {
      const h = r.hotel || { deliver: 1, return: 1 };
      openModal(
        'Entrega en hotel',
        `<form><div class="form-grid">
           <label class="check"><input type="checkbox" name="h_deliver" ${h.deliver ? 'checked' : ''}/> Le llevamos el auto al hotel</label>
           <label class="check"><input type="checkbox" name="h_return" ${h.return ? 'checked' : ''}/> Lo retiramos del hotel al final</label>
           ${hotelInputs(h, '')}
         </div>
         ${hotelFee() && canEdit ? `<p class="hotel-fee">${ICON.money}<span>La entrega en hotel suma <b>${money(hotelFee())}</b> al precio (si destildás las dos opciones, se saca).</span></p>` : ''}
         <p class="muted">Si no sabés algún dato, dejalo vacío y mandale el link al cliente. Destildá las dos opciones para volver a la agencia.</p>
         <div class="actions"><button class="btn primary" type="submit">Guardar</button><button class="btn" type="button" data-close>Cancelar</button></div></form>`,
        async (_d, form) => {
          await POST(`/reservations/${r.id}/hotel`, { ...hotelFrom(form), deliver: form.h_deliver.checked, return: form.h_return.checked });
          toast('Hotel guardado');
          reload();
        },
      );
    },
    assign: async () => {
      const { free, swaps, others = [] } = await GET(`/reservations/${r.id}/move-options`);
      const car = (v) => `${v.plate} · ${v.brand} ${v.model} · ${v.km} km · ${v.branch_name || ''}`;
      const options = [
        ...(r.vehicle_id ? [[r.vehicle_id, `${r.vehicle_plate} · ${L('el que tiene ahora', 'current car')}`]] : []),
        ...free.map((v) => [v.id, car(v)]),
        ...others.map((v) => [v.id, `${car(v)} · ${v.category_name}: otra categoría, se mantiene el precio`]),
        ...swaps.map((v) => [`swap-${v.reservation_id}`, `${L('Intercambiar con', 'Swap with')} ${v.customer_name} · ${v.plate} ${v.brand} ${v.model}`]),
      ];
      openModal(
        r.vehicle_id ? 'Cambiar de auto o intercambiar' : 'Asignar vehículo',
        formHtml([{ name: 'vehicle_id', label: 'Vehículo', type: 'select', full: true, options }], { vehicle_id: r.vehicle_id }),
        async (d) => {
          const swap = /^swap-(\d+)$/.exec(d.vehicle_id || '');
          if (swap) await POST(`/reservations/${r.id}/swap`, { reservation_id: Number(swap[1]) });
          else await POST(`/reservations/${r.id}/assign`, { vehicle_id: d.vehicle_id ? Number(d.vehicle_id) : null });
          toast(swap ? 'Autos intercambiados' : 'Vehículo asignado');
          reload();
        },
      );
    },
    checkout: async () => {
      if (await openBlocked(r)) return;
      // Para entregar sirve sólo un auto que esté hoy en la playa (no alquilado a otro cliente).
      const list = await deliverable(r);
      if (!list.length) return toast('No hay vehículos libres de esta categoría', true);
      const vOpts = list.map((v) => [v.id, `${v.plate} · ${v.brand} ${v.model}${v.km !== '' ? ` · ${v.km} km` : ''}`]);
      const first = list.find((v) => v.id === r.vehicle_id) || list[0];
      openModal(
        `Entrega · ${r.code}`,
        formHtml(
          [
            ...plateSearchField(),
            { name: 'vehicle_id', label: 'Vehículo', type: 'select', options: vOpts, required: true, full: true },
            ...licenseFields(r),
            { name: 'out_at', label: 'Fecha y hora de salida', type: 'datetime-local', required: true },
            { name: 'out_km', label: 'Km de salida', type: 'number', required: true },
            { name: 'out_fuel', label: 'Combustible (octavos)', type: 'select', options: FUEL_OPTS, required: true },
            ...panapassField('out_panapass', 'Saldo de Panapass al salir'),
            { type: 'html', html: surchargeChecks(r.extras) },
            { name: 'out_notes', label: 'Observaciones / estado del vehículo', type: 'textarea', full: true },
            { name: 'fotos', label: 'Fotos del auto al entregarlo (frente, laterales, cola, interior, tablero con km y combustible)', type: 'photos' },
          ],
          { vehicle_id: first.id, ...licenseValues(r), out_at: localISO(new Date()), out_km: first.km, out_fuel: first.fuel ?? 8, out_panapass: first.panapass ?? '' },
          'Entregar y abrir contrato',
        ),
        async (data, form) => {
          const d = await saveLicense(r, data, form);
          if (!d) return false;
          await saveSurcharges(r, form);
          if (!(await photosFirst(r, 'entrega', form, quickDelivery()))) return false;
          await POST(`/reservations/${r.id}/checkout`, { ...d, vehicle_id: Number(d.vehicle_id), out_fuel: Number(d.out_fuel) });
          toast('Vehículo entregado. Contrato abierto.');
          reload();
        },
      );
      const sel = $('#modal-body [name=vehicle_id]');
      plateSearch(list);
      sel.addEventListener('change', () => {
        const v = list.find((x) => x.id === Number(sel.value));
        if (v && v.km !== '') $('#modal-body [name=out_km]').value = v.km;
        if (v && v.fuel !== undefined) $('#modal-body [name=out_fuel]').value = v.fuel;
      });
    },
    // Pre-entrega: el auto queda listo sin que arranque el alquiler. La entrega se completa cuando el cliente firma.
    preDelivery: async () => {
      if (await openBlocked(r, '?firma=0')) return;
      if (state.settings.express_requires_payment === '1' && r.balance.pending > 0) return toast(`La entrega express se hace con la reserva paga: falta cobrar ${money(r.balance.pending)}`, true);
      const list = await deliverable(r);
      if (!list.length) return toast('No hay vehículos libres de esta categoría', true);
      const pre = r.signature && r.signature.pre_delivery;
      const first = list.find((v) => v.id === (pre ? pre.vehicle_id : r.vehicle_id)) || list[0];
      openModal(
        `Pre-entrega · ${r.code}`,
        formHtml(
          [
            ...plateSearchField(),
            { name: 'vehicle_id', label: 'Vehículo', type: 'select', options: list.map((v) => [v.id, `${v.plate} · ${v.brand} ${v.model}${v.km !== '' ? ` · ${v.km} km` : ''}`]), required: true, full: true },
            { name: 'left_place', label: 'Dónde queda el auto (el cliente lo ve recién al firmar)', required: true, full: true },
            ...licenseFields(r),
            { name: 'out_km', label: 'Km de salida', type: 'number', required: true },
            { name: 'out_fuel', label: 'Combustible (octavos)', type: 'select', options: FUEL_OPTS, required: true },
            ...panapassField('out_panapass', 'Saldo de Panapass al salir'),
            { type: 'html', html: surchargeChecks(r.extras) },
            { name: 'out_notes', label: 'Observaciones / estado del vehículo', type: 'textarea', full: true },
            { name: 'fotos', label: 'Fotos del auto (frente, laterales, cola, interior, tablero con km y combustible)', type: 'photos' },
          ],
          { vehicle_id: first.id, ...licenseValues(r), left_place: (r.signature && r.signature.left_place) || '', out_km: pre ? pre.out_km : first.km, out_fuel: pre ? pre.out_fuel : first.fuel ?? 8, out_panapass: (pre ? pre.out_panapass : first.panapass) ?? '', out_notes: (pre && pre.out_notes) || '' },
          'Guardar pre-entrega',
        ),
        async (data, form) => {
          const d = await saveLicense(r, data, form);
          if (!d) return false;
          await saveSurcharges(r, form);
          if (!(await photosFirst(r, 'entrega', form, quickDelivery()))) return false;
          const s = await POST(`/reservations/${r.id}/pre-delivery`, { ...d, vehicle_id: Number(d.vehicle_id), out_fuel: Number(d.out_fuel), ...signTerms(r) });
          toast(s.started ? 'El cliente ya había firmado: el alquiler quedó en curso.' : 'Pre-entrega guardada. El alquiler arranca cuando el cliente firme.');
          // Ya en curso no hay link de firma para mandar: la pantalla se vuelve a armar con el alquiler abierto.
          if (s.started && location.hash === `#/reservas/${r.id}`) route();
          else location.hash = s.started ? `#/reservas/${r.id}` : `#/reservas/${r.id}?accion=express`;
        },
      );
      const sel = $('#modal-body [name=vehicle_id]');
      plateSearch(list);
      sel.addEventListener('change', () => {
        const v = list.find((x) => x.id === Number(sel.value));
        if (v && v.km !== '') $('#modal-body [name=out_km]').value = v.km;
        if (v && v.fuel !== undefined) $('#modal-body [name=out_fuel]').value = v.fuel;
      });
    },
    receive: async () => {
      if (!(await confirmModal({ title: `Recibir sin inspección · ${r.code}`, text: 'El auto queda recibido ahora y libre para entregarlo en otro contrato. El km, el combustible y las fotos se cargan después, con "Completar la inspección". Hasta entonces este contrato sigue abierto y no se factura nada.', ok: 'Recibir' }))) return;
      if (await run(() => POST(`/reservations/${r.id}/receive`), 'Auto recibido: falta la inspección')) reload();
    },
    changeCar: async () => {
      const { free, others = [] } = await GET(`/reservations/${r.id}/move-options`);
      const list = [...free, ...others];
      if (!list.length) return toast('No hay otro auto libre para cambiarle', true);
      const car = (v) => `${v.plate} · ${v.brand} ${v.model} · ${num(v.km)} km${v.category_name ? ` · ${v.category_name}` : ''}`;
      openModal(
        `Cambiar de auto · ${r.code}`,
        `<p class="muted">El chofer devuelve ${esc(r.vehicle_plate)} y se lleva otro. El alquiler, el contrato, los pagos y su cuenta siguen igual; los km que hizo con este auto se le siguen contando.${r.shift ? ' Los días que ya usó quedan al precio de este auto; los que faltan, al del auto nuevo.' : ''}</p>${formHtml(
          [
            { type: 'html', html: `<h3 class="full">Auto que devuelve: ${esc(r.vehicle_plate)}</h3>` },
            { name: 'in_km', label: `Km que marca (último cargado: ${num(r.vehicle_km)})`, type: 'number', required: true, attrs: `min="${r.vehicle_km}"` },
            { name: 'in_fuel', label: 'Combustible', type: 'select', options: FUEL_OPTS, required: true },
            { name: 'send_to_maintenance', label: 'Se rompió: mandarlo al taller', type: 'checkbox', full: true },
            { name: 'notes', label: 'Qué pasó (opcional)', type: 'textarea', full: true },
            { name: 'fotos', label: 'Fotos del auto que devuelve (opcional)', type: 'photos' },
            { type: 'html', html: '<h3 class="full">Auto nuevo</h3>' },
            { name: 'vehicle_id', label: 'Auto', type: 'select', full: true, required: true, options: list.map((v) => [v.id, car(v)]) },
            { name: 'out_km', label: 'Km del auto nuevo', type: 'number', required: true },
            { name: 'out_fuel', label: 'Combustible del auto nuevo', type: 'select', options: FUEL_OPTS, required: true },
          ],
          { in_fuel: r.vehicle_fuel ?? 8, vehicle_id: list[0].id, out_km: list[0].km, out_fuel: list[0].fuel ?? 8 },
        )}`,
        async (d, form) => {
          const file_ids = await uploadFiles(r.id, 'cambio_auto', form.fotos.files);
          const res = await POST(`/reservations/${r.id}/change-vehicle`, { vehicle_id: Number(d.vehicle_id), in_km: Number(d.in_km), in_fuel: Number(d.in_fuel), out_km: Number(d.out_km), out_fuel: Number(d.out_fuel), send_to_maintenance: Boolean(d.send_to_maintenance), notes: d.notes || '', file_ids });
          toast(`Ahora tiene ${res.vehicle_plate}${res.km_charge ? `: se pasó ${num(res.km_charge.km)} km y se le cobran ${money(res.km_charge.amount)}` : ''}`);
          reload();
        },
      );
      const sel = $('#modal-body [name=vehicle_id]');
      sel.addEventListener('change', () => {
        const v = list.find((x) => x.id === Number(sel.value));
        if (v) $('#modal-body [name=out_km]').value = v.km;
        if (v && v.fuel !== undefined && v.fuel !== null) $('#modal-body [name=out_fuel]').value = v.fuel;
      });
    },
    shiftChange: () =>
      openModal(
        `Finalizar turno · ${r.code}`,
        `<p class="muted">El auto pasa al chofer del otro turno y ningún alquiler se cierra. Con estos km se cierran los de este chofer; las fotos le quedan también al que lo recibe.</p>${formHtml(
          [
            { name: 'km', label: `Km que marca el auto (último cargado: ${num(r.vehicle_km)})`, type: 'number', required: true, attrs: `min="${r.vehicle_km}"` },
            { name: 'fuel', label: 'Combustible', type: 'select', options: FUEL_OPTS, required: true },
            { name: 'fotos', label: 'Fotos del auto al pasar de turno (daños, km y combustible)', type: 'photos' },
          ],
          { fuel: r.vehicle_fuel ?? 8 },
        )}`,
        async (d, form) => {
          if (!quickDelivery() && !form.fotos.files.length) return toast('Faltan las fotos del auto: sacá al menos una', true), false;
          const file_ids = await uploadFiles(r.id, 'turno', form.fotos.files);
          const res = await POST(`/reservations/${r.id}/shift-change`, { km: Number(d.km), fuel: Number(d.fuel), file_ids });
          toast(`Turno finalizado${res.km_charge ? `: se pasó ${num(res.km_charge.km)} km y se le cobran ${money(res.km_charge.amount)}` : ''}`);
          reload();
        },
      ),
    checkin: () => {
      openModal(
        `Devolución · ${r.code}`,
        formHtml(
          [
            // Ajuste return_now: se ve, pero no se cambia (la pone el servidor al guardar).
            { name: 'in_at', label: 'Fecha y hora de devolución', type: 'datetime-local', required: true, attrs: settingOn('return_now') ? 'readonly' : '' },
            { name: 'return_branch_id', label: 'Sucursal de devolución', type: 'select', options: branchOptions, required: true },
            { name: 'in_km', label: `Km de llegada (salió con ${c.out_km})`, type: 'number', required: true, attrs: `min="${c.out_km}"` },
            { name: 'in_fuel', label: `Combustible (salió con ${c.out_fuel}/8)`, type: 'select', options: FUEL_OPTS, required: true },
            ...panapassField('in_panapass', `Saldo de Panapass al volver${c.out_panapass === null || c.out_panapass === undefined ? '' : ` (salió con ${money(c.out_panapass)})`}`),
            { name: 'fuel_amount', label: 'Combustible: importe acordado (vacío = el de la tabla)', type: 'number', attrs: 'min="0"', when: () => proOn() },
            { name: 'damage_charge', label: 'Cargo por daños', type: 'number', default: 0 },
            { name: 'in_notes', label: 'Observaciones / daños detectados', type: 'textarea', full: true },
            { name: 'fotos', label: 'Fotos del auto al recibirlo (daños, km y combustible)', type: 'photos' },
            { name: 'send_to_maintenance', label: 'Enviar el vehículo a taller', type: 'checkbox', full: true },
            { name: 'pending_note', label: 'Dejar el contrato pendiente por (con saldo sin cobrar queda pendiente solo)', type: 'select', options: [['Daños por definir', 'Daños por definir'], ['Faltantes', 'Faltantes (accesorios, llaves, documentos)'], ['Saldo sin cobrar', 'Saldo sin cobrar']], full: true, when: () => (proOn() || strictOn()) && !choferesMode() },
          ],
          // Si el auxiliar de flota ya cargó el km y el combustible del auto al recibirlo, vienen puestos.
          // Recibido antes sin inspección: la devolución vale desde ese momento, no desde que se completa.
          { in_at: c.received_at ? c.received_at.slice(0, 16) : localISO(new Date()), return_branch_id: r.return_branch_id, in_panapass: r.vehicle_panapass !== c.out_panapass ? (r.vehicle_panapass ?? '') : '', ...(r.vehicle_km > c.out_km ? { in_km: r.vehicle_km, in_fuel: r.vehicle_fuel } : { in_fuel: c.out_fuel }) },
          'Cerrar contrato',
        ),
        async (d, form) => {
          // Funciones en prueba: si el contrato queda pendiente, el auto se recibe sin fotos (se piden al cerrarlo).
          if (!(await photosFirst(r, 'devolucion', form, quickDelivery() || (proOn() && Boolean(d.pending_note))))) return false;
          await POST(`/reservations/${r.id}/checkin`, { ...d, return_branch_id: Number(d.return_branch_id), in_fuel: Number(d.in_fuel) });
          toast('Devolución registrada');
          // Si quedó saldo (km o combustible de más, daños), se abre el cobro directo.
          location.hash = `#/reservas/${r.id}?accion=pay`;
        },
      );
      // Mientras se cargan el km y el combustible: cuánto recorrió, si hay km de más o falta combustible, y los cargos que salen.
      const form = $('#modal-body form');
      form.querySelector('.actions').insertAdjacentHTML('beforebegin', '<div id="ret-preview" role="status" style="margin-top:12px"></div>');
      let timer;
      const preview = async () => {
        const d = formData(form);
        const box = $('#ret-preview');
        if (!box || d.in_km === null) return;
        const p = await POST(`/reservations/${r.id}/checkin-preview`, d).catch((e) => ({ error: e.message }));
        if (!$('#ret-preview')) return; // la ventana se cerró mientras tanto
        if (p.error) return (box.innerHTML = `<p class="notice warn">${esc(p.error)}</p>`);
        const alerts = [p.late_days > 0 && `${p.late_days} día${p.late_days === 1 ? '' : 's'} de más`, p.late_hours > 0 && `${p.late_hours} h de más`, p.km_excess > 0 && `${num(p.km_excess)} km de más`, p.fuel_missing > 0 && `faltan ${p.fuel_missing}/8 de combustible`].filter(Boolean);
        box.innerHTML = `<p><b>Recorrió ${num(p.km_driven)} km</b>${p.km_allowed === null ? '' : ` · incluidos ${num(p.km_allowed)}`}</p>
          ${alerts.length ? `<p class="notice warn">Atención: ${alerts.join(' y ')}.</p>` : ''}
          ${p.lines.length ? `<table class="breakdown"><tbody>${p.lines.map((l) => `<tr><td>${esc(l.concept)}</td><td class="right">${money(l.amount)}</td></tr>`).join('')}<tr class="total"><td>Cargos adicionales</td><td class="right">${money(p.total)}</td></tr></tbody></table>` : ''}`;
      };
      form.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(preview, 400);
      });
      preview();
    },
    extend: () =>
      openModal(
        `Extender ${r.code}`,
        `<p class="muted">Hoy devuelve el ${fmtDT(r.return_at)}. Los días nuevos se cobran con la misma tarifa del contrato, salvo que pongas otro importe. Si la extendiste de más, poné la fecha correcta: los días que sobran se descuentan.</p>${formHtml(
          [
            { name: 'return_at', label: 'Nueva fecha y hora de devolución', type: 'datetime-local', required: true, attrs: `min="${esc(r.pickup_at)}"` },
            { name: 'extra_amount', label: 'Importe de la extensión (opcional)', type: 'number', attrs: 'min="0"' },
          ],
          { return_at: localISO(addDays(new Date(`${r.return_at}:00`), 1)) },
          'Extender',
        )}`,
        async (d) => {
          const x = await POST(`/reservations/${r.id}/extend`, d);
          toast(`${x.return_at < r.return_at ? 'Devolución corregida: ahora es' : 'Alquiler extendido hasta'} el ${x.return_at.slice(8, 10)}/${x.return_at.slice(5, 7)} a las ${x.return_at.slice(11, 16)}. Total: ${money(x.total)}`);
          reload();
        },
      ),
    rate: () =>
      openModal(
        `Corregir tarifa · ${r.code}`,
        `<p class="muted" style="margin-top:0">Son ${plural(r.days, 'día', 'días')} y hoy el total es <b>${money(r.total)}</b>. Completá una de las dos. Con la tarifa por día, el total se calcula de nuevo con el seguro, los adicionales y el impuesto.</p>${formHtml(
          [
            { name: 'rate', label: 'Tarifa por día', type: 'number', attrs: 'min="0"' },
            { name: 'total', label: 'O el precio final, con todo incluido', type: 'number', attrs: 'min="0"' },
          ],
          {},
          'Corregir',
        )}`,
        async (d) => {
          const x = await POST(`/reservations/${r.id}/rate`, d);
          toast(`Tarifa corregida. Total: ${money(x.total)}`);
          reload();
        },
      ),
    places: () =>
      openModal(
        `Cambiar lugares de ${r.code}`,
        `<p class="muted">El contrato pasa a mostrar los lugares nuevos. El precio no cambia: si corresponde un cargo, sumalo con "Sumar un cargo o recargo".</p>${formHtml(
          [
            { name: 'pickup_branch_id', label: 'Lugar de retiro', type: 'select', options: branchOptions, required: true },
            { name: 'return_branch_id', label: 'Lugar de devolución', type: 'select', options: branchOptions, required: true },
          ],
          r,
          'Cambiar',
        )}`,
        async (d) => {
          await POST(`/reservations/${r.id}/places`, d);
          toast('Lugares cambiados');
          reload();
        },
      ),
    addDriver: () => {
      // shortcut: el precio sugerido sale del adicional que se llame "conductor"; si la agencia no lo tiene, se escribe a mano.
      const x = (state.extras || []).find((e) => e.active && /conductor|driver/i.test(e.name));
      const price = x ? Math.round(x.price * (x.charge_type === 'fijo' ? 1 : r.days) * 100) / 100 : '';
      openModal(
        `Conductor adicional · ${r.code}`,
        formHtml(
          [
            { name: 'full_name', label: 'Nombre y apellido', required: true, full: true },
            { name: 'doc_type', label: 'Tipo doc.', type: 'select', options: () => docTypes().map((t) => [t, t]) },
            { name: 'doc_number', label: 'Documento' },
            { name: 'license_number', label: 'Licencia N°' },
            { name: 'license_expiry', label: 'Vencimiento de la licencia', type: 'date' },
            { name: 'birth_date', label: 'Fecha de nacimiento', type: 'date', when: () => settingOn('driver_birth_date') },
            { name: 'charge', label: 'Cobrar el conductor adicional', type: 'checkbox' },
            { name: 'amount', label: 'Importe a cobrar (solo si está marcado)', type: 'number' },
          ],
          { charge: price ? 1 : 0, amount: price },
        ),
        async (d) => {
          if (d.charge && !(Number(d.amount) > 0)) throw new Error('Escribí el importe a cobrar o desmarcá el cobro');
          await POST(`/reservations/${r.id}/drivers`, { ...d, amount: d.charge ? d.amount : 0 });
          toast(d.charge ? 'Conductor agregado y cargo sumado a la reserva' : 'Conductor agregado sin cargo');
          reload();
        },
      );
    },
    parties: () => {
      const h = r.holder || {};
      const docOpts = () => docTypes().map((x) => [x, x]);
      const fields = [
        { name: 'customer_no_drive', label: 'El cliente no maneja: conducen sólo los conductores cargados abajo', type: 'checkbox', full: true },
        { name: 'h_full_name', label: 'Titular del contrato, si no es el cliente (nombre o razón social)', full: true },
        { name: 'h_doc_type', label: 'Tipo doc. del titular', type: 'select', options: docOpts },
        { name: 'h_doc_number', label: 'Documento del titular' },
        { name: 'h_phone', label: 'Teléfono del titular' },
        { name: 'h_address', label: 'Domicilio del titular' },
        ...[0, 1, 2, 3, 4].flatMap((i) => [
          { name: `d${i}_full_name`, label: `Conductor adicional ${i + 1}: nombre y apellido`, full: true },
          { name: `d${i}_doc_type`, label: 'Tipo doc.', type: 'select', options: docOpts },
          { name: `d${i}_doc_number`, label: 'Documento' },
          { name: `d${i}_license_number`, label: 'Licencia N°' },
          { name: `d${i}_license_expiry`, label: 'Vencimiento de la licencia', type: 'date' },
          { name: `d${i}_birth_date`, label: 'Fecha de nacimiento', type: 'date', when: () => settingOn('driver_birth_date') },
        ]),
      ];
      const values = Object.fromEntries([
        ['customer_no_drive', r.customer_no_drive],
        ...Object.entries(h).map(([k, v]) => [`h_${k}`, v]),
        ...(r.drivers || []).flatMap((x, i) => Object.entries(x).map(([k, v]) => [`d${i}_${k}`, v])),
      ]);
      openModal(`Titular y conductores · ${r.code}`, formHtml(fields, values), async (d) => {
        const part = (prefix) => Object.fromEntries(Object.entries(d).filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
        const saved = await POST(`/reservations/${r.id}/parties`, { holder: part('h_'), drivers: [0, 1, 2, 3, 4].map((i) => part(`d${i}_`)), customer_no_drive: d.customer_no_drive });
        // Ajuste driver_charges: el conductor que se quitó se llevó su cargo.
        toast((saved.charges || []).length < (r.charges || []).length ? 'Guardado: se quitó el cargo del conductor que sacaste' : 'Titular y conductores guardados');
        reload();
      });
    },
    closeContract: async () => {
      await run(() => POST(`/reservations/${r.id}/close-contract`), 'Contrato cerrado');
      reload();
    },
    closeDebt: async () => {
      if (!(await confirmModal({ title: 'Cerrar con saldo pendiente', text: `El contrato se cierra con ${money(r.balance.pending)} sin cobrar. La deuda queda en Cuentas por cobrar y se puede seguir cobrando desde esta reserva.`, ok: 'Cerrar contrato' }))) return;
      await run(() => POST(`/reservations/${r.id}/close-contract`, { with_debt: true }), 'Contrato cerrado con saldo pendiente');
      reload();
    },
    // Ajuste payment_tools: un cargo (Panapass, daños, gastos legales) se cobra de la garantía retenida.
    depositCharge: () =>
      openModal(
        'Descontar de la garantía',
        `<p class="muted" style="margin-top:0">Garantía retenida: <b>${money(r.balance.deposit_held - r.balance.deposit_checkin)}</b>. Lo que descuentes baja la garantía que queda por devolver.</p>` +
          formHtml(
            [
              { name: 'concept', label: 'Concepto', type: 'select', required: true, options: ['Panapass', 'Golpes o daños', 'Gastos legales', 'Otro'].map((x) => [x, x]) },
              { name: 'detail', label: 'Detalle (opcional)' },
              { name: 'amount', label: 'Importe', type: 'number', required: true },
              {
                name: 'existing',
                label: '¿Ya está sumado a la reserva?',
                type: 'select',
                full: true,
                options: [
                  ['', 'No: es un cargo nuevo (se suma a la reserva y se cobra de la garantía)'],
                  ['1', 'Sí: es saldo que ya figura en la reserva (sólo se cobra de la garantía)'],
                ],
              },
            ],
            { concept: 'Panapass', existing: r.balance.pending > 0 ? '1' : '' },
            'Descontar',
          ),
        async (d) => {
          const x = await POST(`/reservations/${r.id}/deposit-charge`, { ...d, branch_id: state.branch || undefined });
          toast(`Descontado. Garantía por devolver: ${money(x.balance.deposit_held)}`);
          reload();
        },
      ),
    pay: () => {
      let offers = r.discount_offers || [];
      const offerOptions = () => offers.map((o) => [o.key, o.arrears ? `Paga en efectivo lo atrasado y el día ${fmtD(o.from)}: ${o.pct}% menos sobre todo · cobrale ${money(charge(o))}` : `${o.key === 'dia' ? `Paga el día ${fmtD(o.from)} en efectivo` : `Paga la semana adelantada desde el ${fmtD(o.from)}`}: ${o.pct}% menos · cobrale ${money(o.net)}`]);
      let past = false;
      const opened = localISO(new Date()); // choferes: un pago de otro día se carga con su fecha
      // Atrasado: se le cobra todo lo que debe (multas incluidas) menos el descuento.
      const charge = (o) => (o.arrears && !past ? Math.max(o.net, Math.round((r.balance.due_today - o.discount) * 100) / 100) : o.net);
      const split = payToolsOn() && settingOn('split_payments') && !r.periods.length;
      openModal(
        'Registrar movimiento',
        formHtml(
          [
            { name: 'kind', label: 'Tipo', type: 'select', options: Object.entries(PAYMENT_KINDS).filter(([k]) => k !== 'recargo'), required: true }, // el recargo lo anota el sistema
            {
              name: 'method',
              label: 'Medio',
              type: 'select',
              options: [...payMethods(), ...(choferesMode() ? [['repuesto', 'repuesto o arreglo que pagó el chofer']] : [])],
              required: true,
            },
            {
              name: 'discount',
              label: 'Descuento',
              type: 'select',
              options: offerOptions(),
              full: true,
              when: () => offers.length > 0 || (choferesMode() && r.periods.length > 0),
            },
            { name: 'paid_at', label: 'Fecha y hora del pago', type: 'datetime-local', required: true, attrs: `max="${opened}"`, when: choferesMode },
            { name: 'amount', label: 'Importe', type: 'number', required: true },
            { name: 'deposit_part', label: 'De ese importe, es garantía (si pagó alquiler y garantía juntos)', type: 'number', when: () => payToolsOn() && !split },
            { name: 'checkin', label: 'Es un check-in con tarjeta de crédito (queda como garantía aparte y no entra en la caja)', type: 'checkbox', full: true, when: () => split },
            { name: 'reference', label: 'Referencia / comprobante' },
            { name: 'notes', label: 'Notas (por ejemplo: pagó $30.000 y $20.000 en una batería)', type: 'textarea', full: true },
          ],
          { kind: 'pago', method: 'efectivo', paid_at: opened, amount: r.balance.due_today > 0 ? r.balance.due_today : '' },
        ),
        async (d) => {
          if (d.paid_at === opened) delete d.paid_at;
          await POST(`/reservations/${r.id}/payments`, { ...d, branch_id: state.branch || undefined }); // la caja es la de la sucursal elegida
          toast('Movimiento registrado');
          // shortcut: el pago se registra a mano; cuando la agencia tenga pasarela, su aviso de pago tiene que caer en este mismo paso.
          if (d.kind === 'pago' && depositLinkDue(r)) location.hash = `#/reservas/${r.id}?accion=depositLink`;
          else reload();
        },
      );
      const body = $('#modal-body');
      const form = $('form', body);
      // Con PayPal, cuánto hay que cobrarle con el recargo de la agencia.
      const pct = Number(state.settings.paypal_surcharge_pct) || 0;
      const note = document.createElement('p');
      note.className = 'full muted';
      note.style.margin = '0';
      form.method.closest('label').after(note);
      const show = () => {
        const on = pct > 0 && form.method.value === 'paypal' && form.kind.value === 'pago';
        // Efectivo, paga una parte del día: el descuento es sobre lo que paga.
        const o = form.discount && offers.find((x) => x.key === form.discount.value);
        const paid = Number(form.amount.value);
        const part = o && o.key === 'dia' && paid > 0 && (paid < o.net - 0.005 || paid > charge(o) + 0.005);
        note.hidden = !(on || part);
        note.textContent = on ? `Con PayPal se suma ${pct}%: cobrale ${money(Number(form.amount.value) * (1 + pct / 100))}` : part ? `${paid < o.net ? 'Paga una parte' : 'Paga de más: lo que sobra queda a favor'}: el ${o.pct}% se descuenta sobre lo que paga (${money(Math.round(paid * o.pct) / 100)} de descuento).` : '';
      };
      form.addEventListener('input', show);
      // Ajuste split_payments: cuánto va al alquiler y cuánto queda de garantía, antes de guardar (lo reparte el servidor).
      if (split) {
        const how = document.createElement('p');
        how.className = 'full notice';
        how.style.margin = '0';
        how.setAttribute('role', 'status');
        form.amount.closest('label').after(how);
        const showSplit = () => {
          const amount = Number(form.amount.value) || 0;
          const rent = Math.min(amount, Math.max(0, r.balance.pending));
          how.hidden = !amount || form.kind.value !== 'pago';
          how.textContent = form.checkin.checked ? `Check-in: ${money(amount)} de garantía, sin cobrar el alquiler` : `Se reparte solo: alquiler ${money(rent)}, garantía ${money(amount - rent)}`;
        };
        form.addEventListener('input', showSplit);
        form.addEventListener('change', (e) => {
          if (e.target.name === 'checkin' && e.target.checked && [...form.method.options].some((o) => o.value === 'tarjeta')) form.method.value = 'tarjeta';
          // Al devolver, lo retenido puede ser sólo el check-in: ya viene marcado.
          if (e.target.name === 'kind') form.checkin.checked = e.target.value === 'devolucion_garantia' && r.balance.deposit_checkin > 0 && r.balance.deposit_checkin >= r.balance.deposit_held;
          showSplit();
        });
        showSplit();
      }
      // Descuento por forma de pago: en efectivo ya viene puesto el del día; al elegir otro, el importe cambia solo.
      if (form.discount) {
        form.discount.options[0].text = 'Sin descuento';
        let autoAmount = '';
        const apply = () => {
          const o = offers.find((x) => x.key === form.discount.value);
          form.amount.value = o ? charge(o) : r.balance.due_today > 0 ? r.balance.due_today : '';
          autoAmount = form.amount.value;
          show();
        };
        const auto = () => {
          const day = offers.some((o) => o.key === 'dia' && o.started);
          if (form.discount.value === 'semana' && form.kind.value === 'pago') return;
          form.discount.value = day && form.method.value === 'efectivo' && form.kind.value === 'pago' ? 'dia' : '';
          apply();
        };
        form.discount.addEventListener('change', apply);
        form.method.addEventListener('change', auto);
        form.kind.addEventListener('change', auto);
        const row = form.discount.closest('label');
        const showRow = () => (row.style.display = offers.length ? '' : 'none');
        showRow();
        auto();
        // Con otra fecha, los descuentos son los que le correspondían ese día.
        form.paid_at?.addEventListener('change', () =>
          run(async () => {
            const at = form.paid_at.value;
            if (!at) return;
            const list = await GET(`/reservations/${r.id}/discount-offers${at === opened ? '' : `?at=${at}`}`);
            if (form.paid_at.value !== at) return; // ya eligió otra
            offers = list;
            past = at !== opened;
            form.discount.replaceChildren(new Option('Sin descuento', ''), ...offerOptions().map(([v, t]) => new Option(t, v)));
            showRow();
            const typed = form.amount.value === autoAmount ? null : form.amount.value; // el importe escrito a mano no se pisa
            auto();
            if (typed !== null) {
              form.amount.value = typed;
              show();
            }
          }),
        );
      }
      show();
    },
    edit: () => {
      const cur = r.extras || [];
      const shown = new Set(); // seguros y adicionales que se pueden cambiar en esta ventana
      openModal(
        `Modificar ${r.code}`,
        formHtml(
          [
            { name: 'pickup_at', label: 'Retiro', type: 'datetime-local', required: true },
            { name: 'return_at', label: 'Devolución', type: 'datetime-local', required: true },
            { name: 'pickup_branch_id', label: 'Lugar de retiro', type: 'select', options: branchOptions },
            { name: 'return_branch_id', label: 'Lugar de devolución', type: 'select', options: branchOptions },
            { name: 'category_id', label: 'Categoría', type: 'select', options: () => state.categories.map((x) => [x.id, `${x.code} · ${x.name}`]), required: true },
            { name: 'discount_pct', label: 'Descuento %', type: 'number' },
            { name: 'discount_amount', label: 'Descuento en $', type: 'number' },
            ...(state.categories.some((c) => c.no_deposit_fee > 0) ? [{ name: 'no_deposit', label: 'Sin depósito (suma el recargo por día de la categoría y deja el depósito en 0)', type: 'checkbox', full: true }] : []),
            { name: 'price_override', label: `Precio final acordado (opcional; ahora ${money(r.total)})`, type: 'number' },
            { name: 'flight', label: 'Vuelo / referencia', when: () => !choferesMode() },
            { name: 'notes', label: 'Notas', type: 'textarea', full: true },
            ...(choferesMode() ? [] : [{ name: 'express', label: 'Entrega no presencial (el cliente retira sin nadie de la agencia: suma la pre-entrega con sus datos y las fotos del auto)', type: 'checkbox', full: true }]),
            ...(r.pricing && r.pricing.calculated_total !== undefined
              ? [{ name: 'recalculate', label: 'Recalcular el precio con las tarifas del sistema (descarta el precio del cotizador)', type: 'checkbox', full: true }]
              : []),
          ],
          { ...r, no_deposit: r.pricing && r.pricing.no_deposit ? 1 : 0 },
        ),
        async (d, form) => {
          const body = { ...d, category_id: Number(d.category_id), recalculate: !!d.recalculate, ...(d.no_deposit !== undefined ? { no_deposit: !!d.no_deposit } : {}), ...(d.express !== undefined ? { express: !!d.express } : {}) };
          if (body.category_id !== r.category_id) body.vehicle_id = null;
          // Seguro y adicionales: se mandan sólo si cambiaron; lo que no se muestra acá (recargos, hotel) queda como estaba.
          const sel = $('[data-edit-ins]', form);
          const boxes = $$('[data-edit-addon]', form);
          if (sel || boxes.length) {
            const after = [
              ...cur.filter((e) => !shown.has(e.extra_id)),
              ...(sel && Number(sel.value) ? [{ extra_id: Number(sel.value), quantity: 1 }] : []),
              ...boxes.filter((x) => x.checked).map((x) => ({ extra_id: Number(x.dataset.editAddon), quantity: (cur.find((e) => e.extra_id === Number(x.dataset.editAddon)) || {}).quantity || 1 })),
            ];
            const ids = (l) => l.map((e) => e.extra_id).sort().join();
            if (ids(after) !== ids(cur)) {
              body.extras = after;
              // Con precio acordado o del cotizador el sistema no recalcula el total: se le suma (o resta) la diferencia, igual que en saveSurcharges.
              if (r.pricing && r.pricing.calculated_total !== undefined && body.price_override == null && !body.recalculate) {
                const sum = (l) => l.reduce((a, e) => a + insurancePrice(state.extras.find((x) => x.id === e.extra_id) || { price: 0 }, r.days) * (e.quantity || 1), 0);
                const tax = r.pricing.tax_included || !r.pricing.tax_rate ? 1 : 1 + r.pricing.tax_rate / 100;
                body.price_override = Math.max(0, r.total + (sum(after) - sum(cur)) * tax);
              }
            }
          }
          await PUT(`/reservations/${r.id}`, body);
          toast('Reserva modificada');
          reload();
        },
      );
      if (choferesMode()) return;
      const price = (x) => (x.price ? ` (+${money(x.price)}${x.charge_type === 'dia' ? '/día' : ''})` : '');
      const has = resInsurance(r);
      const ins = insurances();
      if (has && !ins.some((x) => x.id === has.extra_id)) ins.push(state.extras.find((x) => x.id === has.extra_id)); // el que tiene, aunque ya no esté activo
      const addons = state.extras.filter((x) => (x.active || cur.some((e) => e.extra_id === x.id)) && !['seguro', 'recargo'].includes(x.kind) && String(x.code).toUpperCase() !== 'HOTEL');
      ins.concat(addons).forEach((x) => shown.add(x.id));
      if (!shown.size) return;
      $('#modal-body [name=notes]').closest('label').insertAdjacentHTML(
        'beforebegin',
        `${ins.length ? `<label class="full">Seguro<select data-edit-ins><option value="">Sin seguro</option>${ins.map((x) => `<option value="${x.id}"${has && has.extra_id === x.id ? ' selected' : ''}>${esc(x.name)}${price(x)}</option>`).join('')}</select></label>${agentSelect(has && state.extras.find((x) => x.id === has.extra_id), r.insurance_agent_id, 'full')}` : ''}
         ${addons.length ? `<div class="full"><small class="muted">Adicionales</small><div class="actions" style="margin-top:6px">${addons.map((x) => `<label class="check"><input type="checkbox" data-edit-addon="${x.id}"${cur.some((e) => e.extra_id === x.id) ? ' checked' : ''}/> ${esc(x.name)} <small class="muted">${price(x)}</small></label>`).join('')}</div></div>` : ''}`,
      );
    },
    fine: () => {
      openModal(
        choferesMode() ? 'Cargar multa o cargo' : 'Sumar un cargo o recargo',
        formHtml(
          [
            { name: 'rec', label: 'Recargo de la agencia (completa el importe y el detalle)', type: 'select', options: surcharges().map((x) => [x.id, `${x.name} · ${money(insurancePrice(x, r.days))}`]), full: true, when: () => !choferesMode() && surcharges().length > 0 },
            { name: 'kind', label: 'Tipo', type: 'select', required: true, options: [['multa', 'Multa de tránsito'], ['otro', 'Otro cargo (acarreo, lavado, daño…)']] },
            { name: 'amount', label: 'Importe', type: 'number', required: true },
            { name: 'date', label: choferesMode() ? 'Fecha de la infracción' : 'Fecha', type: 'date' },
            { name: 'reference', label: 'N° de acta o comprobante' },
            { name: 'description', label: 'Detalle', full: true },
          ],
          { kind: 'multa', date: localISO(new Date()).slice(0, 10) },
        ),
        async (d) => {
          await POST(`/reservations/${r.id}/charges`, d);
          toast(`Cargo registrado: se suma a lo que debe el ${choferesMode() ? 'chofer' : 'cliente'}`);
          reload();
        },
      );
      // Elegir un recargo de Tarifas > Recargos deja el cargo listo para guardar.
      const rec = $('#modal-body [name=rec]');
      if (rec)
        rec.addEventListener('change', () => {
          const x = surcharges().find((s) => s.id === Number(rec.value));
          if (!x) return;
          const f = rec.form;
          f.kind.value = 'otro';
          f.amount.value = insurancePrice(x, r.days);
          f.description.value = x.name;
        });
    },
    km: () =>
      openModal(
        'Registrar kilometraje',
        r.shift_km
          ? `<p class="muted">Cargalo cuando termina su turno: le cuentan los km desde la última lectura del auto${r.shift_km.last ? ` (<b>${num(r.shift_km.last.reading)} km</b>, ${esc(r.shift_km.last.name)}, ${fmtDT(r.shift_km.last.at)})` : ''}.${r.shift_km.per_day ? ` Tiene ${num(r.shift_km.per_day)} km por día que maneja: esta semana (lunes a domingo, con cualquier auto) lleva ${num(r.shift_km.week)} de ${num(r.shift_km.included)}. Lo que se pase se le cobra el lunes al mediodía, o al devolver el auto.` : ''}</p>
             ${r.shift_km.last && r.shift_km.last.same ? '<p class="notice warn">La última lectura también es de este chofer. Si el auto lo usó el del otro turno, cargá primero la lectura del otro.</p>' : ''}${formHtml([{ name: 'km', label: 'Km que marca hoy el auto', type: 'number', required: true }], { km: r.vehicle_km })}`
          : `<p class="muted">Si pasó los km incluidos (${num(Number(r.category_km_per_period) || 0)} por ${periodWord(1)}), se cobra el excedente.</p>${formHtml([{ name: 'km', label: 'Km que marca hoy el auto', type: 'number', required: true }], { km: r.vehicle_km })}`,
        async (d) => {
          const res = await POST(`/reservations/${r.id}/km`, d);
          toast(res.km_charge ? `Se pasó ${num(res.km_charge.km)} km: se cobran ${money(res.km_charge.amount)}` : r.shift ? 'Km registrados' : 'Km registrados: está dentro de lo incluido');
          reload();
        },
      ),
    start: () =>
      openModal(
        'Corregir desde cuándo corre el alquiler',
        `<p class="muted">Para un alquiler que se cargó con otra fecha: ${r.status === 'finalizada' ? `se corren los mismos ${periodWord(2)} a la fecha nueva, con los mismos importes` : `se rearman los ${periodWord(2)} desde la fecha nueva hasta hoy, al precio de ahora`}. Los pagos no se tocan.</p>${formHtml(
          [{ name: 'start_at', label: 'Empezó el', type: 'datetime-local', required: true }],
          { start_at: r.periods[0] ? r.periods[0].start_at : r.pickup_at },
        )}`,
        async (d) => {
          await PUT(`/reservations/${r.id}/start`, d);
          toast('Inicio corregido');
          reload();
        },
      ),
    plan: () => {
      openModal(
        'Plan de pagos',
        `<p class="muted">Una deuda en cuotas iguales por día (por ejemplo, un siniestro). Cada día se le suma sola la cuota a lo que debe el chofer, y en su link ve cuántas van.</p>${formHtml(
          [
            { name: 'description', label: 'Motivo (por ejemplo: Siniestro)', required: true, full: true },
            { name: 'total', label: 'Total a pagar', type: 'number', required: true },
            { name: 'installments', label: 'Cantidad de cuotas (una por día)', type: 'number', required: true, step: '1' },
            { name: 'from', label: 'Primera cuota', type: 'date', required: true },
          ],
          { from: localISO(new Date()).slice(0, 10) },
        )}<p class="muted" id="plan-each"></p>`,
        async (d) => {
          await POST(`/reservations/${r.id}/plans`, d);
          toast('Plan de pagos cargado');
          reload();
        },
      );
      const form = $('#modal-body form');
      const each = () => {
        const t = Number(form.total.value);
        const n = Number(form.installments.value);
        $('#plan-each').textContent = t > 0 && n >= 1 ? `Cuota de ${money(Math.round((t / n) * 100) / 100)} por día.` : '';
      };
      form.addEventListener('input', each);
    },
    freeDays: () =>
      openModal(
        'Descontar días',
        `<p class="muted">Por ejemplo, si el auto estuvo roto: esos días pasan a valer 0 y le bajan la deuda al chofer. No entra en la caja como un cobro.</p>${formHtml(
          [
            { name: 'from', label: 'Desde', type: 'date', required: true },
            { name: 'to', label: 'Hasta', type: 'date', required: true },
            { name: 'reason', label: 'Motivo', required: true, full: true },
          ],
          { from: localISO(new Date()).slice(0, 10), to: localISO(new Date()).slice(0, 10) },
        )}`,
        async (d) => {
          await POST(`/reservations/${r.id}/free-days`, d);
          toast('Días descontados');
          reload();
        },
      ),
    addDays: () =>
      openModal(
        'Sumar días',
        `<p class="muted">Vuelve a cobrar los días que están en 0: los que descontaste, a lo que valían. Su día libre sigue sin cobrarse, salvo que elijas solo ese día.</p>${formHtml(
          [
            { name: 'from', label: 'Desde', type: 'date', required: true },
            { name: 'to', label: 'Hasta', type: 'date', required: true },
            { name: 'reason', label: 'Motivo', required: true, full: true },
          ],
          { from: localISO(new Date()).slice(0, 10), to: localISO(new Date()).slice(0, 10) },
        )}`,
        async (d) => {
          await POST(`/reservations/${r.id}/add-days`, d);
          toast('Días sumados');
          reload();
        },
      ),
    restDay: () => restDayModal(r, reload),
    print: () => printContract(r),
    voucher: () => sendVoucher(r),
    sign: async () => {
      const s = await run(() => POST(`/reservations/${r.id}/signature`, signTerms(r)));
      if (!s) return;
      const link = clientLink('firmar', s.token);
      openModal(`Firma del contrato · ${r.code}`, sendStep('Contrato para firmar', 'Le llega un link: lee el contrato y firma con el dedo. La firma aparece sola en la reserva.', r, contractMessage(r, link), link));
    },
    signHere: async () => {
      // La pestaña se abre antes de pedir el link: si se abre después, el navegador la bloquea.
      const tab = window.open('', '_blank');
      const s = await run(() => POST(`/reservations/${r.id}/signature`, signTerms(r)));
      if (!s) return tab && tab.close();
      if (tab) tab.location = clientLink('firmar', s.token);
      else location.href = clientLink('firmar', s.token);
    },
    express: async () => {
      const s = await run(() => POST(`/reservations/${r.id}/signature`, signTerms(r)));
      if (!s) return;
      const contract = clientLink('firmar', s.token);
      const photos = clientLink('fotos', s.photos_token);
      const count = r.files.filter((f) => f.stage === 'entrega' && f.mime.startsWith('image/')).length;
      const signed = s.signed_at && !s.stale;
      openModal(
        `Pre-entrega · ${r.code}`,
        `<label>Dónde quedó el auto<input id="left-place" maxlength="300" placeholder="Ej.: Estacionamiento del aeropuerto, nivel 2, lugar 45" value="${esc(s.left_place || '')}"/></label>
         <p class="muted">El cliente lo ve recién después de firmar.</p>
         ${count ? '' : '<p class="notice warn">Todavía no hay fotos de la entrega: agregalas desde la reserva antes de mandar el link, así las ve al firmar.</p>'}
         <div id="express-send">${
           signed
             ? sendStep('Contrato firmado y fotos', 'Ya firmó. Le llegan los links del contrato firmado y de las fotos.', r, signedMessage(r, contract, photos, s.left_place), contract)
             : sendStep('Contrato y fotos', `Ve ${count} foto${count === 1 ? '' : 's'} y el estado del auto en la misma pantalla donde firma.`, r, expressMessage(r, contract), contract)
         }</div>`,
      );
      const place = $('#left-place');
      place.addEventListener('input', () => {
        const wa = $('#express-send a');
        if (wa && signed) wa.href = waText(r, signedMessage(r, contract, photos, place.value.trim()));
      });
      place.addEventListener('change', () => run(() => POST(`/reservations/${r.id}/left-place`, { place: place.value })));
    },
    sendSigned: () => {
      const s = r.signature;
      const contract = clientLink('firmar', s.token);
      // Ajuste precontract_short: además de los links, se baja el PDF firmado con el formato de la agencia, para adjuntarlo en la conversación.
      const pdfBtn = String(state.settings.precontract_short) === '1' ? `<div class="actions" style="margin-top:10px"><button class="btn" type="button" id="signed-pdf">Descargar el ${r.contract ? 'contrato' : 'precontrato'} firmado (PDF) para adjuntarlo</button></div>` : '';
      openModal(`Contrato firmado · ${r.code}`, sendStep('Contrato firmado y fotos', 'Le llegan los links del contrato firmado y de las fotos.', r, signedMessage(r, contract, clientLink('fotos', s.photos_token), s.left_place), contract) + pdfBtn);
      $('#signed-pdf')?.addEventListener('click', () => handlers.pdf());
    },
    returnPhotos: async () => {
      const c = await run(() => POST(`/reservations/${r.id}/return-link`));
      if (!c) return;
      const link = clientLink('devolucion', c.return_token);
      openModal(`Fotos de la devolución · ${r.code}`, sendStep('Link para el cliente', 'Saca las fotos desde el celular y aparecen solas en esta reserva, en Devolución. El link se cierra al registrar la devolución.', r, returnMessage(r, link), link));
    },
    payLink: async () => {
      // Con el banco conectado, el link es de esta reserva y por lo que falta pagar; el cobro entra solo.
      if (!state.settings.pay_gateway)
        return openModal(`Link de pago · ${r.code}`, sendStep('Pago de la reserva', 'Cuando el cliente pague, registrá el cobro: ahí mismo se abre el envío del link de garantía.', r, payLinkMessage(r), state.settings.payment_link_url));
      const c = await run(() => POST(`/reservations/${r.id}/pay-link`));
      if (c.paid) {
        toast('El cliente ya pagó: el cobro quedó anotado.');
        return reload();
      }
      openModal(`Link de pago · ${r.code}`, sendStep('Pago de la reserva', 'Cuando el cliente pague, el cobro entra solo y la reserva queda confirmada.', r, payLinkMessage(r, c.url), c.url));
    },
    depositLink: () => openModal(`Link de garantía · ${r.code}`, sendStep('Garantía', 'El cliente ya pagó la reserva: mandale el link para dejar la garantía.', r, depositLinkMessage(r), state.settings.deposit_link_url)),
    payProofs: async () => {
      const c = await run(() => POST(`/reservations/${r.id}/pay-proof-link`));
      if (!c) return;
      const link = clientLink('pagos', c.pay_token);
      const text = `Hola ${String(r.customer_name || '').split(' ')[0]}! En este link ves lo que te toca pagar y subís el comprobante de cada transferencia. Guardalo, es siempre el mismo: ${link}`;
      openModal(`Link de pagos · ${r.code}`, sendStep('Link de pagos del chofer', 'Es siempre el mismo link. Los comprobantes que suba aparecen en Hoy para que los confirmes; recién ahí cuenta el pago.', r, text, link));
    },
    uploadProof: async () => {
      const d = await run(() => GET(`/reservations/${r.id}/pay-status`));
      if (!d) return;
      openModal(
        'Subir comprobante',
        `<p class="muted">Para el chofer que no usa el link. Queda en Hoy para confirmar; recién ahí cuenta el pago.</p>${formHtml(
          [
            { name: 'amount', label: 'Importe que transfirió', type: 'number', required: true },
            { name: 'method', label: '¿A qué cuenta?', type: 'select', required: true, options: [...(d.methods.length > 1 ? [['', '']] : []), ...d.methods.map((m) => [m, m])] },
            { type: 'html', html: '<label class="full">Foto o PDF del comprobante<input name="file" type="file" accept="image/*,application/pdf" required/><button class="btn small" type="button" data-camera style="margin-top:6px">📷 Sacar foto</button></label>' },
          ],
          {},
          'Subir',
        )}`,
        async (v) => {
          const f = $('#modal-body form').file.files[0];
          const blob = f.type === 'application/pdf' ? f : await shrinkImage(f);
          const res = await fetch(`/api/reservations/${r.id}/pay-proofs?amount=${encodeURIComponent(v.amount)}&method=${encodeURIComponent(v.method)}`, {
            method: 'POST',
            headers: { 'Content-Type': blob.type || f.type || 'application/octet-stream' },
            credentials: 'same-origin',
            body: blob,
          });
          if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'No se pudo subir. Probá de nuevo.');
          toast('Comprobante subido: confirmalo en Hoy');
          reload();
        },
      );
    },
    statement: async () => {
      if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
      const d = await run(() => GET(`/reservations/${r.id}/pay-status`));
      if (!d) return;
      const { doc, filename } = buildStatementPdf(r, d);
      const file = new File([doc.output('blob')], filename, { type: 'application/pdf' });
      const canShare = navigator.canShare && navigator.canShare({ files: [file] });
      openModal(
        `Resumen de pagos · ${r.code}`,
        `<p class="muted">Lo que pagó y lo que debe <b>${esc(r.customer_name)}</b> hasta hoy.</p>
         <div class="stack" style="gap:10px">
           ${canShare ? '<button class="btn primary" type="button" id="st-share">Compartir el PDF (WhatsApp, email…)</button>' : ''}
           <button class="btn ${canShare ? '' : 'primary'}" type="button" id="st-pdf">Descargar el PDF</button>
         </div>
         <p class="muted" style="margin-top:8px">Desde la computadora, descargalo y adjuntalo en el chat del chofer.</p>`,
      );
      $('#st-pdf').addEventListener('click', () => downloadBlob(file, filename));
      $('#st-share')?.addEventListener('click', () => navigator.share({ files: [file], title: `Resumen de pagos ${r.code}` }).catch(() => {}));
    },
    docsLink: async () => {
      const c = await run(() => POST(`/reservations/${r.id}/docs-link`));
      if (!c) return;
      const link = clientLink('datos', c.docs_token);
      const text = `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Para tu reserva ${r.code} en ${state.settings.company_name} necesitamos tus datos y una foto de tu licencia de conducir y de tu documento. Cargalos acá`, `For your booking ${r.code} at ${state.settings.company_name} we need your details and a photo of your driver license and ID. Please upload them here`)}: ${link}`;
      openModal(`Datos del cliente · ${r.code}`, sendStep('Datos y fotos del carnet', 'El cliente completa lo que falta y saca las fotos desde el celular. Quedan en su ficha, en Fotos y documentos.', r, text, link));
    },
    card: async () => {
      const c = await run(() => POST(`/reservations/${r.id}/card-link`));
      if (!c) return;
      const link = clientLink('tarjeta', c.card_token);
      const text = `${L('Hola', 'Hi')} ${String(r.customer_name || '').split(' ')[0]}! ${L(`Para tu reserva ${r.code} en ${state.settings.company_name}, dejá acá los datos de tu tarjeta`, `For your booking ${r.code} at ${state.settings.company_name}, please leave your card details here`)}: ${link}`;
      openModal(`Tarjeta del cliente · ${r.code}`, sendStep('Dejar la tarjeta', 'Carga los datos desde el celular. Queda guardada la marca, los últimos 4 dígitos, el titular y el vencimiento.', r, text, link));
    },
    pdf: async () => {
      if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
      const photos = await contractPhotos(r);
      let built;
      try {
        built = buildContractPdf(r, photos);
      } catch (e) {
        console.error(e);
        return toast('No se pudo generar el PDF del contrato.', true);
      }
      const blob = built.doc.output('blob');
      downloadBlob(blob, built.filename);
      // Copia archivada en la reserva, en "Fotos y documentación" → Contratos.
      try {
        await uploadFiles(r.id, 'contrato', [new File([blob], built.filename, { type: 'application/pdf' })]);
        toast('Contrato PDF descargado y guardado en la reserva');
      } catch (e) {
        toast(`El PDF se descargó, pero no se pudo guardar una copia en la reserva: ${e.message}`, true);
      }
      reload();
    },
    photos: () =>
      openModal(
        'Agregar fotos o documentos',
        formHtml(
          [
            {
              name: 'stage',
              label: 'Corresponden a',
              type: 'select',
              required: true,
              options: [['entrega', 'Entrega del auto'], ['devolucion', 'Devolución del auto'], ...(strictOn() ? [['firmado', 'Contrato firmado en papel']] : []), ['otro', 'Otros documentos']],
            },
            { name: 'fotos', label: 'Archivos', type: 'photos' },
          ],
          { stage: r.status === 'finalizada' ? 'devolucion' : r.status === 'en_curso' || (r.signature && r.signature.pre_delivery) ? 'entrega' : 'otro' },
          'Subir',
        ),
        async (d, form) => {
          if (!form.fotos.files.length) throw new Error('Elegí al menos una foto o documento');
          await uploadFiles(r.id, d.stage, form.fotos.files);
          reload();
        },
      ),
  };
  // Documentación: se elige la etapa y se abre la ventana de siempre.
  handlers.docs = () => {
    openModal(
      `Documentación · ${r.code}`,
      `<p>¿Para qué es la documentación?</p><div class="actions" style="flex-direction:column;align-items:stretch">${docOptions(r)
        .map(([act, stage, text]) => `<button class="btn" type="button" data-doc-opt="${act}" style="justify-content:flex-start;text-align:left"><b>${stage}</b>&nbsp;· ${esc(text)}</button>`)
        .join('')}</div>${
        !r.express && !choferesMode() && ['pendiente', 'confirmada'].includes(r.status)
          ? '<p class="muted" style="margin-top:10px">La pre entrega aparece solo si la entrega es no presencial. Se marca en Más acciones → Modificar fechas o datos.</p>'
          : ''
      }`,
    );
    $$('[data-doc-opt]').forEach((b) =>
      b.addEventListener('click', () => {
        closeModal();
        handlers[b.dataset.docOpt]();
      }),
    );
  };
  $$('[data-act]', view).forEach((b) => b.addEventListener('click', () => handlers[b.dataset.act]()));
  // Link de firma de un conductor adicional.
  $$('[data-driver-sign]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const c = await run(() => POST(`/reservations/${r.id}/driver-link`, { index: Number(b.dataset.driverSign) }));
      if (!c) return;
      const link = clientLink('firmar', c.token);
      const text = `${L('Hola', 'Hi')} ${c.name.split(' ')[0]}! ${L(`Para la reserva ${r.code} en ${state.settings.company_name}, firmá el contrato como conductor adicional`, `For booking ${r.code} at ${state.settings.company_name}, please sign the agreement as an additional driver`)}: ${link}`;
      openModal(`Firma de ${c.name} · ${r.code}`, sendStep('Link para el conductor', 'Lo firma desde su celular, con el dedo. Mandáselo a él o copiá el link.', r, text, link));
    }),
  );
  // Ajuste driver_charges: corregir el importe o el detalle de un cargo antes de cerrar el contrato.
  $$('[data-edit-charge]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const c = r.charges.find((x) => x.id === Number(b.dataset.editCharge));
      openModal(`Corregir cargo · ${r.code}`, formHtml([{ name: 'amount', label: 'Importe', type: 'number', required: true }, { name: 'description', label: 'Detalle', full: true }], c), async (d) => {
        await PUT(`/reservations/${r.id}/charges/${c.id}`, d);
        toast('Cargo corregido');
        reload();
      });
    }),
  );
  // Ajuste contract_fixes: los cargos de la devolución, hasta que se cierra el contrato.
  const saveLine = (i, amount) => PUT(`/reservations/${r.id}/return-charges/${i}`, { concept: c.charges.lines[i].concept, amount });
  $$('[data-fix-line]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const i = Number(b.dataset.fixLine);
      openModal(`Corregir cargo · ${c.charges.lines[i].concept}`, formHtml([{ name: 'amount', label: 'Importe', type: 'number', required: true }], c.charges.lines[i]), async (d) => {
        await saveLine(i, d.amount);
        toast('Cargo corregido');
        reload();
      });
    }),
  );
  $$('[data-drop-line]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const i = Number(b.dataset.dropLine);
      if (!(await confirmModal({ title: 'Quitar cargo', text: `${c.charges.lines[i].concept}: se saca de lo que debe el cliente.`, ok: 'Quitar', danger: true }))) return;
      run(() => saveLine(i, 0), 'Cargo quitado').then(reload);
    }),
  );
  $$('[data-del-charge]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      if (!(await confirmModal({ title: 'Borrar cargo', text: 'Se saca de lo que debe el chofer.', ok: 'Borrar', danger: true }))) return;
      run(() => DEL(`/reservations/${r.id}/charges/${b.dataset.delCharge}`), 'Cargo borrado').then(reload);
    }),
  );
  $$('[data-cancel-plan]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      if (!(await confirmModal({ title: 'Cortar el plan de pagos', text: 'No se suman más cuotas. Las que ya se sumaron quedan en lo que debe.', ok: 'Cortar', danger: true }))) return;
      run(() => DEL(`/reservations/${r.id}/plans/${b.dataset.cancelPlan}`), 'Plan cortado').then(reload);
    }),
  );
  $('[data-hotel-copy]', view)?.addEventListener('click', () =>
    (navigator.clipboard ? navigator.clipboard.writeText(hotelLink(r)) : Promise.reject()).then(() => toast('Link copiado: mandáselo al cliente'), () => toast(hotelLink(r))),
  );
  wireFiles(view, r, reload);
  $('[data-docs]', view)?.addEventListener('click', () => openDocuments(r.customer_id, r.customer_name));
  // Los datos del cliente también se completan desde la reserva (p. ej. al entregar), sin ir a Clientes.
  $('[data-edit-customer]', view)?.addEventListener('click', async () => {
    const cust = await run(() => GET(`/customers/${r.customer_id}`));
    // Funciones en prueba: desde la reserva no se cambian el nombre, el documento ni el nacimiento ya cargados; eso va por Clientes.
    const locked = proOn() ? ['full_name', 'doc_number', 'birth_date'].filter((f) => cust[f]) : [];
    const fields = CUSTOMER_FIELDS.map((f) => (locked.includes(f.name) ? { ...f, attrs: `${f.attrs || ''} readonly` } : f));
    openModal(`Datos de ${cust.full_name}`, formHtml(fields, cust) + (locked.length ? '<p class="muted">El nombre, el documento y la fecha de nacimiento se cambian desde Clientes.</p>' : ''), async (d) => {
      for (const f of locked) delete d[f];
      await PUT(`/customers/${cust.id}`, d);
      toast('Datos del cliente guardados');
      reload();
    });
    docsButton(cust);
  });
  // Con ?accion=checkout|checkin|pay se abre ese paso directo si el estado lo permite (pay: sólo si queda saldo).
  if (accion) {
    history.replaceState(null, '', `#/reservas/${r.id}`);
    if (accion === 'pay' ? r.balance.pending > 0 : $(`[data-act="${accion}"]`, view)) handlers[accion]();
  }
}, 'detalle');

/* ---------- Voucher de la reserva (PDF, WhatsApp y email) ---------- */
/** Política de devolución de la empresa, en una frase (va en el voucher y en el contrato). */
function refundPolicyText(s = state.settings) {
  const n = (v, d) => (v === '' || v === undefined || v === null || !Number.isFinite(Number(v)) ? d : Number(v));
  const full = n(s.refund_full_hours, 72);
  const partial = Math.min(full, n(s.refund_partial_hours, 24));
  const pct = n(s.refund_partial_pct, 50);
  const dayHours = n(s.cancel_day_fee_hours, 0);
  if (dayHours > 0) {
    const extra = LANG === 'en' ? s.refund_terms_en || s.refund_terms : s.refund_terms;
    return (
      L(
        `Si se cancela con menos de ${dayHours} h de anticipación al retiro se cobra 1 día de alquiler; con más, se devuelve todo lo pagado. Si el cliente no se presenta, no hay devolución.`,
        `If cancelled less than ${dayHours} h before pick-up, 1 rental day is charged; earlier, the full amount paid is refunded. If the customer does not show up, there is no refund.`,
      ) + (extra ? ` ${extra}` : '')
    );
  }
  if (LANG === 'en') {
    const extra = s.refund_terms_en || s.refund_terms;
    return `If cancelled ${full} h or more before pick-up, 100 % of the amount paid is refunded${partial < full ? `; between ${full} and ${partial} h, ${pct} %` : ''}; with less than ${partial} h or if the customer does not show up, there is no refund.${extra ? ` ${extra}` : ''}`;
  }
  const middle = partial < full ? `; entre ${full} y ${partial} h, el ${pct} %` : '';
  return `Si se cancela con ${full} h o más de anticipación al retiro, se devuelve el 100 % de lo pagado${middle}; con menos de ${partial} h o si el cliente no se presenta, no hay devolución.${s.refund_terms ? ` ${s.refund_terms}` : ''}`;
}

/** El detalle del precio, renglón por renglón: lo usan el voucher y la cotización. */
const priceRows = (r, days) => {
  const q = r.pricing || {};
  return (
    agreedRows(r, ' ') ||
    [
      q.base !== undefined ? [`Tarifa ${days}${q.per_day ? ` × ${money(q.per_day)}` : ''}`, money(q.base)] : null,
      q.season_extra ? ['Recargo de temporada', money(q.season_extra)] : null,
      q.promo_discount ? [`Promoción: ${q.promo.name}`, '−' + money(q.promo_discount)] : null,
      q.dynamic_extra ? [`Recargo por alta demanda ${q.dynamic_pct}%`, money(q.dynamic_extra)] : null,
      ...(q.extras || []).map((x) => [`${x.name}${x.quantity > 1 ? ` ×${x.quantity}` : ''}`, money(x.amount)]),
      q.one_way_fee ? ['Devolución en otro lugar', money(q.one_way_fee)] : null,
      q.young_driver_fee ? [`Conductor menor de ${q.young_driver_age} años`, money(q.young_driver_fee)] : null,
      q.after_hours_fee ? ['Fuera de hora', money(q.after_hours_fee)] : null,
      q.no_deposit_fee ? ['Sin depósito', money(q.no_deposit_fee)] : null,
      ...(q.branch_fees || []).map((b) => [`Recargo ${b.name}`, money(b.amount)]),
      q.extra_hours_fee ? [`Horas adicionales (${q.extra_hours})`, money(q.extra_hours_fee)] : null,
      q.discount ? [`Descuento${q.discount_pct ? ` ${q.discount_pct} %` : ''}`, `−${money(q.discount)}`] : null,
      ...taxRows(q, ' '),
    ].filter(Boolean)
  );
};

/** Cotización en PDF (ajuste quote_pdf): no guarda la reserva ni aparta el auto. */
function sendQuote(r) {
  if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const M = 15;
  const days = plural(r.days, 'día', 'días');
  const logo = /^data:image\/(png|jpeg)/.test(state.settings.company_logo || '') ? state.settings.company_logo : null;
  if (logo) {
    const p = doc.getImageProperties(logo);
    const lh = Math.min(16, (p.height / p.width) * 45);
    doc.addImage(logo, p.fileType, M, 9, (p.width / p.height) * lh, lh);
  } else doc.setFont('helvetica', 'bold').setFontSize(16).text(state.settings.company_name || '', M, 20);
  doc.setFont('helvetica', 'bold').setFontSize(12).text('COTIZACIÓN', 210 - M, 19, { align: 'right' });
  doc.setFont('helvetica', 'normal').setFontSize(10).text(fmtD(ymd(new Date())), 210 - M, 25, { align: 'right' });
  const base = { theme: 'grid', margin: { left: M, right: M }, styles: { fontSize: 10, cellPadding: 2, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] }, headStyles: { fillColor: [31, 41, 55], textColor: 255 } };
  table({
    ...base,
    startY: 34,
    columnStyles: { 0: { cellWidth: 45 } },
    head: [['Alquiler', '']],
    body: [...(r.customer_name ? [['Cliente', r.customer_name]] : []), ['Vehículo', `${r.car} o similar`], ['Retiro', `${fmtDT(r.pickup_at)} · ${r.place}`], ['Devolución', `${fmtDT(r.return_at)} (${days})`]],
  });
  table({
    ...base,
    startY: doc.lastAutoTable.finalY + 6,
    columnStyles: { 1: { halign: 'right', cellWidth: 45 } },
    head: [['Precio', '']],
    body: [...priceRows(r, days), [{ content: 'Total', styles: { fontStyle: 'bold' } }, { content: money(r.total), styles: { fontStyle: 'bold' } }], ['Garantía (se devuelve)', money(r.pricing.deposit)]],
  });
  doc.setFontSize(9).setTextColor(90).text('Cotización sin reserva: el precio y el auto quedan sujetos a disponibilidad.', M, doc.lastAutoTable.finalY + 8);
  doc.text([state.settings.company_name, state.settings.company_phone, state.settings.company_email].filter(Boolean).join(' · '), M, 288);
  const file = new File([doc.output('blob')], `cotizacion-${ymd(new Date())}.pdf`, { type: 'application/pdf' });
  const text = [
    `${L('Hola', 'Hi')}${r.customer_name ? ` ${r.customer_name.split(' ')[0]}` : ''}! ${L('Te paso la cotización de', 'Here is your quote from')} ${state.settings.company_name}:`,
    `${r.car} ${L('o similar', 'or similar')}, ${days}`,
    `${L('Retiro', 'Pick-up')}: ${fmtDT(r.pickup_at)}, ${r.place}`,
    `${L('Devolución', 'Return')}: ${fmtDT(r.return_at)}`,
    `Total: ${money(r.total)}. ${L('Garantía', 'Deposit')}: ${money(r.pricing.deposit)}`,
  ].join('\n');
  const phone = r.customer_phone.replace(/\D/g, '');
  const canShare = navigator.canShare && navigator.canShare({ files: [file] });
  openModal(
    'Cotización en PDF',
    `<p class="muted" style="margin-top:0">No guarda la reserva ni aparta el auto. Total: <b>${money(r.total)}</b>.</p>
     <div class="stack" style="gap:10px">
       ${canShare ? '<button class="btn primary" type="button" id="q-share">Compartir el PDF (WhatsApp, email…)</button>' : ''}
       <button class="btn ${canShare ? '' : 'primary'}" type="button" id="q-pdf">Descargar el PDF</button>
       <a class="btn" href="https://wa.me/${phone}?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">WhatsApp${phone ? ` a ${esc(r.customer_phone)}` : ' (elegís el contacto)'}</a>
       <a class="btn" href="mailto:${encodeURIComponent(r.customer_email || '')}?subject=${encodeURIComponent(`${L('Cotización', 'Quote')} · ${state.settings.company_name}`)}&body=${encodeURIComponent(text)}">Email${r.customer_email ? ` a ${esc(r.customer_email)}` : ''}</a>
     </div>
     <p class="muted" style="margin-top:8px">Por WhatsApp o email desde la computadora va el mensaje con los datos: para mandar también el PDF, descargalo y adjuntalo.</p>`,
  );
  $('#q-pdf').addEventListener('click', () => downloadBlob(file, file.name));
  $('#q-share')?.addEventListener('click', () => navigator.share({ files: [file], title: L('Cotización', 'Quote'), text }).catch(() => {}));
}

/** Datos del voucher en texto plano, por secciones: los usan el PDF (contract-pdf.js) y el email. */
function voucherLines(r) {
  const s = state.settings;
  const q = r.pricing || {};
  const d = (v) => (v ? `${String(v).slice(8, 10)}/${String(v).slice(5, 7)}/${String(v).slice(0, 4)}` : '');
  const dt = (v) => (v ? `${d(v)} ${String(v).slice(11, 16)}` : '');
  const days = `${r.days} día${r.days === 1 ? '' : 's'}`;
  const vehicle = `Categoría ${r.category_code} · ${r.category_name}${
    r.vehicle_plate ? ` · ${r.vehicle_brand || ''} ${r.vehicle_model || ''} placa ${r.vehicle_plate}`.replace(/\s+/g, ' ') : ' (el auto se asigna al retirar)'
  }`;
  const price = [
    ...priceRows(r, days),
    ['Total', money(r.balance.due)],
    ['Pagado', money(r.balance.paid)],
    ['Saldo a pagar', money(r.balance.pending)],
  ].filter(Boolean);
  const sections = [
    { title: 'Reserva', rows: [['Código', r.code], ['Estado', STATUS_LABEL[r.status] || r.status]] },
    {
      title: r.customer_no_drive ? 'Cliente (titular)' : 'Cliente y conductor',
      rows: [
        ['Nombre', r.customer_name],
        r.customer_doc ? ['Documento', `${docTypeOf(r.customer_doc_type)} ${r.customer_doc}`] : null,
        r.customer_phone ? ['Teléfono', r.customer_phone] : null,
        r.customer_email ? ['Email', r.customer_email] : null,
        r.customer_no_drive
          ? ['Conductor', (r.drivers || []).map((x) => `${x.full_name}${x.license_number ? ` · licencia ${x.license_number}` : ''}`).join('; ') || 'A confirmar']
          : ['Conductor', r.customer_license ? `El titular · licencia ${r.customer_license}${r.customer_license_expiry ? ` (vence ${d(r.customer_license_expiry)})` : ''}` : 'El titular · traer la licencia al retirar'],
      ].filter(Boolean),
    },
    {
      title: 'Alquiler',
      rows: [
        ['Vehículo', vehicle],
        ['Retiro', `${dt(r.pickup_at)} · ${r.pickup_branch_name || ''}`],
        r.pickup_branch_hours ? ['Horarios', r.pickup_branch_hours] : null,
        ['Devolución', `${dt(r.return_at)} · ${r.return_branch_name || ''}`],
        r.hotel && r.hotel.address ? ['Dirección del hotel', r.hotel.address] : null,
        r.hotel && r.hotel.notes ? ['Indicaciones', r.hotel.notes] : null,
        ['Duración', days],
        ['Kilometraje', q.km_included ? `${num(q.km_included)} km incluidos` : 'Libre'],
        resInsurance(r) ? ['Seguro', `${resInsurance(r).name}${deductibleText(resInsurance(r))}`] : null,
        ['Adicionales', resAddons(r).map((x) => x.name).join(', ') || 'Ninguno'],
        ...(r.flight ? [['Vuelo', r.flight]] : []),
      ].filter(Boolean),
    },
    { title: 'Precio', rows: price },
    ...(Number(r.deposit) > 0 ? [{ title: 'Garantía', rows: [['Depósito', s.deposit_terms ? `${money(r.deposit)}. ${s.deposit_terms}` : `${money(r.deposit)} (se toma al retirar el auto y se devuelve al entregarlo en las mismas condiciones)`]] }] : []),
  ];
  return {
    sections,
    statusLine: r.status === 'pendiente' ? 'Pendiente de confirmación' : r.status === 'en_curso' ? 'Alquiler en curso' : 'Reserva confirmada',
    // Con texto propio de garantía (deposit_terms) la agencia dice cómo la toma: no se pide tarjeta de crédito.
    requirements: `Licencia de conducir vigente${s.deposit_terms ? ' y documento o pasaporte' : ', documento o pasaporte y tarjeta de crédito para la garantía'}. Edad mínima: ${Number(s.min_driver_age) || 21} años.`,
    policy: refundPolicyText(s),
    company: [s.company_name, s.company_tax_id ? `${taxIdLabel()} ${s.company_tax_id}` : '', s.company_address, s.company_phone && `Tel. ${s.company_phone}`].filter(Boolean).join(' · '),
  };
}

const voucherIntro = (r) => {
  const first = String(r.customer_name || '').split(' ')[0];
  return r.status === 'pendiente'
    ? `Hola ${first}, recibimos tu reserva en ${state.settings.company_name}. Te avisamos apenas esté confirmada.`
    : `Hola ${first}, te confirmamos tu reserva en ${state.settings.company_name}.`;
};

/** Mensaje de WhatsApp: corto, con lo esencial. El detalle completo va en el PDF y el email. */
function voucherWhatsapp(r) {
  const v = voucherLines(r);
  const get = (title, key) => (v.sections.find((x) => x.title === title).rows.find(([k]) => k === key) || [])[1];
  const p = refundPolicyText({ ...state.settings, refund_terms: '' }).replace(/^Si se cancela con /, 'con ');
  // Texto propio de la agencia (Configuración): reemplaza al mensaje de Floty; lo que va entre llaves se completa con los datos de la reserva.
  const own = String(state.settings.voucher_text || '').trim();
  if (own) {
    const data = {
      nombre: String(r.customer_name || '').split(' ')[0],
      reserva: r.code,
      estado: get('Reserva', 'Estado'),
      retiro: get('Alquiler', 'Retiro'),
      devolucion: `${get('Alquiler', 'Devolución')} (${get('Alquiler', 'Duración')})`,
      auto: `${r.category_name}${r.vehicle_plate ? ` · ${[r.vehicle_brand, r.vehicle_model].filter(Boolean).join(' ')}` : ''}`,
      seguro: resInsurance(r) ? get('Alquiler', 'Seguro') : '',
      total: money(r.balance.due),
      pagado: money(r.balance.paid),
      saldo: money(r.balance.pending),
      garantia: money(r.deposit),
      empresa: state.settings.company_name || '',
      telefono: state.settings.company_phone || '',
      cancelacion: p,
    };
    return own.replace(/\{(\w+)\}/g, (m, k) => (k in data ? String(data[k] ?? '') : m)).trim();
  }
  return [
    voucherIntro(r),
    '',
    `Reserva ${r.code} (${get('Reserva', 'Estado')})`,
    `Retiro: ${get('Alquiler', 'Retiro')}`,
    `Devolución: ${get('Alquiler', 'Devolución')} (${get('Alquiler', 'Duración')})`,
    ...(r.hotel && r.hotel.address ? [`Dirección del hotel: ${r.hotel.address}`] : []),
    `Auto: categoría ${r.category_code} · ${r.category_name}`,
    ...(resInsurance(r) ? [`Seguro: ${get('Alquiler', 'Seguro')}`] : []),
    `Total ${money(r.balance.due)} · Pagado ${money(r.balance.paid)} · Saldo ${money(r.balance.pending)}`,
    ...(Number(r.deposit) > 0 ? [`Garantía: ${money(r.deposit)} (se devuelve al entregar el auto)`] : []),
    '',
    state.settings.deposit_terms ? 'Traé licencia de conducir y documento.' : 'Traé licencia de conducir, documento y tarjeta de crédito.',
    `Cancelación: ${p}`,
    state.settings.company_phone ? `Consultas: ${state.settings.company_phone}` : '',
  ]
    .map(trDoc)
    .join('\n')
    .trim();
}

/** Email: el voucher completo en texto. */
function voucherEmail(r) {
  const v = voucherLines(r);
  return [
    voucherIntro(r),
    ...v.sections.flatMap((sec) => ['', sec.title.toUpperCase(), ...sec.rows.map(([k, val]) => `${k}: ${val}`)]),
    '',
    'PARA RETIRAR EL AUTO',
    v.requirements,
    '',
    'CANCELACIÓN Y DEVOLUCIONES',
    v.policy,
    '',
    v.company,
  ]
    .map(trDoc)
    .join('\n')
    .trim();
}

function sendVoucher(r) {
  if (!window.jspdf) return toast('No se pudo cargar el generador de PDF. Recargá la página e intentá de nuevo.', true);
  const { doc, filename } = buildVoucherPdf(r);
  const file = new File([doc.output('blob')], filename, { type: 'application/pdf' });
  const text = voucherWhatsapp(r);
  const emailText = voucherEmail(r);
  // WhatsApp necesita el número con código de país, sin signos: +507 6123 4567 → 50761234567.
  const phone = String(r.customer_phone || '').replace(/\D/g, '');
  const wa = `https://wa.me/${phone}?text=${encodeURIComponent(text)}`;
  const mail = `mailto:${encodeURIComponent(r.customer_email || '')}?subject=${encodeURIComponent(trDoc(`Voucher de tu reserva ${r.code} · ${state.settings.company_name}`))}&body=${encodeURIComponent(emailText)}`;
  const canShare = navigator.canShare && navigator.canShare({ files: [file] });
  openModal(
    `Enviar voucher · ${r.code}`,
    `<p class="muted">Elegí cómo mandárselo a <b>${esc(r.customer_name)}</b>. Por WhatsApp va un resumen corto; el email y el PDF llevan el voucher completo.</p>
     <div class="stack" style="gap:10px">
       ${canShare ? '<button class="btn primary" type="button" id="v-share">Compartir el PDF (WhatsApp, email…)</button>' : ''}
       ${
         // Con el WhatsApp de la agencia conectado (Callbell o Meta) sale solo, igual que el contrato y los links de pago.
         state.settings.whatsapp_api && phone
           ? `<button class="btn ${canShare ? '' : 'primary'}" type="button" data-wa-send="${r.id}" data-text="${esc(text)}" id="v-wa">WhatsApp a ${esc(r.customer_phone)}</button><a class="muted" href="${esc(wa)}" target="_blank" rel="noopener"><small>o mandarlo desde tu WhatsApp</small></a>`
           : `<a class="btn ${canShare ? '' : 'primary'}" href="${esc(wa)}" target="_blank" rel="noopener" id="v-wa">WhatsApp${phone ? ` a ${esc(r.customer_phone)}` : ' (elegís el contacto)'}</a>`
       }
       ${hideEmail() && !r.customer_email ? '' : `<a class="btn" href="${esc(mail)}" id="v-mail">Email${r.customer_email ? ` a ${esc(r.customer_email)}` : ' (falta el email del cliente)'}</a>`}
       <button class="btn" type="button" id="v-pdf">Descargar el PDF</button>
     </div>
     ${phone && phone.length < 11 ? '<p class="error">El teléfono parece no tener código de país (por ejemplo 54 9 para Argentina): WhatsApp puede no encontrarlo.</p>' : ''}
     <details class="more-opts" style="margin-top:12px"><summary>Ver el mensaje de WhatsApp</summary><pre class="snippet" style="white-space:pre-wrap">${esc(text)}</pre></details>
     <p class="muted" style="margin-top:8px">Por WhatsApp o email desde la computadora va el mensaje; si querés mandar también el PDF, descargalo y adjuntalo.</p>`,
  );
  $('#v-pdf').addEventListener('click', () => downloadBlob(file, filename));
  $('#v-share')?.addEventListener('click', () => navigator.share({ files: [file], title: `Voucher ${r.code}`, text }).catch(() => {}));
}

const LOG_LABEL = {
  firma_pedida: 'Firma pedida al cliente',
  firma_cliente: 'El cliente firmó el contrato',
  firma_anulada: 'Firma anulada: la reserva cambió',
  firma_conductor_pedida: 'Link de firma para un conductor adicional',
  firma_conductor: 'Un conductor adicional firmó el contrato',
  tarjeta_dejada: 'El cliente dejó su tarjeta',
  creada: 'Reserva creada',
  modificada: 'Reserva modificada',
  confirmada: 'Confirmada',
  cancelada: 'Cancelada',
  no_show: 'No se presentó',
  pendiente: 'Reabierta',
  vehiculo_asignado: 'Vehículo asignado',
  cotizaciones_canceladas: 'Cotizaciones canceladas por esta reserva',
  recordatorio_enviado: 'Recordatorio de entrega enviado',
  recordatorio_fallido: 'El recordatorio no se pudo mandar',
  whatsapp_no_entregado: 'WhatsApp no entregó el mensaje',
  vehiculo_intercambiado: 'Auto intercambiado',
  entregado: 'Auto entregado',
  devuelto: 'Auto devuelto',
  baja: 'Baja del chofer',
  turno_cambiado: 'Pasó a otro turno',
  cubre_asignado: 'Cubre asignado',
  cubre_terminado: 'Cubre terminado',
  dia_libre_cambiado: 'Día libre cambiado',
  extendida: 'Alquiler extendido',
  lugares_cambiados: 'Lugar de retiro o devolución cambiado',
  nota: 'Nota',
  titular_conductores: 'Titular y conductores',
  contrato_pendiente: 'Contrato pendiente de cierre',
  contrato_cerrado: 'Contrato cerrado',
  link_de_pago: 'Link de pago del banco',
  pago: 'Pago registrado',
  devolucion: 'Devolución de dinero',
  garantia: 'Garantía recibida',
  devolucion_garantia: 'Garantía devuelta',
  archivo_subido: 'Archivo subido',
  archivo_borrado: 'Archivo borrado',
  factura_emitida: 'Factura emitida',
  devolucion_calculada: 'Devolución según la política',
  renovado: 'Se renovó solo',
  cargo: 'Multa o cargo',
  cargo_borrado: 'Cargo borrado',
  cargo_editado: 'Cargo corregido',
  tarifa_corregida: 'Tarifa corregida',
  recibido_sin_inspeccion: 'Auto recibido, falta la inspección',
  garantia_descontada: 'Descuento de la garantía',
  pago_anulado: 'Movimiento anulado',
  devolucion_deshecha: 'Devolución deshecha: el alquiler sigue en curso',
  cambio_turno: 'Turno finalizado',
  cambio_auto: 'Cambio de auto',
  lectura_km: 'Lectura de km',
  dias_descontados: 'Días descontados',
  dias_sumados: 'Días sumados',
  comprobante_subido: 'Comprobante de pago subido',
};
const DETAIL_KEY = { porcentaje: 'porcentaje', devolver: 'a devolver', pagado: 'pagado', regla: 'cancelación', factura: 'factura', modo: 'modo', status: 'estado', source: 'origen', contrato: 'contrato', km: 'km', combustible: 'combustible', cargos: 'cargos', km_devuelto: 'km al devolver', combustible_devuelto: 'combustible al devolver', km_salida: 'km del nuevo', combustible_salida: 'combustible del nuevo' };

function logDetail(d) {
  if (!d) return '';
  try {
    const o = JSON.parse(d);
    return typeof o === 'object' && o
      ? Object.entries(o)
          .map(([k, v]) => `${DETAIL_KEY[k] || k}: ${k.startsWith('combustible') ? `${v}/8` : ['cargos', 'devolver', 'pagado', 'importe'].includes(k) ? money(v) : k === 'porcentaje' ? `${v} %` : STATUS_LABEL[v] || v}`)
          .join(' · ')
      : String(o);
  } catch {
    return d;
  }
}

/** Facturas de la reserva. Las de prueba se marcan bien a la vista: no tienen validez fiscal. */
function invoicesCardHtml(r) {
  if (!(r.invoices || []).length) return '';
  return `<div class="card"><h2>Factura</h2>${r.invoices
    .map(
      (i) => `<dl class="info">
        <dt>Comprobante</dt><dd><b>${esc(i.type_name)} ${i.provider === 'arca' ? `${String(i.point_of_sale).padStart(5, '0')}-${String(i.number).padStart(8, '0')}` : `N° ${i.number}`}</b>
          <span class="badge b-pendiente">PRUEBA · ${i.mode === 'simulado' ? 'simulada' : 'homologación'} · sin validez fiscal</span></dd>
        <dt>${i.provider === 'arca' ? 'CAE' : 'Track ID'}</dt><dd>${esc(i.auth_code || '—')}${i.auth_due ? ` <small class="muted">vence ${fmtD(i.auth_due)}</small>` : ''}</dd>
        <dt>Cliente</dt><dd>${esc(i.customer_name)} ${i.customer_doc ? `<small class="muted">${esc(i.customer_doc)}</small>` : ''}</dd>
        <dt>Importe</dt><dd>Neto ${money(i.net)} · ${esc(taxName())} ${money(i.tax)} · <b>Total ${money(i.total)}</b></dd>
        <dt>Fecha</dt><dd>${fmtD(stampLocal(i.created_at))}</dd>
      </dl>`,
    )
    .join('')}</div>`;
}

/* ---------- Fotos y documentación del alquiler ---------- */
const STAGE_LABEL = { turno: 'Cambios de turno', cambio_auto: 'Cambios de auto', entrega: 'Entrega', devolucion: 'Devolución', contrato: 'Contratos', firmado: 'Contrato firmado en papel', otro: 'Otros documentos', comprobante: 'Comprobantes de pago del chofer' };

/**
 * Cargos sueltos de la reserva (conductor adicional y otros): están en el saldo, así que también van en el contrato,
 * y el total final los incluye. En modo choferes no: ahí las multas y cargos tienen su propia sección.
 */
function looseCharges(r) {
  const c = r.contract;
  const lines = choferesMode() ? [] : (r.charges || []).map((x) => ({ concept: x.description || 'Cargo adicional', amount: x.amount }));
  const base = c && c.final_total !== null && c.final_total !== undefined ? c.final_total : r.total;
  return { lines, final: Math.round((base + lines.reduce((a, l) => a + l.amount, 0)) * 100) / 100 };
}

/**
 * Autos que se pueden entregar hoy en una reserva: los libres en sus fechas que no tiene otro cliente.
 * Con el ajuste fleet_by_branch el servidor ya manda sólo los de la sucursal del usuario, y el auto reservado
 * no se ofrece si está en otra sucursal o todavía alquilado.
 */
async function deliverable(r) {
  const strict = settingOn('fleet_by_branch');
  const list = (await GET(`/reservations/${r.id}/available-vehicles`)).filter((v) => v.status !== 'alquilado' || (!strict && v.id === r.vehicle_id));
  if (!strict && r.vehicle_id && !list.some((v) => v.id === r.vehicle_id)) list.unshift({ id: r.vehicle_id, plate: r.vehicle_plate, brand: r.vehicle_brand, model: r.vehicle_model, km: '' });
  return list;
}

/** Ajuste plate_search: arriba de la lista de autos, un campo para escribir la placa; la lista se achica a los que coinciden. */
const plateSearchField = () =>
  settingOn('plate_search')
    ? [{ type: 'html', html: '<label class="full">Buscar por placa<input id="plate-find" autocomplete="off" placeholder="Escribí la placa"/><small class="field-error hidden" id="plate-none">No hay un auto libre con esa placa.</small></label>' }]
    : [];
function plateSearch(list) {
  const box = $('#modal-body #plate-find');
  const sel = $('#modal-body [name=vehicle_id]');
  if (!box) return;
  const norm = (s) => String(s).replace(/[^a-z0-9]/gi, '').toUpperCase();
  box.addEventListener('input', () => {
    const q = norm(box.value);
    const hits = [...sel.options].filter((o) => {
      const v = list.find((x) => x.id === Number(o.value));
      o.hidden = Boolean(q) && !(v && norm(v.plate).includes(q));
      return !o.hidden;
    });
    $('#plate-none').classList.toggle('hidden', hits.length > 0);
    if (hits.length && sel.selectedOptions[0].hidden) {
      sel.value = hits[0].value;
      sel.dispatchEvent(new Event('change'));
    }
  });
}

/** Controles estrictos: si falta algo para abrir el contrato (pagos, garantía, documentos, firma), lo dice y no abre la ventana de entrega. */
async function openBlocked(r, query = '') {
  if (!strictOn()) return false;
  const { missing } = await GET(`/reservations/${r.id}/open-missing${query}`);
  if (!missing.length) return false;
  openModal(`No se puede entregar todavía · ${r.code}`, `<p>Antes de abrir el contrato falta:</p><ul>${missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul>`);
  return true;
}

const catalogPhotoSrc = (table, row) => `/api/${table}/${row.id}/photo?v=${encodeURIComponent(row.photo)}`;

/** Foto de un auto o de una categoría, al pie del formulario de editar: se guarda al elegirla (no espera al "Guardar") y reemplaza a la anterior. */
function catalogPhotoField(table, row, label, onChange = () => {}) {
  const box = document.createElement('div');
  box.className = 'full';
  const paint = () => {
    box.innerHTML = `<span class="muted">${esc(label)}</span>
      <div style="display:flex;gap:8px;align-items:center;margin-top:4px">${row.photo ? `<img alt="Foto" style="height:72px;max-width:140px;object-fit:cover;border-radius:8px" src="${catalogPhotoSrc(table, row)}">` : ''}
      <label class="btn small">${row.photo ? 'Cambiar foto' : 'Elegir foto'}<input type="file" accept="image/*" hidden></label>
      ${row.photo ? '<button type="button" class="btn small" data-photo-off>Quitar</button>' : ''}</div>`;
  };
  const done = (photo, message) => {
    row.photo = photo;
    paint();
    onChange();
    toast(message);
  };
  box.addEventListener('change', (e) =>
    run(async () => {
      const file = e.target.files[0];
      if (!file) return;
      toast('Subiendo…');
      const blob = await shrinkImage(file, 800, 0.6); // se ve chica: 800 px alcanzan y la página de reservas carga rápido
      const res = await fetch(`/api/${table}/${row.id}/photo`, { method: 'POST', headers: { 'Content-Type': blob.type || file.type || 'application/octet-stream' }, credentials: 'same-origin', body: blob });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'No se pudo subir la foto');
      done((await res.json()).photo, 'Foto guardada');
    }),
  );
  box.addEventListener('click', (e) => {
    if (e.target.closest('[data-photo-off]')) run(async () => (await DEL(`/${table}/${row.id}/photo`), done(null, 'Foto quitada')));
  });
  paint();
  $('#modal-body .form-grid').append(box);
}

/**
 * Achica las fotos antes de subirlas: 1280 px en el lado largo, JPEG 0,6 (~100 KB; se sigue viendo un rayón y se lee un DNI).
 * Las del celular pesan varios MB y el servidor no acepta fotos de más de 1 MB. Los PDF van tal cual.
 */
async function shrinkImage(file, max = 1280, quality = 0.6) {
  if (!/^image\/(jpeg|png|webp|heic|heif)$/.test(file.type) || !window.createImageBitmap) return file;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const scale = Math.min(1, max / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 150 * 1024) return file;
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale);
    c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise((res) => c.toBlob(res, 'image/jpeg', quality));
    return blob && blob.size < file.size ? blob : file;
  } catch {
    return file;
  }
}

/**
 * No se entrega ni se recibe un auto sin fotos: las elegidas se suben antes de guardar,
 * y si no hay ninguna (ni subida antes por el auxiliar) se avisa y el formulario queda abierto.
 */
async function photosFirst(r, stage, form, optional = false) {
  const have = (r.files || []).some((f) => f.stage === stage && f.mime.startsWith('image/'));
  if (!have && !form.fotos.files.length) {
    if (optional) return true;
    toast('Faltan las fotos del auto: sacá al menos una', true);
    return false;
  }
  await uploadFiles(r.id, stage, form.fotos.files);
  return true;
}

async function uploadFiles(reservationId, stage, fileList) {
  const files = [...(fileList || [])];
  if (!files.length) return [];
  let done = 0;
  const ids = [];
  for (const f of files) {
    toast(`Subiendo ${done + 1} de ${files.length}…`);
    if (f.type.startsWith('video/') && f.size > MAX_VIDEO_MB * 1024 * 1024) throw new Error(`${f.name}: el video pesa más de ${MAX_VIDEO_MB} MB. Grabalo más corto (unos 20 segundos).`);
    const blob = await shrinkImage(f);
    const type = blob.type || f.type || 'application/octet-stream';
    const name = blob === f ? f.name : f.name.replace(/\.[^.]+$/, '') + '.jpg';
    const res = await fetch(`/api/reservations/${reservationId}/files?stage=${stage}&name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { 'Content-Type': type },
      credentials: 'same-origin',
      body: blob,
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(`${f.name}: ${data.error || (res.status === 413 ? 'el archivo es demasiado grande' : `error ${res.status}`)}`);
    }
    ids.push((await res.json().catch(() => ({}))).id);
    done++;
  }
  toast(`${done} archivo${done > 1 ? 's' : ''} guardado${done > 1 ? 's' : ''}`);
  return ids;
}

/** Las fotos piden sesión: se descargan con la cookie y se muestran como blob. */
const fileUrls = new Map();
async function fileUrl(id) {
  if (fileUrls.has(id)) return fileUrls.get(id);
  const res = await fetch(`/api/files/${id}`, { credentials: 'same-origin' });
  if (!res.ok) throw new Error('No se pudo abrir el archivo');
  const url = URL.createObjectURL(await res.blob());
  fileUrls.set(id, url);
  return url;
}

function filesCardHtml(r) {
  r.files = r.files || [];
  const groups = ['entrega', 'turno', 'cambio_auto', 'devolucion', 'contrato', 'firmado', 'otro', 'comprobante']
    .map((stage) => {
      const list = r.files.filter((f) => f.stage === stage);
      if (!list.length && !['entrega', 'devolucion'].includes(stage)) return '';
      return `<h3 style="margin-top:12px">${STAGE_LABEL[stage]} <small class="muted">(${list.length})</small></h3>
        <div class="thumbs">${
          list.length
            ? list
                .map(
                  (f) =>
                    `<button type="button" class="thumb" data-file="${f.id}" title="${esc(f.name)} · ${esc(f.created_at.slice(0, 16))}">${
                      f.mime.startsWith('image/') ? `<img alt="${esc(f.name)}" data-thumb="${f.id}"/>` : `<span>${fileWord(f)}</span>`
                    }</button>`,
                )
                .join('')
            : '<span class="muted">Sin fotos todavía.</span>'
        }</div>`;
    })
    .join('');
  return `<div class="card"><h2>Documentación</h2>${docStagesHtml(r)}${groups}
    <div class="actions no-print" style="margin-top:12px"><button class="btn" data-act="docs">+ Documentación</button></div></div>`;
}

/** Etapas de la documentación del alquiler. La pre-entrega aparece sólo con entrega no presencial (express). */
function docStages(r) {
  const c = r.contract;
  const pre = r.signature && r.signature.pre_delivery;
  const stages = [];
  if (r.express && !choferesMode())
    stages.push({ label: 'Pre entrega', done: Boolean(r.customer_license && pre), state: [r.customer_license ? '' : 'faltan los datos del cliente', pre ? '' : 'faltan las fotos del auto'].filter(Boolean).join(' y ') });
  stages.push({ label: 'Entrega', done: Boolean(c), state: c ? 'hecha' : 'pendiente' });
  stages.push({ label: 'Devolución', done: Boolean(c && c.in_at), state: c && c.in_at ? 'hecha' : 'pendiente' });
  return stages;
}

function docStagesHtml(r) {
  return `<dl class="info">${docStages(r)
    .map((s) => `<dt>${s.label}</dt><dd>${s.done ? `${ICON.check}${s.label === 'Pre entrega' ? 'completa' : s.state}` : `<span class="${s.label === 'Pre entrega' ? 'error' : 'muted'}">${esc(s.state.charAt(0).toUpperCase() + s.state.slice(1))}</span>`}</dd>`)
    .join('')}</dl>`;
}

/** Lo que se puede cargar ahora, según la etapa: cada opción abre la ventana que ya existe para eso. */
function docOptions(r) {
  const opts = [];
  const open = ['pendiente', 'confirmada'].includes(r.status);
  if (r.express && !choferesMode() && open) {
    opts.push(['docsLink', 'Pre entrega', 'Entrega no presencial: le mandás al cliente un link para que cargue sus datos y las fotos del carnet']);
    if (r.status === 'confirmada') opts.push(['preDelivery', 'Pre entrega', 'Entrega no presencial: fotos y estado del auto en el lugar donde lo dejás']);
  }
  if (open) opts.push(['checkout', 'Entrega', 'Entrega presencial: le das el auto al cliente en mano y cargás fotos, km y combustible']);
  if (r.status === 'en_curso') {
    opts.push(['checkin', 'Devolución', 'Cuando el cliente trae el auto y vos estás: fotos, km, combustible y daños']);
    if (!choferesMode()) opts.push(['returnPhotos', 'Devolución', 'Si no vas a estar cuando lo devuelve: le mandás un link para que saque las fotos']);
  }
  opts.push(['photos', 'Otros', 'Cualquier otro papel o foto: multas, siniestros, comprobantes']);
  return opts;
}

function wireFiles(view, r, reload) {
  $$('[data-thumb]', view).forEach((img) =>
    fileUrl(Number(img.dataset.thumb))
      .then((u) => (img.src = u))
      .catch(() => (img.alt = 'No disponible')),
  );
  $$('[data-file]', view).forEach((b) =>
    b.addEventListener('click', async () => {
      const f = r.files.find((x) => x.id === Number(b.dataset.file));
      const url = await run(() => fileUrl(f.id));
      openModal(
        `${STAGE_LABEL[f.stage]} · ${f.name}`,
        `${f.mime.startsWith('image/') ? `<img src="${url}" alt="${esc(f.name)}" style="width:100%;border-radius:8px"/>` : f.mime.startsWith('video/') ? `<video src="${url}" controls playsinline style="width:100%;border-radius:8px"></video>` : '<p>Documento PDF.</p>'}
         <p class="muted">Subido el ${fmtDT(stampLocal(f.created_at))}${f.user_name ? ` por ${esc(f.user_name)}` : ''}.</p>
         <div class="actions"><a class="btn" href="${url}" target="_blank" rel="noopener">Abrir en otra pestaña</a>
         ${f.shared ? '' : '<button class="btn danger" type="button" id="file-del">Borrar</button>'}</div>${f.shared ? '<p class="muted">Foto del cambio de turno, guardada en el alquiler del chofer titular.</p>' : ''}`,
      );
      $('#file-del')?.addEventListener('click', async () => {
        if (!(await confirmModal({ title: 'Borrar archivo', text: 'La foto o el documento se borra de la reserva.', ok: 'Borrar', danger: true }))) return;
        await run(() => DEL(`/files/${f.id}`), 'Archivo borrado');
        closeModal();
        reload();
      });
    }),
  );
}

/* ---------- Documentación del cliente ---------- */
const DOC_KINDS = [
  ['carnet_frente', 'Licencia de conducir · frente'],
  ['carnet_dorso', 'Licencia de conducir · dorso'],
  ['dni_frente', 'Documento o cédula · frente'],
  ['dni_dorso', 'Documento o cédula · dorso'],
  ['pasaporte', 'Pasaporte (hoja con la foto)'],
];
const docLabel = (d) => (d.kind === 'conductor' ? `${L('Conductor', 'Driver')}: ${d.name}` : (DOC_KINDS.find(([k]) => k === d.kind) || [])[1] || d.kind);
/** En "Editar cliente": guarda lo cargado y abre sus fotos (licencias, DNI o cédula, pasaporte y otros conductores). */
function docsButton(cust) {
  const form = $('#modal-body form');
  if (!form) return;
  form.insertAdjacentHTML(
    'afterbegin',
    `<div class="full notice" style="display:flex;gap:10px;align-items:center;flex-wrap:wrap"><span style="flex:1">${L('Fotos de la licencia, documento o cédula, pasaporte y de otros conductores.', 'Photos of the licence, ID card, passport and other drivers.')}</span>
      <button type="button" class="btn small" data-open-docs>${L('Fotos y documentos', 'Photos and documents')}</button></div>`,
  );
  $('[data-open-docs]', form).addEventListener('click', async () => {
    await run(() => PUT(`/customers/${cust.id}`, formData(form)));
    openDocuments(cust.id, form.full_name ? form.full_name.value : cust.full_name);
  });
}

/** Fotos para el contrato: la documentación del cliente y las fotos del auto cargadas para la entrega, achicadas. */
async function contractPhotos(r) {
  const docs = await GET(`/customers/${r.customer_id}/documents`).catch(() => []);
  const list = [
    ...docs.filter((d) => d.mime.startsWith('image/')).map((d) => ({ url: `/api/documents/${d.id}`, label: docLabel(d) })),
    ...(r.files || []).filter((f) => f.stage === 'entrega' && f.mime.startsWith('image/')).map((f) => ({ url: `/api/files/${f.id}`, label: L('Auto en la entrega', 'Car at pick-up') })),
  ];
  const out = [];
  for (const p of list.slice(0, 24)) {
    try {
      const blob = await (await fetch(p.url, { credentials: 'same-origin' })).blob();
      const img = await createImageBitmap(blob);
      const k = Math.min(1, 700 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      out.push({ label: p.label, src: c.toDataURL('image/jpeg', 0.75), w: c.width, h: c.height });
    } catch {
      // una foto que el navegador no puede abrir (p. ej. HEIC) no frena el contrato
    }
  }
  return out;
}

/** Los documentos de la persona: se cargan una vez y se ven desde todas sus reservas. Subir otro reemplaza al anterior. */
async function openDocuments(customerId, name) {
  const docs = await GET(`/customers/${customerId}/documents`);
  const slot = ([kind, label], d = docs.find((x) => x.kind === kind)) => {
    return `<div class="doc-slot" data-kind="${kind}">
      <b>${label}</b>
      ${d ? `<button type="button" class="thumb" data-open="${d.id}" title="Ver">${d.mime.startsWith('image/') ? `<img alt="${label}" data-doc-img="${d.id}"/>` : '<span>PDF</span>'}</button>` : '<div class="thumb empty"><span>Falta</span></div>'}
      <div class="actions"><label class="btn small">${d ? 'Cambiar' : 'Subir foto'}<input type="file" accept="image/*,application/pdf" hidden data-up></label>
      ${d ? `<button type="button" class="btn small danger" data-del="${d.id}">Borrar</button>` : ''}</div>
    </div>`;
  };
  const drivers = docs.filter((d) => d.kind === 'conductor');
  openModal(
    `Documentación · ${name}`,
    `<p class="muted">Se cargan una vez y quedan en la ficha del cliente para todos sus alquileres. Salen también en el pre-contrato y en el contrato.</p>
    <div class="doc-slots">${DOC_KINDS.map((k) => slot(k)).join('')}</div>
    <h3 style="margin-top:18px">Otros conductores</h3>
    <p class="muted">Si maneja más de una persona: el nombre y una foto de su licencia.</p>
    ${drivers.length ? `<div class="doc-slots">${drivers.map((d) => slot(['conductor', esc(d.name)], d)).join('')}</div>` : ''}
    <div class="actions" data-kind="conductor" style="margin-top:10px"><input id="driver-name" maxlength="80" placeholder="Nombre y apellido del conductor" style="flex:1;min-width:200px"/>
      <label class="btn small">Agregar su licencia<input type="file" accept="image/*,application/pdf" hidden data-up></label></div>`,
  );
  const box = $('#modal-body');
  const blobOf = (id) => fetch(`/api/documents/${id}`, { credentials: 'same-origin' }).then((r) => (r.ok ? r.blob() : Promise.reject(new Error('No se pudo abrir el archivo'))));
  $$('[data-doc-img]', box).forEach((img) =>
    blobOf(img.dataset.docImg)
      .then((b) => (img.src = URL.createObjectURL(b)))
      .catch(() => (img.alt = 'No disponible')),
  );
  $$('[data-open]', box).forEach((b) => b.addEventListener('click', () => run(() => blobOf(b.dataset.open)).then((blob) => window.open(URL.createObjectURL(blob), '_blank', 'noopener'))));
  $$('[data-up]', box).forEach((input) =>
    input.addEventListener('change', () => run(async () => {
      const f = input.files[0];
      if (!f) return;
      const kind = input.closest('[data-kind]').dataset.kind;
      // Un conductor nuevo va con su nombre (en "Cambiar" de uno cargado, el botón está en su tarjeta).
      const driver = kind === 'conductor' && !input.closest('.doc-slot') ? $('#driver-name').value.trim() : null;
      if (kind === 'conductor' && !input.closest('.doc-slot') && driver.length < 3) {
        input.value = '';
        return toast('Escribí primero el nombre del conductor', true);
      }
      toast('Subiendo…');
      const blob = await shrinkImage(f);
      const res = await fetch(`/api/customers/${customerId}/documents?kind=${kind}&name=${encodeURIComponent(driver || f.name)}`, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || f.type || 'application/octet-stream' },
        credentials: 'same-origin',
        body: blob,
      });
      if (!res.ok) return toast((await res.json().catch(() => ({}))).error || 'No se pudo subir', true);
      toast('Guardado');
      openDocuments(customerId, name);
    })),
  );
  $$('[data-del]', box).forEach((b) =>
    b.addEventListener('click', async () => {
      if (!(await confirmModal({ title: 'Borrar documento', text: 'La foto se borra de la ficha del cliente.', ok: 'Borrar', danger: true }))) return;
      await run(() => DEL(`/documents/${b.dataset.del}`), 'Borrado');
      openDocuments(customerId, name);
    }),
  );
}

/** Papeles de un auto (póliza, cédula, inspección…): una lista; subir otro se suma a los que ya están. */
async function openVehiclePapers(v) {
  const papers = await run(() => GET(`/vehicles/${v.id}/documents`));
  const edits = !isContable(); // contabilidad sólo mira
  openModal(
    `Papeles · ${v.plate}`,
    `<p class="muted">Póliza del seguro, cédula, inspección técnica o lo que necesites tener a mano. PDF o foto.</p>
    ${
      papers.length
        ? `<div class="table-wrap"><table class="mini"><tbody>${papers
            .map(
              (f) => `<tr data-id="${f.id}"><td style="overflow-wrap:anywhere"><b>${esc(f.name)}</b><br><small class="muted">Subido el ${fmtD(f.created_at)}</small></td>
              <td class="right nowrap"><button type="button" class="btn small" data-open>Ver</button> <button type="button" class="btn small" data-down>Descargar</button>${edits ? ' <button type="button" class="btn small danger" data-del>Borrar</button>' : ''}</td></tr>`,
            )
            .join('')}</tbody></table></div>`
        : '<p>Todavía no hay papeles de este auto.</p>'
    }
    ${edits ? '<div class="actions" style="margin-top:12px"><label class="btn primary">+ Subir papel<input type="file" accept="image/*,application/pdf" multiple hidden data-up></label></div>' : ''}`,
  );
  const box = $('#modal-body');
  const paper = (b) => papers.find((f) => f.id === Number(b.closest('tr').dataset.id));
  const blobOf = (f) => run(() => fetch(`/api/vehicle-documents/${f.id}`, { credentials: 'same-origin' }).then((r) => (r.ok ? r.blob() : Promise.reject(new Error('No se pudo abrir el archivo')))));
  $$('[data-open]', box).forEach((b) => b.addEventListener('click', async () => window.open(URL.createObjectURL(await blobOf(paper(b))), '_blank', 'noopener')));
  $$('[data-down]', box).forEach((b) => b.addEventListener('click', async () => downloadBlob(await blobOf(paper(b)), paper(b).name)));
  $$('[data-del]', box).forEach((b) =>
    b.addEventListener('click', async () => {
      const f = paper(b);
      if (!(await confirmModal({ title: 'Borrar papel', text: `${f.name} se borra de este auto.`, ok: 'Borrar', danger: true }))) return;
      await run(() => DEL(`/vehicle-documents/${f.id}`), 'Borrado');
      openVehiclePapers(v);
    }),
  );
  if (!edits) return;
  $('[data-up]', box).addEventListener('change', async (e) => {
    const files = [...e.target.files];
    e.target.disabled = true;
    try {
      for (const f of files) {
        toast('Subiendo…');
        const blob = await shrinkImage(f);
        const name = blob === f ? f.name : `${f.name.replace(/\.[^.]+$/, '')}.jpg`;
        const res = await fetch(`/api/vehicles/${v.id}/documents?name=${encodeURIComponent(name)}`, {
          method: 'POST',
          headers: { 'Content-Type': blob.type || 'application/octet-stream' },
          credentials: 'same-origin',
          body: blob,
        });
        if (!res.ok) throw new Error(`${f.name}: ${(await res.json().catch(() => ({}))).error || 'No se pudo subir'}`);
      }
      toast('Guardado');
    } catch (err) {
      toast(err.message, true);
    }
    openVehiclePapers(v); // si alguno falló, los anteriores ya quedaron
  });
}

const FUEL_OPTS = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => [n, n === 8 ? '8/8 (lleno)' : n === 0 ? '0/8 (vacío)' : `${n}/8`]);
// Se anulan sólo movimientos de hoy, y no los que anotó el banco (el servidor lo vuelve a controlar).
const canVoid = (p) =>
  ((isAdmin() && settingOn('void_any_day')) ||
    ((isAdmin() || (settingOn('staff_void') && state.user?.role === 'operador')) && payToolsOn() && stampLocal(p.loaded_at || p.created_at).slice(0, 10) === localISO(new Date()).slice(0, 10))) &&
  !/^neopayment /.test(p.reference || '');
const PAYMENT_KINDS = { pago: 'Pago', devolucion: 'Devolución de dinero', garantia: 'Garantía (depósito)', devolucion_garantia: 'Devolución de garantía', recargo: 'Recargo PayPal' };

/**
 * Condiciones del contrato con las {palabras} completadas, como lista de cláusulas { title, body } en texto plano.
 * La usan el contrato impreso y el PDF.
 */
/** Choferes: los períodos del alquiler (se renuevan solos), el recargo por atraso y las multas y cargos. */
function rentalCardHtml(r) {
  const open = r.status === 'en_curso';
  const cover = r.cover_days || []; // cubre: no tiene períodos, se muestran sus jornadas
  const planned = r.planned_periods || [];
  if (!r.periods.length && !r.charges.length && !planned.length && !cover.length && !(choferesMode() && open)) return '';
  const rows = r.periods.length ? r.periods : planned.length ? planned : cover;
  const kindLabel = { multa: 'Multa', otro: 'Cargo', km: '', descuento: 'Descuento', cubre: 'Cubre', cuota: '' };
  const plans = (r.plans || []).filter((p) => !p.cancelled_at && p.charged < p.installments);
  const km = r.shift_km;
  return `<div class="card"><h2>Alquiler por ${periodWord(1)}</h2>
    ${termsText(r) ? `<p><b>${esc(termsText(r))}</b></p>` : ''}
    ${
      rows.length
        ? `${r.periods.length || !planned.length ? '' : `<p class="muted">Días que abarca la reserva. Se empiezan a cobrar cuando toques "Entregar vehículo".</p>`}<div class="table-scroll"><table class="mini"><thead><tr><th>#</th><th>Desde</th><th>Hasta</th><th class="right">Importe</th></tr></thead><tbody>${rows
            .map((p) => `<tr><td>${p.n}</td><td class="nowrap">${fmtDT(p.start_at)}</td><td class="nowrap">${fmtDT(p.end_at)}</td><td class="right">${p.amount > 0 ? money(p.amount) : `Día libre · ${money(0)}`}</td></tr>`)
            .join('')}</tbody></table></div>
    ${open ? `<p class="muted">Alquiler por tiempo indeterminado: se suma un ${periodWord(1)} más solo, cobrado por adelantado, hasta que registres la devolución.</p>` : ''}`
        : ''
    }
    ${r.late_fee.total ? `<p><b class="error">Recargo por atraso en el pago: ${plural(r.late_fee.days, 'día', 'días')} · ${money(r.late_fee.total)}</b></p>` : ''}
    ${km ? `<p>Km de esta semana (lunes a domingo): <b>${num(km.week)}${km.included ? ` de ${num(km.included)}` : ''}</b>${km.included && km.week > km.included ? ' <span class="badge">se pasó</span>' : ''}</p>` : ''}
    ${
      plans.length
        ? `<h3 style="margin-top:12px">Planes de pago</h3>${plans
            .map(
              (p) =>
                `<p>${esc(p.description)}: ${money(p.total)} en ${p.installments} cuotas de ${money(p.total / p.installments)} por día, desde el ${fmtD(p.start_date)} · <b>van ${p.charged} de ${p.installments}</b>${isAdmin() ? ` <button class="btn small danger no-print" type="button" data-cancel-plan="${p.id}">Cortar</button>` : ''}</p>`,
            )
            .join('')}`
        : ''
    }
    <h3 style="margin-top:12px">Multas, cargos y descuentos</h3>
    ${
      r.charges.length
        ? `<table class="breakdown"><tbody>${r.charges
            .map(
              (x) =>
                `<tr><td>${fmtD(x.date)} · ${esc([kindLabel[x.kind] ?? x.kind, x.description].filter(Boolean).join(' '))}${x.reference ? ` <small class="muted">${esc(x.reference)}</small>` : ''}</td>
                <td class="right nowrap">${money(x.amount)}${isAdmin() && !['descuento', 'cubre'].includes(x.kind) && (settingOn('driver_charges') || settingOn('contract_fixes')) && !(r.contract && r.contract.closed_at) ? ` <button class="btn small no-print" type="button" data-edit-charge="${x.id}">Corregir</button>` : ''}${isAdmin() && x.kind !== 'cubre' ? ` <button class="btn small danger no-print" type="button" data-del-charge="${x.id}" aria-label="Borrar cargo">×</button>` : ''}</td></tr>`,
            )
            .join('')}</tbody></table>`
        : '<p class="muted">Sin multas ni cargos.</p>'
    }
    <div class="actions no-print" style="margin-top:12px">
      <button class="btn small" type="button" data-act="fine">Cargar multa</button>
      ${open ? '<button class="btn small" type="button" data-act="plan">Plan de pagos</button>' : ''}
      ${isAdmin() && r.periods.length && (open || r.status === 'finalizada') ? '<button class="btn small" type="button" data-act="freeDays">Descontar días</button>' : ''}
      ${isAdmin() && r.periods.some((p) => !(p.amount > 0)) && (open || r.status === 'finalizada') ? '<button class="btn small" type="button" data-act="addDays">Sumar días</button>' : ''}
      ${open ? '<button class="btn small" type="button" data-act="km">Registrar km</button>' : ''}
      ${open ? '<button class="btn small" type="button" data-act="payProofs">Link de pagos del chofer</button>' : ''}
      ${open && choferesMode() ? '<button class="btn small" type="button" data-act="uploadProof">Subir comprobante</button>' : ''}
      ${(open || r.status === 'finalizada') && choferesMode() ? '<button class="btn small" type="button" data-act="statement">Resumen en PDF</button>' : ''}
      ${open && payModes() && r.periods.length ? '<button class="btn small" type="button" data-act="restDay">Cambiar día libre</button>' : ''}
      ${(open || r.status === 'finalizada') && isAdmin() && r.periods.length ? '<button class="btn small" type="button" data-act="start">Corregir inicio</button>' : ''}
    </div></div>`;
}

/** Pantalla Hoy, modo choferes: quién debe, licencias vencidas y autos a los que les toca service. */
function choferesCards(c) {
  const card = (title, rows) => (rows.length ? `<div class="card"><h2>${title} <span class="count">${rows.length}</span></h2><div class="daylist">${rows.join('')}</div></div>` : '');
  const over = c.owing.filter((r) => r.days_owed > 3);
  return [
    card(
      'Comprobantes para revisar',
      (c.proofs || []).map(
        (p) =>
          `<div class="dayrow"><span class="plate">${esc(p.vehicle_plate || '')}</span><div><a href="#/reservas/${p.reservation_id}"><b>${esc(p.customer_name)}</b></a><small>${esc(p.method)} · ${fmtDT(p.created_at)}</small></div><div><small>Pagó</small><b>${money(p.amount)}</b></div><div class="actions">${p.file_id ? `<a class="btn small" href="/api/files/${p.file_id}" target="_blank" rel="noopener">Ver comprobante</a>` : ''}<button class="btn small ok" type="button" data-proof-ok="${p.id}" data-amount="${p.amount}" data-who="${esc(p.customer_name)}">Confirmar</button><button class="btn small danger" type="button" data-proof-no="${p.id}">Rechazar</button></div></div>`,
      ),
    ),
    // Arriba de los que deben (lista larga): es el aviso para ponerles un cubre (pedido de Fede, 26/12).
    card(
      'Turnos libres por franco',
      (c.rest_days || []).map(
        (r) => `<div class="dayrow"><span class="plate">${esc(r.vehicle_plate || '')}</span><div><a href="#/reservas/${r.id}"><b>${esc(r.customer_name)}</b></a><small>franco${r.shift ? ` · turno ${SHIFT_LABEL[r.shift]}` : ''}</small></div><div><small>Queda libre</small><b>${r.when}</b></div></div>`,
      ),
    ),
    over.length
      ? `<div class="notice error"><b>${over.length === 1 ? '1 chofer debe' : `${over.length} choferes deben`} más de 3 ${periodWord(2)}:</b> ${over
          .map((r) => `<a href="#/reservas/${r.id}">${esc(r.customer_name)}</a> (${num(r.days_owed)})`)
          .join(', ')}</div>`
      : '',
    card(
      'Choferes que deben',
      c.owing.map(
        (r) =>
          `<div class="dayrow"><span class="plate">${esc(r.vehicle_plate || '')}</span><div><a href="#/reservas/${r.id}"><b>${esc(r.customer_name)}</b></a>${
            r.cover ? `<small>Cubre ${[...new Set(r.cover)].map(fmtD).join(' al ')}</small>` : ''
          }${
            r.late_fee ? `<small>incluye ${money(r.late_fee)} de recargo por atraso</small>` : ''
          }</div><div><small>Debe${r.days_owed >= 1 ? ` ${num(r.days_owed)} ${periodWord(r.days_owed)}` : ''}</small><b class="error">${money(r.pending)}</b></div>${waLink(r)}</div>`,
      ),
    ),
    card(
      'Licencia vencida',
      c.license_expired.map((r) => `<div class="dayrow"><div><a href="#/reservas/${r.id}"><b>${esc(r.customer_name)}</b></a></div><div><small>Venció</small><b class="error">${fmtD(r.license_expiry)}</b></div></div>`),
    ),
    card(
      'Les toca service',
      c.service_due.map(
        (v) => `<div class="dayrow"><span class="plate">${esc(v.plate)}</span><div><small>Tiene</small><b>${num(v.km)} km</b></div><div><small>Service a los</small><b>${num(v.next_service_km)} km</b></div></div>`,
      ),
    ),
  ].join('');
}

function contractTermsList(r, lang = LANG) {
  const T = (es, en) => (lang === 'en' ? en : es); // el idioma pedido, no el de la pantalla
  const s = state.settings;
  const km = Number(r.category_km_per_day) || 0;
  const values = {
    empresa: s.company_name || T('la Empresa', 'the Company'),
    tolerancia: Number(s.grace_hours) || 0,
    edad_minima: Number(s.min_driver_age) || 21,
    cargo_combustible:
      Number(s.fuel_charge_per_eighth) > 0
        ? money(s.fuel_charge_per_eighth)
        : T('el valor del combustible faltante más un cargo por servicio', 'the cost of the missing fuel plus a service charge'),
    kilometraje:
      km > 0
        ? T(
            `El alquiler incluye ${km} km por día (${km * (r.days || 1)} km en total). Cada km excedente se cobrará ${money(r.category_extra_km_rate)}.`,
            `The rental includes ${km} km per day (${km * (r.days || 1)} km in total). Each extra km will be charged ${money(r.category_extra_km_rate)}.`,
          )
        : T('El alquiler tiene kilometraje libre.', 'The rental has unlimited mileage.'),
    franquicia: Number(s.deductible_amount) > 0 ? money(s.deductible_amount) : T('el monto de la franquicia de la póliza vigente', 'the deductible of the policy in force'),
    garantia: money(r.deposit),
    jurisdiccion: T(s.jurisdiction, s.jurisdiction_en || s.jurisdiction) || T('la ciudad donde se celebra este contrato', 'the city where this agreement is signed'),
  };
  const choferes = choferesMode();
  if (choferes) {
    const kmP = Number(r.category_km_per_period) || 0;
    const last = (r.periods || []).slice(-1)[0];
    Object.assign(values, {
      periodo: periodWord(1),
      precio_periodo: money(last ? last.amount : (r.pricing && r.pricing.per_day) || r.total),
      recargo_atraso: Number(s.late_fee_per_day) > 0 ? money(s.late_fee_per_day) : 'el que informe el Locador',
      dias_gracia: Number(s.late_grace_days) || 0,
      uso: r.customer_work_apps ? `trabajar con ${r.customer_work_apps}` : 'viajes por aplicaciones (Uber, Cabify, DiDi), remis o reparto',
      garante: r.guarantor_name
        ? ` Además, ${r.guarantor_name}${r.guarantor_doc ? `, documento ${r.guarantor_doc}` : ''}${r.guarantor_address ? `, con domicilio en ${r.guarantor_address}` : ''}, firma como garante: se constituye en fiador solidario, liso, llano y principal pagador de todas las obligaciones del Locatario en este contrato y sus renovaciones.`
        : '',
      kilometraje:
        kmP > 0
          ? `El kilometraje incluido es de ${r.shift ? `${num(kmP)} km por día trabajado` : `${num(kmP)} km por ${periodWord(1)}`}; cada kilómetro adicional se cobra ${money(r.category_extra_km_rate)}.`
          : 'El kilometraje es libre.',
    });
  }
  const terms = String(choferes ? s.contract_terms_choferes || '' : T(s.contract_terms, s.contract_terms_en || s.contract_terms) || '')
    .split(/\n\s*\n/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => {
      const filled = p.replace(/\{(\w+)\}/g, (m, k) => (k in values ? String(values[k]) : m)).replace(/\s+/g, ' ');
      const title = filled.match(/^(\d+\.\s*[^.]{2,60}\.)\s*/);
      return title ? { title: title[1], body: filled.slice(title[0].length) } : { title: '', body: filled };
    });
  // La política de devolución de Ajustes va siempre como última cláusula, numerada a continuación (salvo para choferes: el contrato ya trae la rescisión).
  if (choferes) return terms;
  return [...terms, { title: `${terms.length + 1}. ${T('CANCELACIÓN Y DEVOLUCIONES', 'CANCELLATION AND REFUNDS')}.`, body: refundPolicyText(s) }];
}

/** Lo que se manda al pedir la firma: las condiciones y, en agencias con funciones en prueba, también su versión en inglés (el cliente elige el idioma). */
const signTerms = (r) => ({ terms: contractTermsList(r), ...(proOn() ? { terms_en: contractTermsList(r, 'en') } : {}) });

/** Condiciones en HTML para el contrato impreso. */
const contractTerms = (r) =>
  contractTermsList(r)
    .map((t) => `<p>${t.title ? `<b>${esc(t.title)}</b> ` : ''}${esc(t.body)}</p>`)
    .join('');

/** Medidor de combustible en octavos: los llenos marcados, o vacío para completar a mano. */
const fuelGauge = (n) =>
  `<span class="gauge">${Array.from({ length: 8 }, (_, i) => `<i class="${n !== null && n !== undefined && i < n ? 'on' : ''}"></i>`).join('')}</span>${
    n !== null && n !== undefined ? ` ${n}/8` : ' ___/8'
  }`;

/** Dibujo del auto visto desde arriba, para marcar los daños con una X. */
const CAR_SVG = `<svg viewBox="0 0 220 110" width="220" height="110" aria-label="Diagrama del vehículo">
  <rect x="20" y="15" width="180" height="80" rx="28" fill="none" stroke="#333" stroke-width="2"/>
  <path d="M70 22 L60 88 M150 22 L160 88" stroke="#999"/>
  <rect x="78" y="26" width="64" height="58" rx="6" fill="none" stroke="#999"/>
  <rect x="34" y="6" width="26" height="10" rx="3" fill="#333"/><rect x="160" y="6" width="26" height="10" rx="3" fill="#333"/>
  <rect x="34" y="94" width="26" height="10" rx="3" fill="#333"/><rect x="160" y="94" width="26" height="10" rx="3" fill="#333"/>
  <text x="8" y="58" font-size="9" fill="#555" transform="rotate(-90 8 58)">TRASERA</text>
  <text x="214" y="42" font-size="9" fill="#555" transform="rotate(90 214 42)">FRENTE</text>
</svg>`;

async function printContract(r) {
  const s = state.settings;
  const c = r.contract;
  const delivered = Boolean(c);
  const w = window.open('', '_blank');
  if (!w) return toast('El navegador bloqueó la ventana del contrato: permití las ventanas emergentes para esta página.', true);
  const photos = await contractPhotos(r);
  const sig = r.signature && r.signature.signed_at && !r.signature.stale ? r.signature : null;
  const signedBy = sig
    ? `<img class="sig" src="${esc(sig.image)}" alt="Firma"/><small class="sig-by">Firma electrónica: ${esc(sig.name)} · ${esc(sig.doc)} · ${esc(String(sig.signed_at).slice(0, 16).replace('T', ' '))} UTC · ${esc(String(sig.hash).slice(0, 16))}</small>`
    : '';
  const q = r.pricing || {};
  const line = (label, value) => `<tr><th>${label}</th><td>${value || '<span class="blank"></span>'}</td></tr>`;
  const priceRows = [
    ...(agreedRows(r) ? agreedRows(r).map(([k, v]) => [esc(k), v]) : [
    q.base !== undefined ? [`Alquiler ${baseLabel(q, r.days)}`, money(q.base)] : null,
    q.season_extra ? ['Recargo de temporada', money(q.season_extra)] : null,
    q.promo_discount ? [`Promoción: ${esc(q.promo.name)}`, '−' + money(q.promo_discount)] : null,
    ...(q.extras || []).map((x) => [esc(x.name) + (x.quantity > 1 ? ` ×${esc(x.quantity)}` : ''), money(x.amount)]),
    q.one_way_fee ? ['Devolución en otro lugar', money(q.one_way_fee)] : null,
    q.young_driver_fee ? [`Conductor menor de ${esc(q.young_driver_age)} años`, money(q.young_driver_fee)] : null,
    q.after_hours_fee ? ['Fuera de hora', money(q.after_hours_fee)] : null,
    q.no_deposit_fee ? ['Sin depósito', money(q.no_deposit_fee)] : null,
    ...(q.branch_fees || []).map((b) => [`Recargo ${esc(b.name)}`, money(b.amount)]),
    q.extra_hours_fee ? [`Horas adicionales (${q.extra_hours})`, money(q.extra_hours_fee)] : null,
    q.discount ? [`Descuento${q.discount_pct ? ` ${esc(q.discount_pct)}%` : ''}`, '−' + money(q.discount)] : null,
    ...taxRows(q).map(([k, v]) => [esc(k), v]),
    ]),
  ].filter(Boolean);
  const extra = looseCharges(r);
  const charges = [...(c && c.charges && c.charges.lines.length ? c.charges.lines : []), ...extra.lines];
  const outKm = delivered ? c.out_km : r.vehicle_km;
  const outFuel = delivered ? c.out_fuel : r.vehicle_fuel;
  const title = invoiced(r) ? 'FACTURA' : delivered ? 'CONTRATO DE ALQUILER DE VEHÍCULO' : 'CONTRATO DE ALQUILER DE VEHÍCULO (PRE-CONTRATO)';

  w.document.write(`<!doctype html><html lang="es"><head><meta charset="utf-8"><title>${invoiced(r) ? 'Factura ' + esc(c.number) : delivered ? 'Contrato ' + esc(c.number) : 'Pre-contrato ' + esc(r.code)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, Helvetica, sans-serif; font-size: 11px; color: #111; margin: 0 auto; max-width: 190mm; padding: 8px; }
  h1 { font-size: 17px; margin: 0; } h2 { font-size: 12px; margin: 10px 0 4px; text-transform: uppercase; letter-spacing: .04em; border-bottom: 1px solid #111; padding-bottom: 2px; }
  .head { display: flex; justify-content: space-between; gap: 12px; border-bottom: 2px solid #111; padding-bottom: 6px; }
  .head .right { text-align: right; } .muted { color: #555; }
  .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 0 14px; }
  table { width: 100%; border-collapse: collapse; } th, td { border: 1px solid #999; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #f0f0f0; width: 36%; font-weight: 600; }
  .price td:last-child { text-align: right; white-space: nowrap; } .price tr.total td { font-weight: 700; font-size: 12px; }
  .blank { display: inline-block; min-width: 120px; border-bottom: 1px solid #555; height: 12px; }
  .gauge { display: inline-flex; gap: 2px; vertical-align: middle; } .gauge i { width: 9px; height: 11px; border: 1px solid #333; display: inline-block; } .gauge i.on { background: #333; }
  .state { display: grid; grid-template-columns: 230px 1fr; gap: 10px; align-items: start; }
  .notes { border: 1px solid #999; min-height: 64px; padding: 4px 6px; white-space: pre-wrap; }
  .sign { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; margin-top: 36px; }
  .sign div { border-top: 1px solid #111; padding-top: 3px; text-align: center; } .sign small { display: block; color: #555; margin-top: 10px; text-align: left; }
  .sign .sig { display: block; height: 46px; margin: -50px auto 4px; } .sign .sig-by { margin-top: 2px; font-size: 9px; }
  .annex { page-break-before: always; } .pgrid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .pgrid figure { margin: 0; break-inside: avoid; } .pgrid img { width: 100%; height: 160px; object-fit: contain; border: 1px solid #ccc; } .pgrid figcaption { font-size: 10px; color: #444; }
  .terms { columns: 2; column-gap: 16px; font-size: 9.5px; line-height: 1.35; text-align: justify; } .terms p { margin: 0 0 5px; break-inside: avoid; }
  .page2 { break-before: page; }
  .badge { display: inline-block; border: 1px solid #111; padding: 1px 6px; font-weight: 700; }
</style></head><body>
<div class="head">
  <div style="display:flex;gap:10px;align-items:flex-start">${s.company_logo ? `<img src="${esc(s.company_logo)}" alt="" style="max-height:60px;max-width:150px">` : ''}<div><h1>${esc(s.company_name || '')}</h1>
    <div>${esc(s.company_address || '')}</div>
    <div>${esc(s.company_phone || '')}${s.company_tax_id ? ` · ${esc(taxIdLabel())} ${esc(s.company_tax_id)}` : ''}</div></div></div>
  <div class="right"><b>${title}</b><br>
    ${delivered ? `N° <b>${esc(c.number)}</b>` : '<span class="badge">Sin entregar todavía</span>'}<br>
    Reserva ${esc(r.code)} · Emitido ${esc(new Date().toLocaleDateString(locale()))}</div>
</div>
${String(s.contract_front_notes || '').trim() ? `<div style="border:2px solid #111;padding:4px 8px;margin-top:6px;font-weight:700;font-size:10px;white-space:pre-wrap">${esc(String(s.contract_front_notes).trim())}</div>` : ''}

<div class="grid">
  <div><h2>${r.customer_no_drive ? 'Cliente (titular, no conduce)' : 'Cliente / conductor principal'}</h2><table>
    ${line('Nombre y apellido', esc(r.customer_name))}
    ${line('Documento', r.customer_doc ? `${esc(docTypeOf(r.customer_doc_type))} ${esc(r.customer_doc)}` : '')}
    ${line('Domicilio', esc(r.customer_address || ''))}${r.customer_workplace ? line('Lugar de trabajo', esc(r.customer_workplace)) : ''}${r.customer_alt_contact ? line('Contacto alternativo', esc(r.customer_alt_contact)) : ''}
    ${line('Teléfono', esc(r.customer_phone || ''))}
    ${r.customer_notes ? line('Notas del cliente', esc(r.customer_notes)) : ''}
    ${partiesOn() ? '' : line('Email', esc(r.customer_email || ''))}
    ${line('Fecha de nacimiento', fmtD(r.customer_birth_date))}
    ${partiesOn() ? '' : line('Licencia N°', esc(r.customer_license || ''))}
    ${line('Vencimiento licencia', fmtD(r.customer_license_expiry))}
  </table>
  ${choferesMode()
    ? `<h2>Licencia profesional y garante</h2><table>
    ${line('Clase de licencia', esc(r.customer_license_class || ''))}${line('Trabaja con', esc(r.customer_work_apps || ''))}
    ${line('Garante', esc(r.guarantor_name || ''))}${line('Documento / teléfono', esc([r.guarantor_doc, r.guarantor_phone].filter(Boolean).join(' · ')))}
  </table>`
    : `${r.holder ? `<h2>Titular del contrato</h2><table>
    ${line('Nombre o razón social', esc(r.holder.full_name))}${line('Documento', esc([r.holder.doc_type, r.holder.doc_number].filter(Boolean).join(' ')))}${line('Teléfono / domicilio', esc([r.holder.phone, r.holder.address].filter(Boolean).join(' · ')))}
  </table>` : ''}${
        (r.drivers || []).length
          ? r.drivers
              .map(
                (x, i) => `<h2>${r.customer_no_drive ? 'Conductor' : 'Conductor adicional'}${r.drivers.length > 1 ? ` ${i + 1}` : ''}</h2><table>
    ${line('Nombre y apellido', esc(x.full_name))}${line('Documento', esc([x.doc_type, x.doc_number].filter(Boolean).join(' ')))}${line('Licencia N° / vence', esc([x.license_number, x.license_expiry && fmtD(x.license_expiry)].filter(Boolean).join(' · ')))}${x.birth_date ? line('Fecha de nacimiento', fmtD(x.birth_date)) : ''}
  </table>`,
              )
              .join('')
          : `<h2>Conductor adicional</h2><table>
    ${line('Nombre y apellido', '')}${line('Documento', '')}${line('Licencia N° / vence', '')}
  </table>`
      }`}</div>
  <div><h2>Vehículo</h2><table>
    ${line('Marca y modelo', r.vehicle_plate ? `${esc(r.vehicle_brand || '')} ${esc(r.vehicle_model || '')}` : '')}
    ${line('Placa', r.vehicle_plate ? `<b>${esc(r.vehicle_plate)}</b>` : '')}
    ${line('Color / año', r.vehicle_plate ? `${esc(r.vehicle_color || '')} ${r.vehicle_year ? '· ' + esc(r.vehicle_year) : ''}` : '')}
    ${line('Categoría', `${esc(r.category_code)} · ${esc(r.category_name)}`)}
    ${panapassOn() && r.vehicle_panapass_number ? line('Cuenta Panapass', esc(r.vehicle_panapass_number) + (proOn() && c && c.out_panapass !== null && c.out_panapass !== undefined ? ` · saldo ${money(c.out_panapass)}` : '')) : ''}
  </table>
  <h2>Período del alquiler</h2><table>
    ${line('Retiro', `${fmtDT(r.pickup_at)} · ${esc(r.pickup_branch_name || '')}`)}
    ${line('Devolución pactada', `${fmtDT(r.return_at)} · ${esc(r.return_branch_name || '')}`)}
    ${line('Días', esc(r.days))}
    ${r.flight ? line('Vuelo / referencia', esc(r.flight)) : ''}
  </table></div>
</div>

<div${!delivered && String(state.settings.precontract_short) === '1' ? ' style="display:none"' : ''}>
<div class="grid">
  <div><h2>Entrega del vehículo</h2><table>
    ${line('Fecha y hora', delivered ? fmtDT(c.out_at) : '')}
    ${line('Kilómetros', outKm !== null && outKm !== undefined && outKm !== '' ? `${num(outKm)} km${delivered ? '' : ' <span class="muted">(según flota, verificar)</span>'}` : '')}
    ${line('Combustible', fuelGauge(outFuel))}
  </table></div>
  <div><h2>Devolución del vehículo</h2><table>
    ${line('Fecha y hora', c && c.in_at ? fmtDT(c.in_at) : '')}
    ${line('Kilómetros', c && c.in_at ? `${num(c.in_km)} km` : '')}
    ${line('Combustible', fuelGauge(c && c.in_at ? c.in_fuel : null))}
  </table></div>
</div>

<h2>Estado del vehículo (marcar con X los daños)</h2>
<div class="state">${CAR_SVG}
  <div><div class="muted">Observaciones a la entrega:</div><div class="notes">${esc(c && c.out_notes ? c.out_notes : '')}</div>
  <div class="muted" style="margin-top:4px">Observaciones a la devolución:</div><div class="notes">${esc(c && c.in_notes ? c.in_notes : '')}</div></div>
</div>
</div>

<div class="grid">
  <div><h2>Precio</h2><table class="price">
    ${priceRows.map(([a, b]) => `<tr><td>${a}</td><td>${b}</td></tr>`).join('')}
    <tr class="total"><td>Total del alquiler</td><td>${money(r.total)}</td></tr>
    ${charges.map((l) => `<tr><td>${esc(l.concept)}</td><td>${money(l.amount)}</td></tr>`).join('')}
    ${extra.final !== r.total ? `<tr class="total"><td>Total final con cargos</td><td>${money(extra.final)}</td></tr>` : ''}
  </table></div>
  <div><h2>Pagos y garantía</h2><table class="price">
    <tr><td>Pagado</td><td>${money(r.balance.paid)}</td></tr>
    <tr><td>Saldo pendiente</td><td>${money(r.balance.pending)}</td></tr>
    <tr><td>Garantía requerida</td><td>${money(r.deposit)}</td></tr>
    <tr><td>Garantía recibida</td><td>${money(r.balance.deposit_held)}</td></tr>
    <tr><td>Adicionales</td><td>${r.extras.map((x) => esc(x.name)).join(', ') || '—'}</td></tr>
  </table></div>
</div>

<p style="margin-top:10px">El Cliente declara haber leído y aceptado las condiciones generales que forman parte de este contrato (página siguiente) y recibir el vehículo en el estado indicado.</p>
<div class="sign"${companySigns() ? '' : ' style="grid-template-columns:1fr 1fr"'}>
  <div>${signedBy}Firma del cliente<small>Aclaración:<br>${docWord()}:</small></div>
  ${signedDrivers(r).length ? signedDrivers(r).map((d) => `<div><img class="sig" src="${esc(d.image)}" alt="Firma"/><small class="sig-by">Firma electrónica: ${esc(d.name)} · ${esc(d.doc)}</small>Conductor adicional</div>`).join('') : `<div>${choferesMode() ? 'Garante' : 'Conductor adicional'}<small>Aclaración:<br>${docWord()}:</small></div>`}
  ${companySigns() ? `<div>Por ${esc(s.company_name || 'la Empresa')}<small>Aclaración:</small></div>` : ''}
</div>
${/* Funciones en prueba: la factura sale sólo con los datos del alquiler. */ invoiced(r) && proOn() ? '<style>.page2,.annex{display:none}</style>' : ''}
<div class="page2">
  <div class="head"><div><b>${esc(s.company_name || '')}</b></div><div class="right">Condiciones generales · ${invoiced(r) ? 'Factura N° ' + esc(c.number) : delivered ? 'Contrato N° ' + esc(c.number) : 'Reserva ' + esc(r.code)}</div></div>
  <h2>Condiciones generales del alquiler</h2>
  <div class="terms">${contractTerms(r)}</div>
  <div class="sign" style="grid-template-columns:1fr 1fr">
    <div>${signedBy}Firma del cliente (conformidad)<small>Aclaración:<br>${docWord()}:</small></div>
    ${companySigns() ? `<div>Por ${esc(s.company_name || 'la Empresa')}</div>` : ''}
  </div>
</div>
${
  photos.length
    ? `<div class="annex"><h2>Anexo: documentación y estado del auto</h2><div class="pgrid">${photos.map((p) => `<figure><img src="${p.src}" alt=""/><figcaption>${esc(p.label)}</figcaption></figure>`).join('')}</div></div>`
    : ''
}
</body></html>`);
  w.document.close();
  // La demo muestra el contrato en la misma página (sin body propio) y lo traduce ella.
  if (w.document.body) {
    w.document.documentElement.lang = LANG;
    w.document.title = tr(w.document.title);
    translateTree(w.document.body, true);
  }
  w.focus();
  setTimeout(() => w.print(), 300);
}

/* ============================================================
   Planning (grilla de ocupación, estilo Rently)
   ============================================================ */
let planningFrom = null;
// Choferes: con dos turnos por auto, una semana a la vista para que se lean los nombres.
const planDefaultDays = () => (choferesMode() ? 7 : 14);
let planningDays = 14; // con el ajuste fleet_search se elige un rango de fechas (hasta 62 días, el tope del servidor)
let planQuery = '';
// El calendario también se puede ver como listado; se recuerda en este navegador.
const PLAN_VIEW_KEY = 'floty-calendario';
const PLAN_LIST_STATES = [['pendiente', 'Pendientes'], ['confirmada', 'Confirmadas'], ['en_curso', 'En contrato'], ['finalizada', 'Cerradas'], ['', 'Todas']];
let planListStatus = 'confirmada';
const planAsList = () => {
  try {
    return localStorage.getItem(PLAN_VIEW_KEY) === 'lista';
  } catch {
    return false;
  }
};
/* Ajuste shift_board (choferes por turnos): un renglón por auto, con su chofer de día y el de noche. */
const boardOn = () => payModes() && settingOn('shift_board') && !isAux();
let boardDate = '';
let boardFilter = 'todos';
let boardQuery = ''; // la lupa del calendario (pedido de Fede, 21/12)
const plain = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
// La vista semanal de siempre sigue disponible; se recuerda en este navegador.
const boardWeek = (set) => {
  try {
    if (set !== undefined) localStorage.setItem('floty-turnos-semana', set ? '1' : '');
    return localStorage.getItem('floty-turnos-semana') === '1';
  } catch {
    return false;
  }
};
const SHIFT_TITLE = { manana: ['Día', '7:00 a 19:00'], noche: ['Noche', '19:00 a 7:00'] };

async function shiftBoard(view, highlight) {
  if (highlight) boardDate = (await GET(`/reservations/${highlight}`)).pickup_at.slice(0, 10);
  const b = await GET(`/planning/shifts?date=${boardDate}${branchQS('&')}`);
  const free = (v) => v.manana.state === 'libre' || v.noche.state === 'libre';
  const FILTERS = { todos: ['Todos', () => true], libres: ['Con turno libre', free], taller: ['En taller', (v) => ['mantenimiento', 'fuera_servicio'].includes(v.status) || v.shop] };
  const d = new Date(`${b.date}T12:00`);
  const canWrite = !isContable();
  const menu = (v, shift, c) => {
    const live = c.status === 'en_curso';
    const open = `#/reservas/${c.id}`;
    const items = [
      `<button type="button" data-go="${open}${live ? '?accion=pay' : ''}">${live ? 'Cobrar' : 'Ver reserva'}</button>`,
      live ? `<button type="button" data-go="${open}">Ver alquiler</button>` : '',
      c.status === 'confirmada' ? `<button type="button" data-go="${open}?accion=checkout">Entregar el auto</button>` : '',
      live && c.shift ? `<button type="button" data-go="${open}?accion=shiftChange">Finalizar turno</button>` : '',
      live && c.shift ? '<button type="button" data-do="move">Cambiar de horario</button>' : '',
      live && c.shift ? '<button type="button" data-do="assign">Poner otro chofer</button>' : '',
      // Los de tarifa "opción 2" cambian su día libre desde acá, sin tocar la reserva (pedido de Fede, 28/12).
      live && c.rest_weekday !== null && c.rest_weekday !== undefined ? '<button type="button" data-do="restDay">Cambiar el día libre</button>' : '',
      live ? `<button type="button" data-go="${open}?accion=changeCar">Cambiar de auto</button>` : c.status === 'finalizada' ? '' : `<button type="button" data-go="${open}?accion=assign">Cambiar de auto</button>`,
      live && c.shift && !c.cover && Number(state.settings.cover_rate) > 0 ? '<button type="button" data-do="cover">Asignar un cubre</button>' : '',
      c.cover ? `<button type="button" data-go="#/reservas/${c.cover.cover_id}?accion=pay">Cobrarle al cubre</button><button type="button" data-do="endCover">Terminar o quitar el cubre</button>` : '',
      // Auto alquilado al taller: el chofer espera sin pagar (pedido de Fede, 27/12).
      live ? `<button type="button" data-do="${v.shop ? 'release' : 'shop'}">${v.shop ? 'Sacar del taller' : 'Mandar al taller'}</button>` : '',
      c.status === 'finalizada' ? '' : '<button type="button" class="danger" data-do="drop">Dar de baja</button>',
    ];
    return `<details class="menu sb-menu"><summary aria-label="Opciones de ${esc(c.name)}">⋯</summary><div class="menu-list" data-car="${v.id}" data-shift="${shift}">${items.join('')}</div></details>`;
  };
  const cell = (v, shift) => {
    const c = v[shift];
    const [title, hours] = SHIFT_TITLE[shift];
    const tag = `<span class="sb-tag">${title}</span>`;
    const status = v.status === 'fuera_servicio' ? 'Fuera de servicio' : 'En taller';
    if (c.state === 'taller')
      return `<div class="sb-cell taller">${tag}<b>${status}</b>${canWrite ? `<details class="menu sb-menu"><summary aria-label="Opciones de ${esc(v.plate)}">⋯</summary><div class="menu-list" data-car="${v.id}" data-shift="${shift}"><button type="button" data-do="release">Volver a ponerlo disponible</button><button type="button" data-go="#/flota?estado=${v.status}">Ver el auto</button></div></details>` : ''}</div>`;
    if (c.state === 'libre')
      return `<div class="sb-cell libre">${tag}<b>Libre</b>${!canWrite ? '' : `<span data-car="${v.id}" data-shift="${shift}"><button type="button" class="sb-add" data-do="assign" aria-label="Asignar ${esc(v.plate)}, ${title.toLowerCase()} de ${hours}">+ Asignar</button></span><details class="menu sb-menu"><summary aria-label="Opciones de ${esc(v.plate)}, ${title.toLowerCase()}">⋯</summary><div class="menu-list" data-car="${v.id}" data-shift="${shift}">${Number(state.settings.cover_rate) > 0 ? '<button type="button" data-do="cover">Asignar un cubre</button>' : ''}<button type="button" data-do="shop">Mandar al taller</button></div></details>`}</div>`;
    const small = v.shop && c.status === 'en_curso' && b.date === b.today ? 'En el taller · no se cobra' : c.rest ? 'Franco · turno libre hoy' : c.ended && !c.cover ? `Finalizó el turno · ${stampLocal(c.ended).slice(11, 16)}` : c.cover ? `${c.cover.alone ? 'Cubre' : c.cover.name === c.name ? `Maneja en su <a href="#/reservas/${c.id}">día libre</a>` : `Cubre a <a href="#/reservas/${c.id}">${esc(c.name)}</a>`} · hasta el ${shift === 'noche' ? `${fmtD(localISO(addDays(new Date(`${c.cover.to_date}T12:00`), 1)).slice(0, 10)).slice(0, 5)} a las 7:00` : fmtD(c.cover.to_date).slice(0, 5)}` : c.state === 'reservado' ? `Reservado · ${c.status === 'pendiente' ? 'sin confirmar' : 'todavía no se llevó el auto'}` : c.shift ? '' : 'Auto entero';
    return `<div class="sb-cell ${c.rest ? 'libre' : c.state}${c.ended && !c.cover && !c.rest ? ' fin' : ''}${String(c.id) === highlight ? ' just-made' : ''}">${tag}<span class="sb-who"><a href="#/reservas/${c.cover ? c.cover.cover_id : c.id}"><b>${esc(c.cover ? c.cover.name : c.name)}</b></a>${small ? `<small>${small}</small>` : ''}</span>${canWrite ? menu(v, shift, c) : ''}</div>`;
  };
  const list = b.vehicles.filter(FILTERS[boardFilter][1]);
  view.innerHTML = `
    <div class="page-head"><h1>Asignaciones</h1>
      <div class="actions"><button class="btn" data-week>Ver semana</button><button class="btn" data-day="-1" aria-label="Día anterior">◀</button><input type="date" data-date aria-label="Fecha" value="${b.date}"/><button class="btn" data-day="1" aria-label="Día siguiente">▶</button>${b.date === b.today ? '' : '<button class="btn" data-day="0">Hoy</button>'}${canWrite ? '<a class="btn primary" href="#/reservas/nueva">+ Nueva asignación</a>' : ''}</div></div>
    <input type="search" data-board-q value="${esc(boardQuery)}" placeholder="🔍 Buscar chofer, patente o modelo" aria-label="Buscar chofer o auto" style="width:100%;max-width:360px;margin-bottom:10px"/>
    <div class="chips" role="group" aria-label="Mostrar" style="margin-bottom:12px">${Object.entries(FILTERS).map(([k, [label, f]]) => `<button type="button" class="chip${k === boardFilter ? ' on' : ''}" data-filter="${k}" aria-pressed="${k === boardFilter}">${label} (${b.vehicles.filter(f).length})</button>`).join('')}</div>
    <div class="legend" style="margin-bottom:10px"><span style="--c:#12965c">Asignado</span><span style="--c:#d1373a">Libre</span><span style="--c:#7c6fd6">Turno finalizado</span><span style="--c:#4aa3f0">Cubre</span><span style="--c:#8b94a6">Reservado</span><span style="--c:#e0a100">En taller</span></div>
    <div class="shift-board">
      <div class="sb-row sb-head"><div>Auto</div>${Object.values(SHIFT_TITLE).map(([t, h]) => `<div><b>${t}</b> · ${h}</div>`).join('')}</div>
      ${list.map((v) => `<div class="sb-row" data-q="${esc(plain([v.plate, v.brand, v.model, v.category_name, ...['manana', 'noche'].flatMap((s) => [v[s].name, v[s].cover && v[s].cover.name])].join(' ')))}"><div class="sb-car"><b>${esc([v.brand, v.model].filter(Boolean).join(' '))}</b><small>${esc(v.plate)} · ${esc(v.category_name)}</small></div>${cell(v, 'manana')}${cell(v, 'noche')}</div>`).join('') || '<p class="muted" style="padding:16px">No hay autos para mostrar.</p>'}
      <p class="muted hidden" data-none style="padding:16px">Ningún chofer ni auto coincide con la búsqueda.</p>
    </div>`;
  const go = (date) => {
    boardDate = date;
    if (highlight) location.hash = '#/planning';
    else route();
  };
  $('[data-week]', view).addEventListener('click', () => {
    boardWeek(true);
    route();
  });
  $('[data-date]', view).addEventListener('change', (e) => e.target.value && go(e.target.value));
  // Filtra en la pantalla, sin volver a cargar: así no se pierde lo que se está escribiendo.
  const search = () => {
    const q = plain(boardQuery).replace(/\s+/g, '');
    $$('.sb-row[data-q]', view).forEach((r) => r.classList.toggle('hidden', !!q && !r.dataset.q.replace(/\s+/g, '').includes(q)));
    $('[data-none]', view).classList.toggle('hidden', !q || !!$('.sb-row[data-q]:not(.hidden)', view));
  };
  $('[data-board-q]', view).addEventListener('input', (e) => {
    boardQuery = e.target.value;
    search();
  });
  search();
  $$('[data-day]', view).forEach((x) => x.addEventListener('click', () => go(x.dataset.day === '0' ? '' : localISO(addDays(d, Number(x.dataset.day))).slice(0, 10))));
  $$('[data-filter]', view).forEach((x) =>
    x.addEventListener('click', () => {
      boardFilter = x.dataset.filter;
      route();
    }),
  );
  $$('[data-go]', view).forEach((x) => x.addEventListener('click', () => (location.hash = x.dataset.go)));
  $$('[data-do]', view).forEach((x) =>
    x.addEventListener('click', () => {
      const { car, shift } = x.parentElement.dataset;
      const v = b.vehicles.find((y) => y.id === Number(car));
      run(() => SHIFT_ACTIONS[x.dataset.do](v, v[shift], shift, b));
    }),
  );
  $('.just-made', view)?.scrollIntoView({ block: 'center' });
}

/**
 * Pedido de Fede (21/12): asignar un chofer a un turno (o un auto a un chofer) eligiendo de la lista de choferes, con el auto que tiene cada uno.
 * Si ya tiene auto, se le cambia (mismo alquiler); si el turno lo tiene otro, ese pasa a baja. Sin auto o nuevo, sigue en Nueva reserva.
 */
async function assignDriver({ vehicleId = null, shift = null, customerId = null }) {
  const today = localISO(new Date()).slice(0, 10);
  const [people, b] = await Promise.all([GET('/planning/drivers'), GET(`/planning/shifts?date=${today}${branchQS('&')}`)]);
  const cells = b.vehicles.flatMap((v) => ['manana', 'noche'].map((s) => ({ v, s, c: v[s] }))).filter((x) => ['libre', 'asignado', 'cubre'].includes(x.c.state));
  const shiftName = (s) => (s ? SHIFT_TITLE[s][0].toLowerCase() : 'auto entero');
  const where = (p) => (!p.rental ? 'sin auto' : p.rental.status === 'en_curso' ? `${p.rental.plate} · ${shiftName(p.rental.shift)}` : `reservado ${p.rental.plate || 'sin auto'}`);
  const fixedCell = vehicleId && cells.find((x) => x.v.id === vehicleId && x.s === shift);
  const fixedDriver = customerId && people.find((p) => p.id === customerId);
  const holder = (x) => (x && x.c.state !== 'libre' && x.c.status === 'en_curso' ? x.c : null);
  const options = fixedCell
    ? [['', 'Elegí al chofer'], ...people.filter((p) => p.full_name !== (holder(fixedCell) || {}).name && !p.blocked_reason).map((p) => [p.id, `${p.full_name} (${where(p)})`]), ['nuevo', '+ Chofer nuevo']]
    : [['', 'Elegí el auto y el turno'], ...cells.filter((x) => !(fixedDriver.rental && x.v.id === fixedDriver.rental.vehicle_id && x.s === fixedDriver.rental.shift)).map((x) => [`${x.v.id}|${x.s}`, `${x.v.plate} · ${shiftName(x.s)} · ${x.c.state === 'libre' ? 'libre' : `lo tiene ${x.c.name}`}`])];
  openModal(
    fixedCell ? `Asignar ${fixedCell.v.plate} · turno ${shiftName(shift)}` : `${fixedDriver.rental ? 'Cambiar de auto' : 'Asignar auto'} · ${fixedDriver.full_name}`,
    `<p style="margin-top:0">${fixedCell ? `${SHIFT_TITLE[shift][1]}. Si el chofer ya tiene auto, deja ese y se lleva este: sigue con su alquiler, su cuenta y sus pagos.` : `Ahora: ${esc(where(fixedDriver))}.`}</p>${formHtml(
      [
        { name: 'pick', label: fixedCell ? 'Chofer' : 'Auto y turno', type: 'select', required: true, full: true, options },
        { type: 'html', html: '<div class="full form-grid hidden" data-leave style="grid-column:1/-1"><h3 class="full" data-leave-title></h3><label>Km que marca<input name="in_km" type="number" step="any"/></label><label>Combustible<select name="in_fuel">' + FUEL_OPTS.map(([n, t]) => `<option value="${n}"${n === 8 ? ' selected' : ''}>${t}</option>`).join('') + '</select></label></div>' },
        { type: 'html', html: '<div class="full form-grid hidden" data-replace style="grid-column:1/-1"><h3 class="full" data-replace-title></h3><label class="full">Motivo de la baja<textarea name="replace_reason"></textarea></label><label>Km que marca<input name="replace_km" type="number" step="any"/></label><label>Combustible<select name="replace_fuel">' + FUEL_OPTS.map(([n, t]) => `<option value="${n}"${n === 8 ? ' selected' : ''}>${t}</option>`).join('') + '</select></label></div>' },
      ],
      {},
      'Asignar',
    )}`,
    async (d) => {
      const cell = fixedCell || cells.find((x) => `${x.v.id}|${x.s}` === d.pick);
      const p = fixedDriver || people.find((x) => String(x.id) === d.pick);
      const busy = holder(cell);
      if (p && p.rental && p.rental.status !== 'en_curso') throw new Error(`${p.full_name} tiene una reserva sin entregar (${p.rental.plate || 'sin auto'}): cambiale el auto desde esa reserva`);
      if (p && p.rental) {
        await POST('/planning/reassign', { reservation_id: p.rental.id, vehicle_id: cell.v.id, shift: cell.s, in_km: d.in_km, in_fuel: Number(d.in_fuel), replace_reason: d.replace_reason, replace_km: d.replace_km, replace_fuel: Number(d.replace_fuel) });
        toast(`${p.full_name} quedó en ${cell.v.plate}, turno ${shiftName(cell.s)}${busy ? ` y ${busy.name} pasó a baja` : ''}`);
        return route();
      }
      if (busy) await POST(`/reservations/${busy.id}/drop-out`, { reason: d.replace_reason, km: d.replace_km, fuel: Number(d.replace_fuel) });
      location.hash = `#/reservas/nueva?vehiculo=${cell.v.id}&desde=${today}&hasta=${localISO(addDays(new Date(`${today}T12:00`), 7)).slice(0, 10)}&turno=${cell.s}${p ? `&cliente=${p.id}` : ''}`;
    },
  );
  const form = $('#modal-body form');
  let typed = false;
  form.replace_reason.addEventListener('input', () => (typed = true));
  const show = () => {
    const cell = fixedCell || cells.find((x) => `${x.v.id}|${x.s}` === form.pick.value);
    const p = fixedDriver || people.find((x) => String(x.id) === form.pick.value);
    const leave = !!(p && p.rental && p.rental.status === 'en_curso' && cell && p.rental.vehicle_id !== cell.v.id);
    const busy = holder(cell);
    $('[data-leave]', form).classList.toggle('hidden', !leave);
    form.in_km.required = leave;
    if (leave) $('[data-leave-title]', form).textContent = `Auto que deja: ${p.rental.plate}`;
    $('[data-replace]', form).classList.toggle('hidden', !busy);
    form.replace_reason.required = form.replace_km.required = !!busy;
    if (busy) {
      $('[data-replace-title]', form).textContent = `${busy.name} tiene ese turno y pasa a baja (devuelve ${cell.v.plate})`;
      if (!typed) form.replace_reason.value = p ? `Lo reemplazó ${p.full_name}` : 'Lo reemplazó otro chofer';
    }
  };
  form.pick.addEventListener('change', show);
  show();
}

/** Cambiar el día libre de un alquiler: desde la reserva y desde los tres puntos del Calendario. */
const restDayModal = (r, done) =>
  openModal(
    'Cambiar día libre',
    `<p class="muted">Vale para los días que todavía no se sumaron a la cuenta. Los que ya están cargados quedan como están.</p>${formHtml(
      [{ name: 'rest_weekday', label: 'Día libre (no se cobra)', type: 'select', full: true, options: [['', 'Ninguno'], ...REST_DAYS] }],
      { rest_weekday: r.rest_weekday ?? '' },
    )}`,
    async (d) => {
      await PUT(`/reservations/${r.id}/rest-day`, { rest_weekday: d.rest_weekday });
      toast('Día libre cambiado');
      done();
    },
  );
const SHIFT_ACTIONS = {
  assign: (v, _c, shift) => assignDriver({ vehicleId: v.id, shift }),
  restDay: (_v, c) => restDayModal(c, route),
  shop: (v) =>
    openModal(
      `Mandar al taller · ${v.plate}`,
      formHtml(
        [
          { name: 'kind', label: 'Qué se le hace', type: 'select', required: true, options: MAINT_KINDS },
          { name: 'description', label: 'Justificación (por qué va al taller)', type: 'textarea', full: true, rows: 2, required: true },
        ],
        { kind: 'reparacion' },
        'Mandar al taller',
      ) + (v.status === 'alquilado' ? SHOP_RENTED : '<p class="muted">Mientras esté en el taller no se puede reservar ni entregar.</p>'),
      async (d) => {
        await POST('/maintenance', { ...d, vehicle_id: v.id, start_date: localISO(new Date()).slice(0, 10), km: v.km, status: 'abierto' });
        toast(`${v.plate} quedó en el taller`);
        route();
      },
    ),
  release: async (v) => {
    if (!(await confirmModal(v.status === 'alquilado' ? { title: `Sacar del taller · ${v.plate}`, text: 'El auto vuelve con su chofer y el alquiler se cobra de nuevo.', ok: 'Sacar del taller' } : { title: `${v.plate}: volver a ponerlo disponible`, text: 'El auto sale del taller o de "Fuera de servicio" y se puede asignar.', ok: 'Ponerlo disponible' }))) return;
    const today = localISO(new Date()).slice(0, 10);
    const open = (await GET(`/maintenance?q=${encodeURIComponent(v.plate)}`)).filter((m) => m.vehicle_id === v.id && m.status === 'abierto');
    for (const m of open) await PUT(`/maintenance/${m.id}`, { status: 'cerrado', end_date: today });
    if (!open.length && v.status !== 'alquilado') await PUT(`/vehicles/${v.id}`, { status: 'disponible' });
    toast(`${v.plate} volvió a la flota`);
    route();
  },
  move: (v, c, shift, b) => {
    const to = shift === 'manana' ? 'noche' : 'manana';
    const [title, hours] = SHIFT_TITLE[to];
    const tariffs = state.categories.filter((x) => x.active && isNightTariff(x) === (to === 'noche'));
    const tomorrow = localISO(addDays(new Date(`${b.today}T12:00`), 1)).slice(0, 10);
    openModal(
      `Cambiar de horario · ${c.name}`,
      `<p style="margin-top:0">Pasa al turno <b>${title.toLowerCase()}</b> (${hours}) con el mismo auto, ${esc(v.plate)}. La cuenta y los pagos siguen igual.</p>${formHtml(
        [
          { name: 'from', label: 'Desde cuándo', type: 'select', required: true, options: [[tomorrow, `Mañana ${fmtD(tomorrow)}`], [b.today, `Hoy ${fmtD(b.today)} (la jornada de hoy se cambia por la del turno nuevo)`]] },
          { name: 'tariff', label: 'Tarifa del turno nuevo', type: 'select', required: to === 'noche', options: [...(to === 'noche' ? [['', 'Elegí la tarifa de noche']] : []), ...tariffs.map((x) => [x.id, `${x.code} · ${money(x.daily_rate)}${x.weekend_rate > 0 ? ` (${weekendText(x)})` : ''}`])] },
        ],
        { from: tomorrow },
        'Cambiar de horario',
      )}`,
      async (d) => {
        const t = tariffs.find((x) => x.id === Number(d.tariff));
        await POST(`/reservations/${c.id}/move-shift`, { from: d.from, ...(t ? { day_rate: t.daily_rate, weekend_rate: t.weekend_rate, weekend_from: t.weekend_from } : {}) });
        toast(`${c.name} pasó al turno ${title.toLowerCase()}`);
        route();
      },
    );
    if (to === 'manana') $('#modal-body [name=tariff]').options[0].text = 'La del auto';
  },
  cover: async (v, c, shift, b) => {
    const alone = c.state === 'libre'; // turno libre: el cubre no reemplaza a nadie
    const people = (await GET('/customers')).filter((x) => (alone || x.full_name !== c.name || c.rest) && !x.blocked_reason); // en su día libre el titular puede cubrirse a sí mismo
    const base = Number(state.settings.cover_rate);
    const weekend = Number(state.settings.cover_weekend_rate) || base;
    const first = b.date < b.today ? b.today : b.date;
    openModal(
      `Asignar un cubre · ${alone ? v.plate : c.name}`,
      `<p style="margin-top:0">${alone ? 'Un chofer' : 'Otro chofer'} maneja ${esc(v.plate)} en el turno ${SHIFT_TITLE[shift][0].toLowerCase()} por unos días. Paga ${money(base)} por día${weekend === base ? '' : ` (${money(weekend)} de viernes a domingo)`}${alone ? '. El turno no tiene chofer fijo: cuando termina el cubre vuelve a quedar libre.' : ` y ${esc(c.name)} paga la diferencia.`}</p>${formHtml(
        [
          { name: 'customer_id', label: 'Quién cubre', type: 'select', required: true, full: true, options: [['', 'Elegí al chofer'], ...people.map((x) => [x.id, [x.full_name, x.doc_number].filter(Boolean).join(' · ')])] },
          { name: 'from', label: 'Desde', type: 'date', required: true },
          { name: 'to', label: shift === 'noche' ? 'Hasta la noche del' : 'Hasta (inclusive)', type: 'date', required: true },
          { type: 'html', html: '<p class="full notice" style="margin:0" role="status" data-cover-total></p>' },
        ],
        { from: first, to: first },
        'Asignar el cubre',
      )}<p class="muted" style="margin-bottom:0">¿No está en la lista? <a href="#/clientes">Cargalo primero en Clientes</a>.</p>`,
      async (d) => {
        if (alone) await POST('/planning/covers', { vehicle_id: v.id, shift, customer_id: Number(d.customer_id), from: d.from, to: d.to });
        else await POST(`/reservations/${c.id}/covers`, { customer_id: Number(d.customer_id), from: d.from, to: d.to });
        toast('Cubre asignado');
        boardDate = d.from;
        route();
      },
    );
    const form = $('#modal-body form');
    const show = () => {
      let total = 0;
      let n = 0;
      for (let x = new Date(`${form.from.value}T12:00`); n < 61 && localISO(x).slice(0, 10) <= form.to.value; x = addDays(x, 1), n++) total += [0, 5, 6].includes(x.getDay()) ? weekend : base;
      const back = shift === 'noche' ? localISO(addDays(new Date(`${form.to.value}T12:00`), 1)).slice(0, 10) : form.to.value;
      $('[data-cover-total]', form).textContent = n ? `Recibe el ${fmtD(form.from.value)} a las ${shift === 'noche' ? '19:00' : '7:00'} y devuelve el ${fmtD(back)} a las ${shift === 'noche' ? '7:00' : '19:00'}. Paga ${money(total)} por ${n} ${n === 1 ? 'turno' : 'turnos'}.` : 'Elegí desde y hasta qué día cubre.';
    };
    form.addEventListener('input', show);
    show();
  },
  endCover: (v, c, _shift, b) =>
    openModal(
      `Cubre de ${c.cover.name}`,
      `<p style="margin-top:0">${c.cover.alone ? `Cubre ${esc(v.plate)}` : `Cubre a ${esc(c.name)}`} del ${fmtD(c.cover.from_date)} al ${fmtD(c.cover.to_date)}.</p>${formHtml(
        [{ name: 'how', label: 'Qué hacer', type: 'select', required: true, full: true, options: [...(c.cover.from_date <= b.today && c.cover.to_date > b.today ? [['hoy', 'Termina hoy: paga hasta hoy']] : []), ['borrar', c.cover.alone ? 'Quitarlo entero: no paga nada y el turno queda libre' : `Quitarlo entero: no paga nada y ${c.name} paga los días completos`]] }],
        {},
        'Guardar',
      )}`,
      async (d) => {
        await POST(c.cover.alone ? `/planning/covers/${c.cover.cover_id}/end` : `/reservations/${c.id}/covers/${c.cover.id}/end`, { remove: d.how === 'borrar' });
        toast('Cubre actualizado');
        route();
      },
    ),
  drop: async (v, c) => {
    const live = c.status === 'en_curso';
    const r = live ? await GET(`/reservations/${c.id}`) : null;
    openModal(
      `Dar de baja · ${c.name}`,
      `<p style="margin-top:0">${live ? `Devuelve ${esc(v.plate)} ahora y el turno queda libre.${r.balance.pending > 0 ? ` Debe <b>${money(r.balance.pending)}</b>: la deuda queda en su alquiler.` : ''}` : 'Se cancela la reserva y el turno queda libre.'}</p>${formHtml(
        [
          { name: 'reason', label: 'Motivo de la baja', type: 'textarea', required: true, full: true },
          { name: 'km', label: live ? `Km que marca (último cargado: ${num(r.vehicle_km)})` : '', type: 'number', required: true, attrs: live ? `min="${r.vehicle_km}"` : '', when: () => live },
          { name: 'fuel', label: 'Combustible', type: 'select', options: FUEL_OPTS, required: true, when: () => live },
        ],
        live ? { fuel: r.vehicle_fuel ?? 8 } : {},
        'Dar de baja',
      )}`,
      async (d) => {
        const out = await POST(`/reservations/${c.id}/drop-out`, { reason: d.reason, km: d.km, fuel: live ? Number(d.fuel) : undefined });
        toast(live && out.balance.pending > 0 ? `Baja registrada: queda debiendo ${money(out.balance.pending)}` : 'Baja registrada: el turno quedó libre');
        route();
      },
    );
  },
};

// Pestaña Choferes (pedido de Fede, 21/12): cada chofer con su auto y turno, y desde ahí asignarle o cambiarle el auto.
let driversFilter = 'todos';
on(/^\/choferes$/, async (view) => {
  if (!boardOn()) return (location.hash = '#/planning');
  const people = await GET('/planning/drivers');
  const shiftName = (s) => (s ? SHIFT_TITLE[s][0].toLowerCase() : 'auto entero');
  const row = (p) => {
    const r = p.rental;
    const live = r && r.status === 'en_curso';
    const car = !r ? '<span class="muted">sin auto</span>' : live ? `${esc(r.plate)} · ${shiftName(r.shift)}` : `<span class="muted">reservado ${esc(r.plate || 'sin auto')}</span>`;
    const owes = !live ? (p.owed ? `debe ${money(p.owed.pending)}` : '') : r.pending > 0.005 ? `debe ${money(r.pending)}` : r.pending < -0.005 ? `${money(-r.pending)} a favor` : 'al día';
    const name = `${r || p.owed ? `<a href="#/reservas/${(r || p.owed).id}">${esc(p.full_name)}</a>` : esc(p.full_name)}${p.paused_reason ? `<br><small class="muted">Pausado: ${esc(p.paused_reason)}</small>` : ''}`;
    const pause = `<button type="button" data-pause="${p.id}">${p.paused_reason ? 'Reanudar chofer' : 'Pausar chofer'}</button>`;
    const menu = [
      live ? `<button type="button" data-go="#/reservas/${r.id}?accion=pay">Cobrar</button>` : '',
      `<button type="button" data-go="#/reservas/${r ? r.id : ''}">${live ? 'Ver alquiler' : 'Ver reserva'}</button>`,
      live && r.shift ? `<button type="button" data-go="#/reservas/${r.id}?accion=shiftChange">Finalizar turno</button>` : '',
      live && r.shift ? '<button type="button" data-do="move">Cambiar de horario</button>' : '',
      live && !p.blocked_reason ? `<button type="button" data-assign="${p.id}">Cambiar de auto</button>` : '',
      pause,
      '<button type="button" class="danger" data-do="drop">Dar de baja</button>',
    ].join('');
    const act = isContable() ? '' : r ? `<details class="menu sb-menu"><summary aria-label="Opciones de ${esc(p.full_name)}">⋯</summary><div class="menu-list" data-rental="${p.id}">${menu}</div></details>` : `<details class="menu sb-menu"><summary aria-label="Opciones de ${esc(p.full_name)}">⋯</summary><div class="menu-list">${p.owed ? `<button type="button" data-go="#/reservas/${p.owed.id}?accion=pay">Cobrar</button><button type="button" data-go="#/reservas/${p.owed.id}">Ver alquiler</button>` : ''}${p.blocked_reason || p.paused_reason ? '' : `<button type="button" data-assign="${p.id}">Asignar auto</button>`}${pause}</div></details>`;
    return `<tr data-kind="${p.paused_reason ? 'pausados' : live ? 'activos' : r ? 'reservados' : 'baja'}" data-name="${esc(`${p.full_name} ${p.doc_number || ''} ${r ? r.plate || '' : ''}`.toLowerCase())}"><td>${name}</td><td>${car}</td><td>${owes}</td><td style="text-align:right">${act}</td></tr>`;
  };
  const sorted = [...people].sort((a, b) => (b.rental?.status === 'en_curso') - (a.rental?.status === 'en_curso'));
  view.innerHTML = `
    <div class="page-head"><h1>Choferes</h1><div class="actions"><input type="search" data-find placeholder="Buscar por nombre, DNI o patente" aria-label="Buscar chofer"/></div></div>
    <div class="chips" role="group" aria-label="Mostrar" style="margin-bottom:12px">${[['todos', 'Todos', people.length], ['activos', 'Activos', people.filter((p) => !p.paused_reason && p.rental?.status === 'en_curso').length], ['baja', 'Baja (sin auto)', people.filter((p) => !p.paused_reason && !p.rental).length], ['pausados', 'Pausados', people.filter((p) => p.paused_reason).length]].map(([k, label, n]) => `<button type="button" class="chip${k === driversFilter ? ' on' : ''}" data-kind-filter="${k}" aria-pressed="${k === driversFilter}">${label} (${n})</button>`).join('')}</div>
    <div class="card"><table class="table"><thead><tr><th>Chofer</th><th>Auto y turno</th><th>Cuenta</th><th></th></tr></thead><tbody>${sorted.map(row).join('') || '<tr><td colspan="4" class="muted">Todavía no hay choferes cargados.</td></tr>'}</tbody></table></div>`;
  const show = () => {
    const q = $('[data-find]', view).value.trim().toLowerCase();
    $$('tbody tr[data-name]', view).forEach((tr) => (tr.hidden = (!!q && !tr.dataset.name.includes(q)) || (driversFilter !== 'todos' && tr.dataset.kind !== driversFilter)));
  };
  $('[data-find]', view).addEventListener('input', show);
  $$('[data-kind-filter]', view).forEach((x) =>
    x.addEventListener('click', () => {
      driversFilter = x.dataset.kindFilter;
      $$('[data-kind-filter]', view).forEach((y) => {
        y.classList.toggle('on', y === x);
        y.setAttribute('aria-pressed', y === x);
      });
      show();
    }),
  );
  show();
  $$('[data-go]', view).forEach((x) => x.addEventListener('click', () => (location.hash = x.dataset.go)));
  // Las mismas acciones del calendario, con el alquiler del chofer.
  const today = localISO(new Date()).slice(0, 10);
  $$('[data-do]', view).forEach((x) =>
    x.addEventListener('click', () => {
      const p = people.find((y) => y.id === Number(x.parentElement.dataset.rental));
      const r = p.rental;
      run(() => SHIFT_ACTIONS[x.dataset.do]({ id: r.vehicle_id, plate: r.plate || '' }, { id: r.id, name: p.full_name, status: r.status, shift: r.shift }, r.shift, { today, date: today }));
    }),
  );
  $$('[data-assign]', view).forEach((x) => x.addEventListener('click', () => run(() => assignDriver({ customerId: Number(x.dataset.assign) }))));
  $$('[data-pause]', view).forEach((x) =>
    x.addEventListener('click', () => {
      const p = people.find((y) => y.id === Number(x.dataset.pause));
      const save = (body, msg) => run(async () => (await POST(`/planning/drivers/${p.id}/pause`, body), toast(msg), route()));
      if (p.paused_reason) return save({ paused: false }, `${p.full_name} ya no está en pausa`);
      openModal(
        `Pausar a ${p.full_name}`,
        `<p class="muted" style="margin-top:0">Queda en el filtro "Pausados" con su motivo. No cambia su alquiler ni su cuenta${p.rental ? ': si deja el auto, dalo de baja aparte' : ''}.</p>${formHtml([{ name: 'reason', label: 'Motivo (morosidad, problemas personales…)', required: true, full: true, attrs: 'maxlength="200"' }], {}, 'Pausar')}`,
        async (d) => save({ reason: d.reason }, `${p.full_name} quedó en pausa`),
      );
    }),
  );
});

// ?r=ID: la reserva recién creada desde el calendario se ve resaltada al volver.
on(/^\/planning(?:\?r=(\d+))?$/, async (view, highlight) => {
  if (boardOn() && !boardWeek()) return shiftBoard(view, highlight);
  if (!planningFrom) {
    const t = new Date();
    planningFrom = new Date(t.getFullYear(), t.getMonth(), t.getDate() - 1);
    planningDays = planDefaultDays();
  }
  const days = planningDays;
  const fromStr = localISO(planningFrom).slice(0, 10);
  const p = await GET(`/planning?from=${fromStr}&days=${days}${branchQS('&')}`);
  const start = planningFrom.getTime();
  const span = days * 86400000;
  const pos = (s) => {
    const [d, t] = s.split('T');
    const [y, m, dd] = d.split('-').map(Number);
    const [hh, mi] = t.split(':').map(Number);
    return ((new Date(y, m - 1, dd, hh, mi).getTime() - start) / span) * 100;
  };
  const bar = (r) => {
    const l = Math.max(0, pos(r.pickup_at));
    const rr = Math.min(100, pos(r.return_at));
    if (rr <= 0 || l >= 100) return '';
    return `<div class="pl-bar ${r.status}${r.shift ? ` sh-${r.shift}` : ''}${String(r.id) === highlight ? ' just-made' : ''}${['pendiente', 'confirmada'].includes(r.status) ? ' pl-move' : ''}" data-id="${r.id}" style="left:${l}%;width:${Math.max(rr - l, 0.8)}%"${isAux() ? '' : ` data-href="#/reservas/${r.id}"`}
      title="${esc(r.code)} · ${esc(r.customer_name)} · ${fmtDT(r.pickup_at)} → ${fmtDT(r.return_at)}">${esc(r.customer_name)}</div>`;
  };
  const mbar = (m) => {
    const l = Math.max(0, pos(`${m.start_date || fromStr}T00:00`));
    const endD = m.end_date || localISO(addDays(planningFrom, days)).slice(0, 10);
    const rr = Math.min(100, pos(`${endD}T23:59`));
    if (rr <= 0 || l >= 100) return '';
    return `<div class="pl-bar mant" style="left:${l}%;width:${rr - l}%" title="En el taller: ${esc(maintKind(m.kind || ''))}">En el taller</div>`;
  };
  const todayStr = localISO(new Date()).slice(0, 10);
  const dayCells = Array.from({ length: days }, (_, i) => {
    const d = addDays(planningFrom, i);
    const ds = localISO(d).slice(0, 10);
    const wk = d.getDay() === 0 || d.getDay() === 6;
    return `<div class="${ds === todayStr ? 'today' : wk ? 'weekend' : ''}">${L(['Do', 'Lu', 'Ma', 'Mi', 'Ju', 'Vi', 'Sá'], ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'])[d.getDay()]} ${d.getDate()}/${d.getMonth() + 1}</div>`;
  }).join('');
  const track = `background-size:${100 / days}% 100%`;

  let rows = '';
  for (const cat of state.categories) {
    const vehicles = p.vehicles.filter((v) => v.category_id === cat.id);
    const unassigned = p.reservations.filter((r) => r.category_id === cat.id && !r.vehicle_id);
    if (!vehicles.length && !unassigned.length) continue;
    rows += `<div class="pl-row group"><div class="pl-label">${esc(cat.code)} · ${esc(cat.name)}</div><div></div></div>`;
    for (const v of vehicles) {
      const own = p.reservations.filter((r) => r.vehicle_id === v.id);
      rows += `<div class="pl-row"><div class="pl-label"><b>${esc(v.plate)}</b> <small>${esc(v.brand)} ${esc(v.model)}</small></div>
        <div class="pl-track${own.some((r) => r.shift) ? ' shifts' : ''}${['mantenimiento', 'fuera_servicio'].includes(v.status) ? '' : ' pl-drag'}" data-vehicle="${v.id}" style="${track}">${p.maintenance.filter((m) => m.vehicle_id === v.id).map(mbar).join('')}${p.reservations
          .filter((r) => r.vehicle_id === v.id)
          .map(bar)
          .join('')}</div></div>`;
    }
    // Reservas sin vehículo: una fila por reserva para que no se pisen.
    for (const r of unassigned) {
      rows += `<div class="pl-row"><div class="pl-label"><small class="error">Sin asignar</small> <small>${esc(r.code)}</small></div>
        <div class="pl-track" style="${track}">${bar(r)}</div></div>`;
    }
  }

  const asList = planAsList();
  const plateOf = Object.fromEntries(p.vehicles.map((v) => [v.id, v]));
  // Listado: las reservas de esas dos semanas, una por renglón, en orden de salida. Arranca en las confirmadas; el estado elegido se recuerda mientras dure la sesión.
  const listed = (st) => p.reservations.filter((r) => !st || r.status === st);
  const confirmed = listed(planListStatus);
  const listHtml = () =>
    confirmed.length
      ? `<div class="table-wrap"><table><thead><tr><th>Salida</th><th>Devolución</th><th>Cliente</th><th>Auto</th><th>Estado</th><th>Referencia</th></tr></thead><tbody>${confirmed
          .sort((a, b) => a.pickup_at.localeCompare(b.pickup_at))
          .map((r) => {
            const v = plateOf[r.vehicle_id];
            return `<tr class="click pl-item${String(r.id) === highlight ? ' just-made' : ''}" data-id="${r.id}"${isAux() ? '' : ` data-href="#/reservas/${r.id}"`}>
              <td class="nowrap">${fmtDT(r.pickup_at)}</td><td class="nowrap">${fmtDT(r.return_at)}</td><td>${esc(r.customer_name)}</td>
              <td>${v ? `<span class="plate">${esc(v.plate)}</span> ${esc([v.brand, v.model].filter(Boolean).join(' '))}` : `<span class="error">Sin asignar</span> · ${esc(r.category_code)}`}</td>
              <td>${badge(r.status)}</td><td class="nowrap">${esc(r.code)}</td></tr>`;
          })
          .join('')}</tbody></table></div>`
      : '<div class="card muted">No hay reservas de ese estado en estas dos semanas.</div>';
  view.innerHTML = `
    <div class="page-head"><h1>Calendario de autos</h1>
      <div class="actions">${boardOn() ? '<button class="btn" data-board>Ver asignaciones</button>' : ''}<button class="btn" data-plan-view>${asList ? 'Ver calendario' : 'Ver listado'}</button><button class="btn" data-nav="-7">◀ Semana</button><button class="btn" data-nav="0">Hoy</button><button class="btn" data-nav="7">Semana ▶</button></div></div>
    ${
      searchOn()
        ? `<div class="toolbar"><label>Buscar auto<input id="plan-q" type="search" placeholder="Placa, marca o modelo" value="${esc(planQuery)}"/></label>
      <label>Desde<input type="date" id="plan-from" value="${fromStr}"/></label><label>Hasta<input type="date" id="plan-to" value="${localISO(addDays(planningFrom, days - 1)).slice(0, 10)}"/></label>
      <button class="btn" type="button" data-plan-range>Ver</button></div>`
        : ''
    }
    ${
      asList
        ? `<p class="muted">Reservas del ${fmtD(fromStr)} al ${fmtD(localISO(addDays(planningFrom, days - 1)))}.</p>
           <div class="chips" role="group" aria-label="Estado" style="margin-bottom:10px">${PLAN_LIST_STATES.map(([st, label]) => `<button type="button" class="chip${st === planListStatus ? ' on' : ''}" data-list-st="${st}" aria-pressed="${st === planListStatus}">${label} (${listed(st).length})</button>`).join('')}</div>${listHtml()}`
        : `<div class="legend" style="margin-bottom:10px">
      <span style="--c:#e0a100">Pendiente</span><span style="--c:#1f6feb">Confirmada</span><span style="--c:#1a9b5b">En curso</span>
      <span style="--c:#8b94a6">Finalizada</span><span style="--c:#d1373a">En el taller</span><span>· Tocá una barra para abrir la reserva · <b>Para reservar, tocá en la fila de un auto el día de retiro y después el de devolución (con el mouse también podés arrastrar).</b> <b>Con el mouse, arrastrá una barra para mover la reserva, o soltala sobre otra para intercambiar los autos.</b></span></div>
    <div class="planning">
      <div class="pl-row head"><div class="pl-label"><small>Vehículo</small></div><div class="pl-days" style="grid-template-columns:repeat(${days},1fr)">${dayCells}</div></div>
      ${rows || '<p class="muted" style="padding:16px">No hay vehículos cargados.</p>'}
    </div>`
    }`;
  $$('[data-list-st]', view).forEach((b) =>
    b.addEventListener('click', () => {
      planListStatus = b.dataset.listSt;
      route();
    }),
  );
  $('[data-board]', view)?.addEventListener('click', () => {
    boardWeek(false);
    route();
  });
  $('[data-plan-view]', view).addEventListener('click', () => {
    try {
      localStorage.setItem(PLAN_VIEW_KEY, asList ? 'calendario' : 'lista');
    } catch {}
    route();
  });
  $$('[data-nav]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const n = Number(b.dataset.nav);
      if (n === 0) {
        planningFrom = null;
        planningDays = planDefaultDays();
      } else planningFrom = addDays(planningFrom, n);
      route();
    }),
  );
  if (searchOn()) {
    // Deja a la vista las filas del auto buscado (en el listado, los renglones); los títulos de categoría se ocultan mientras se busca.
    const filter = () => {
      planQuery = $('#plan-q', view).value;
      const t = planQuery.trim().toLowerCase();
      $$('.pl-row:not(.head), tbody tr', view).forEach((el) => {
        const text = (el.querySelector('.pl-label') || el).textContent.toLowerCase();
        el.style.display = !t || (!el.classList.contains('group') && text.includes(t)) ? '' : 'none';
      });
    };
    $('#plan-q', view).addEventListener('input', filter);
    filter();
    $('[data-plan-range]', view).addEventListener('click', () => {
      const a = $('#plan-from', view).value;
      const b = $('#plan-to', view).value;
      const n = Math.round((new Date(`${b}T00:00`) - new Date(`${a}T00:00`)) / 86400000) + 1;
      if (!a || !b || !(n >= 1)) return toast('Elegí una fecha desde y una hasta igual o posterior', true);
      if (n > 62) return toast('El calendario muestra hasta 62 días: achicá el rango', true);
      planningFrom = new Date(`${a}T00:00`);
      planningDays = n;
      route();
    });
  }
  if (isAux()) {
    // El auxiliar no entra a la reserva: una barra abre sus fotos y el km del auto.
    $$('.pl-bar[data-id], .pl-item', view).forEach((b) => b.addEventListener('click', () => run(() => auxTrip(p.reservations.find((r) => r.id === Number(b.dataset.id))))));
  } else if (!asList) {
    enableDragToBook($('.planning', view), p, days);
    enableDragToMove($('.planning', view), p, days);
  }
  $('.just-made', view)?.scrollIntoView({ block: 'center', inline: 'center' });
}, 'planning');

/**
 * Crear una reserva arrastrando (dedo o mouse) sobre la fila de un auto en el Planning.
 * Se marcan días completos: del primer día marcado a las 10:00 al día siguiente del último, a las 10:00.
 * Si el tramo pisa otra reserva o el taller, se marca en rojo y no se crea.
 */
function enableDragToBook(container, p, days) {
  const dayStr = (i) => localISO(addDays(planningFrom, i)).slice(0, 10);
  const todayIdx = Math.round((new Date(localISO(new Date()).slice(0, 10) + 'T00:00') - planningFrom) / 86400000);
  let drag = null;

  const dayAt = (track, clientX) => {
    const r = track.getBoundingClientRect();
    return Math.min(days - 1, Math.max(0, Math.floor(((clientX - r.left) / r.width) * days)));
  };

  // ¿El tramo [desde, hasta) se superpone con una reserva activa o un taller de ese auto?
  const clash = (vehicleId, from, to) =>
    p.reservations.some((r) => r.vehicle_id === vehicleId && ['pendiente', 'confirmada', 'en_curso'].includes(r.status) && r.pickup_at < to && r.return_at > from) ||
    p.maintenance.some((m) => m.vehicle_id === vehicleId && (m.start_date || '') <= to.slice(0, 10) && (m.end_date || '9999-12-31') >= from.slice(0, 10));

  const paint = () => {
    const a = Math.min(drag.startDay, drag.endDay);
    const b = Math.max(drag.startDay, drag.endDay);
    drag.from = `${dayStr(a)}T10:00`;
    drag.to = `${dayStr(b + 1)}T10:00`;
    drag.past = a < todayIdx;
    drag.bad = drag.past || clash(drag.vehicleId, drag.from, drag.to);
    const n = b - a + 1;
    drag.el.style.left = `${(a / days) * 100}%`;
    drag.el.style.width = `${(n / days) * 100}%`;
    drag.el.classList.toggle('bad', drag.bad);
    drag.el.textContent = drag.past ? 'No se puede reservar en el pasado' : drag.bad ? 'Ocupado en esas fechas' : `${n} día${n > 1 ? 's' : ''} · ${fmtD(drag.from)} → ${fmtD(drag.to)}`;
  };

  const start = (track, pointerId, x) => {
    const startDay = dayAt(track, x);
    drag = { track, vehicleId: Number(track.dataset.vehicle), startDay, endDay: startDay, x0: x, moved: false, el: document.createElement('div') };
    drag.el.className = 'pl-sel';
    track.appendChild(drag.el);
    try {
      track.setPointerCapture(pointerId);
    } catch {
      // el dedo ya se levantó: no hay a quién capturar
    }
    paint();
  };
  // Con el mouse se arrastra (o un clic reserva ese día). Con el dedo, deslizar mueve el calendario
  // y se reserva con dos toques: el día de retiro y después el de devolución (el mismo día otra vez: un día).
  let tap = null;
  let pick = null;
  const clearPick = () => {
    pick?.el.remove();
    pick = null;
  };
  container.addEventListener('pointerdown', (e) => {
    const track = e.target.closest('.pl-drag');
    if (!track || e.target.closest('.pl-bar') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    if (e.pointerType === 'mouse') return start(track, e.pointerId, e.clientX);
    tap = { track, x: e.clientX, y: e.clientY };
  });

  container.addEventListener('pointermove', (e) => {
    if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) tap = null; // se está moviendo el calendario
    if (!drag) return;
    if (Math.abs(e.clientX - drag.x0) > 6) drag.moved = true;
    const d = dayAt(drag.track, e.clientX);
    if (d !== drag.endDay) {
      drag.endDay = d;
      paint();
    }
  });

  const go = (d) => {
    if (d.bad) return toast(d.past ? 'No se puede reservar en días que ya pasaron' : 'Ese auto ya está ocupado (o en taller) en esas fechas', true);
    location.hash = `#/reservas/nueva?vehiculo=${d.vehicleId}&desde=${d.from.slice(0, 10)}&hasta=${d.to.slice(0, 10)}`;
  };
  const touchTap = (t) => {
    const day = dayAt(t.track, t.x);
    if (pick && pick.track === t.track && day >= pick.startDay) {
      // Segundo toque: el día de devolución.
      drag = pick;
      pick = null;
      drag.endDay = day;
      paint();
      const d = drag;
      drag = null;
      d.el.remove();
      return go(d);
    }
    // Primer toque (o un día anterior, u otro auto): ese es el día de retiro.
    clearPick();
    start(t.track, null, t.x);
    pick = drag;
    drag = null;
    if (pick.bad) {
      go(pick);
      return clearPick();
    }
    pick.el.textContent = 'Retiro';
    toast(`Retiro el ${fmtD(pick.from)}. Ahora tocá el día de devolución`);
  };
  const finish = (e) => {
    if (tap) {
      const t = tap;
      tap = null;
      if (e.type !== 'pointercancel') touchTap(t);
      return;
    }
    if (!drag) return;
    const d = drag;
    drag = null;
    d.el.remove();
    if (e.type === 'pointercancel') return;
    go(d);
  };
  container.addEventListener('pointerup', finish);
  container.addEventListener('pointercancel', finish);
}

/**
 * Mover una reserva arrastrando su barra con el mouse: a otro auto de la categoría, a otros días (días enteros, misma hora),
 * o sobre otra reserva para intercambiar los autos. En el celular se hace desde la reserva: "Cambiar de auto o intercambiar".
 */
function enableDragToMove(container, p, days) {
  const find = (id) => p.reservations.find((r) => r.id === Number(id));
  const shift = (at, n) => localISO(addDays(new Date(at), n)).slice(0, 16);
  let drag = null;

  const move = async (r, vehicleId, delta) => {
    const before = { vehicle_id: r.vehicle_id, pickup_at: r.pickup_at, return_at: r.return_at };
    const after = await run(() => PUT(`/reservations/${r.id}`, { vehicle_id: vehicleId, pickup_at: shift(r.pickup_at, delta), return_at: shift(r.return_at, delta) }));
    const oldTotal = Number(r.total);
    const changed = Number.isFinite(oldTotal) && Number(after.total) !== oldTotal;
    await route();
    toastUndo(changed ? `${L('Reserva movida. Nuevo total:', 'Booking moved. New total:')} ${money(after.total)}` : L('Reserva movida', 'Booking moved'), async () => {
      await run(() => PUT(`/reservations/${r.id}`, before));
      route();
    });
  };
  const swap = (r, other) =>
    openModal(
      'Intercambiar autos',
      `<form><p>${esc(r.customer_name)} ${L('se queda con el auto de', 'gets the car of')} ${esc(other.customer_name)}, ${L('y al revés. Las fechas y los precios no cambian.', 'and vice versa. Dates and prices stay the same.')}</p>
        <div class="actions"><button class="btn primary" type="submit">${L('Intercambiar', 'Swap')}</button></div></form>`,
      async () => {
        await POST(`/reservations/${r.id}/swap`, { reservation_id: other.id });
        toast('Autos intercambiados');
        route();
      },
    );

  container.addEventListener('pointerdown', (e) => {
    const bar = e.target.closest('.pl-move');
    if (!bar || e.pointerType !== 'mouse' || e.button !== 0) return;
    drag = { bar, r: find(bar.dataset.id), x0: e.clientX, y0: e.clientY, moved: false };
    bar.setPointerCapture(e.pointerId);
  });
  container.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    drag.moved = true;
    drag.bar.classList.add('pl-moving');
    drag.bar.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  const finish = async (e) => {
    if (!drag) return;
    const { bar, r, x0, moved } = drag;
    drag = null;
    bar.classList.remove('pl-moving');
    bar.style.transform = '';
    if (!moved || e.type === 'pointercancel') return;
    window.addEventListener('click', (c) => c.stopPropagation(), { capture: true, once: true }); // soltar no abre la reserva
    setTimeout(() => window.dispatchEvent(new Event('click')), 0); // por si soltó fuera de la barra y no hubo clic
    bar.style.visibility = 'hidden';
    const under = document.elementFromPoint(e.clientX, e.clientY);
    bar.style.visibility = '';
    const otherBar = under && under.closest('.pl-bar[data-id]');
    const track = under && under.closest('.pl-track[data-vehicle]');
    if (otherBar && otherBar !== bar) {
      const other = find(otherBar.dataset.id);
      if (!['pendiente', 'confirmada'].includes(other.status)) return toast('Ese auto ya está entregado: no se puede intercambiar', true);
      return swap(r, other);
    }
    if (!track) return;
    const vehicle = p.vehicles.find((v) => v.id === Number(track.dataset.vehicle));
    if (!vehicle) return;
    if (vehicle.category_id !== r.category_id) return toast('Sólo se puede mover a un auto de la misma categoría. Para cambiar de categoría, usá "Modificar fechas o datos".', true);
    if (['mantenimiento', 'fuera_servicio'].includes(vehicle.status)) return toast('Ese auto está en el taller', true);
    const delta = Math.round((e.clientX - x0) / (track.getBoundingClientRect().width / days));
    if (!delta && vehicle.id === r.vehicle_id) return;
    if (delta && shift(r.pickup_at, delta) < localISO(new Date()).slice(0, 16)) return toast('No se puede mover a una fecha que ya pasó', true);
    move(r, vehicle.id, delta).catch(() => {});
  };
  container.addEventListener('pointerup', finish);
  container.addEventListener('pointercancel', finish);
}

/* ============================================================
   Pantallas de ABM (flota, clientes, tarifas, mantenimiento)
   ============================================================ */
// Entrega y pre-entrega piden los datos del cliente que falten y su licencia: sin ellos, o con la licencia vencida antes de la devolución, no se entrega.
const DELIVERY_CUSTOMER = [
  ['doc_number', 'customer_doc', { label: 'Documento del cliente N°' }],
  ['phone', 'customer_phone', { label: 'Teléfono del cliente' }],
  ['email', 'customer_email', { label: 'Email del cliente', type: 'email' }],
  ['birth_date', 'customer_birth_date', { label: 'Fecha de nacimiento del cliente', type: 'date' }],
  ['address', 'customer_address', { label: 'Domicilio del cliente', full: true }],
];
function licenseFields(r) {
  return [
    ...DELIVERY_CUSTOMER.filter(([name, key]) => !r[key] && !(name === 'email' && hideEmail())).map(([name, , f]) => ({ name, required: name !== 'email' && !quickDelivery(), ...f })), // el email es opcional
    // Si el cliente no maneja, su licencia no se pide: la de los conductores está en "Titular y conductores".
    ...(r.customer_no_drive ? [] : [{ name: 'license_number', label: 'Licencia del cliente N°' }, { name: 'license_expiry', label: 'Vencimiento de la licencia', type: 'date', required: !quickDelivery() }]),
  ];
}
const licenseValues = (r) => ({ license_number: r.customer_license || '', license_expiry: r.customer_license_expiry || '' });
// Guarda la licencia en el cliente si cambió y devuelve el resto de los datos del formulario.
// Si vence antes de la devolución, avisa debajo del campo y devuelve null (la ventana queda abierta).
async function saveLicense(r, d, form) {
  const { license_number, license_expiry, ...rest } = d;
  const extra = {};
  for (const [name, key] of DELIVERY_CUSTOMER) if (!r[key] && name in rest) { if (rest[name]) extra[name] = rest[name]; delete rest[name]; }
  if (r.customer_no_drive) {
    if (Object.keys(extra).length) await PUT(`/customers/${r.customer_id}`, extra);
    return rest;
  }
  const input = form.license_expiry;
  form.querySelector('.field-error[data-for=license_expiry]')?.remove();
  input.removeAttribute('aria-invalid');
  const back = String(r.return_at).slice(0, 10);
  if (license_expiry < back && !quickDelivery()) {
    const when = license_expiry < localISO(new Date()).slice(0, 10) ? `venció el ${fmtD(license_expiry)}` : `vence el ${fmtD(license_expiry)}, antes de la devolución (${fmtD(back)})`;
    input.setAttribute('aria-invalid', 'true');
    input.closest('label').insertAdjacentHTML('afterend', `<p class="field-error box" data-for="license_expiry" role="alert">La licencia ${when}. Pedile al cliente una licencia vigente para entregarle el auto.</p>`);
    input.focus();
    return null;
  }
  if (Object.keys(extra).length || license_number !== (r.customer_license || '') || license_expiry !== (r.customer_license_expiry || ''))
    await PUT(`/customers/${r.customer_id}`, { ...extra, license_number, license_expiry });
  return rest;
}

// Medios de pago según el país: Mercado Pago es de Argentina; Yappy, de Panamá.
const payMethods = () => {
  const own = String(state.settings.extra_pay_methods || '').split('\n').map((m) => m.trim().slice(0, 40)).filter(Boolean).map((m) => [m, m]);
  const base = countryPayMethods();
  // Los de la agencia van antes de "otro", que queda último.
  return [...base.slice(0, -1), ...own.filter(([m]) => !base.some(([b]) => b === m)), base[base.length - 1]];
};
const countryPayMethods = () =>
  ({
    AR: ['efectivo', 'tarjeta', 'transferencia', 'mercadopago', 'otro'].map((m) => [m, m]),
    PA: [['efectivo', 'efectivo'], ['tarjeta', 'tarjeta (Visa o Mastercard)'], ['transferencia', 'transferencia'], ['yappy', 'Yappy'], ['paypal', 'PayPal'], ['link de pago', 'link de pago (Visa o Mastercard)'], ['otro', 'otro']],
  })[state.settings.country] || ['efectivo', 'tarjeta', 'transferencia', 'paypal', 'otro'].map((m) => [m, m]);
const has = (v) => v !== null && v !== undefined;
/** Saldo de Panapass del contrato: con cuánto salió, con cuánto volvió y la diferencia (lo que gastó el cliente en peajes). */
const panapassLine = (c) =>
  has(c.out_panapass) || has(c.in_panapass)
    ? `<dt>Panapass</dt><dd>${has(c.out_panapass) ? `salió con ${money(c.out_panapass)}` : 'sin saldo de salida'}${has(c.in_panapass) ? ` · volvió con ${money(c.in_panapass)}` : ''}${has(c.out_panapass) && has(c.in_panapass) ? ` · <b>diferencia ${money(c.out_panapass - c.in_panapass)}</b>` : ''}</dd>`
    : '';
// Panapass: el saldo de peajes del auto, sólo en Panamá.
const panapassOn = () => state.settings.country === 'PA';
const panapassField = (name, label) => (panapassOn() ? [{ name, label, type: 'number' }] : []);
// Tipos de documento según el país: en Argentina DNI; en el resto, cédula, pasaporte o R.U.C. (el primero es el que viene elegido).
// Fuera de Argentina no se ofrece DNI: uno guardado es el valor por omisión de la base, no una elección.
const docTypeOf = (t) => (!t || (t === 'DNI' && state.settings.country !== 'AR') ? docTypes()[0] : t);
const docTypes = () => (state.settings.country === 'AR' ? ['DNI', 'Pasaporte', 'CI', 'CUIT', 'RUT', 'Otro'] : ['Cédula', 'Pasaporte', 'R.U.C.', 'Otro']);
const docWord = () => 'Documento';
// Un cliente se reconoce por su documento, escrito con o sin guiones, puntos o espacios (igual que en el servidor).
const docKey = (d) => String(d || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const customerByDoc = async (doc) => (docKey(doc) ? (await GET(`/customers?q=${encodeURIComponent(doc)}`).catch(() => [])).find((x) => docKey(x.doc_number) === docKey(doc)) || null : null);
/** Al cargar un cliente, el documento ya era de otro: se muestra su ficha y se ofrece seguir con él. Devuelve ese cliente, o null con "Volver". */
const existingCustomer = async (e) => {
  const c = e.details && e.details.customer;
  if (!c) throw e;
  const card = [c.full_name, `${docTypeOf(c.doc_type)} ${c.doc_number}`, c.phone].filter(Boolean).join(' · ');
  return (await confirmModal({ title: 'Ese cliente ya está cargado', text: card, ok: 'Usar este cliente' })) ? c : null;
};
// Titular y conductores adicionales, lugar de trabajo y contacto alternativo: agencias con funciones en prueba, alquiler por días.
const partiesOn = () => !choferesMode();

const CUSTOMER_FIELDS = [
  { name: 'full_name', label: 'Nombre y apellido', required: true, full: true },
  { name: 'doc_type', label: 'Tipo doc.', type: 'select', options: () => docTypes().map((x) => [x, x]), get default() { return docTypes()[0]; } },
  { name: 'doc_number', label: 'Número de documento' },
  { name: 'phone', label: 'Teléfono / WhatsApp' },
  { name: 'email', label: 'Email', type: 'email', when: () => !hideEmail() },
  { name: 'birth_date', label: 'Fecha de nacimiento', type: 'date' },
  { name: 'license_number', label: 'Licencia de conducir N°' },
  { name: 'license_expiry', label: 'Vencimiento licencia', type: 'date' },
  { name: 'address', label: 'Domicilio', full: true },
  { name: 'workplace', label: 'Lugar de trabajo', when: partiesOn },
  { name: 'alt_contact', label: 'Contacto alternativo (nombre y teléfono)', when: partiesOn },
  // Choferes: licencia profesional, apps en las que trabaja y su garante.
  { name: 'license_class', label: 'Clase de licencia (ej. D1 profesional)', when: () => choferesMode() },
  { name: 'work_apps', label: 'Trabaja con (Uber, DiDi, Cabify, PedidosYa, remis…)', when: () => choferesMode() },
  { name: 'guarantor_name', label: 'Garante: nombre y apellido', when: () => choferesMode() },
  { name: 'guarantor_doc', label: 'Garante: documento', when: () => choferesMode() },
  { name: 'guarantor_phone', label: 'Garante: teléfono', when: () => choferesMode() },
  { name: 'guarantor_address', label: 'Garante: domicilio', when: () => choferesMode() },
  { name: 'notes', get label() { return custNotesOn() ? 'Notas del cliente (salen en la reserva, el contrato y la factura)' : 'Notas'; }, type: 'textarea', full: true },
  { name: 'internal_notes', label: 'Notas internas (sólo las ve el equipo; no salen en ningún documento)', type: 'textarea', full: true, when: seesInternalNotes },
];

const VEHICLE_FIELDS = [
  { name: 'plate', label: 'Placa', required: true },
  { name: 'category_id', label: 'Categoría', type: 'select', required: true, options: () => state.categories.map((c) => [c.id, `${c.code} · ${c.name}`]) },
  // Agencias con modalidad de pago: la modalidad y el monto van primero; su monto manda sobre la categoría.
  { name: 'pay_every', label: 'Modalidad de pago', type: 'select', required: true, options: [[24, 'Cada 24 horas'], [12, 'Cada 12 horas']], default: 24, when: payEveryOn },
  { name: 'period_rate', label: 'Monto que abona en cada pago (0 = el de la categoría)', type: 'number', default: 0, when: payModes },
  { name: 'brand', label: 'Marca' },
  { name: 'model', label: 'Modelo' },
  { name: 'year', label: 'Año', type: 'number' },
  { name: 'color', label: 'Color' },
  { name: 'branch_id', label: 'Sucursal actual', type: 'select', options: fleetBranchOptions },
  { name: 'status', label: 'Estado', type: 'select', required: true, options: ['disponible', 'alquilado', 'mantenimiento', 'fuera_servicio'], default: 'disponible' },
  { name: 'km', label: 'Kilometraje', type: 'number', default: 0 },
  { name: 'fuel', label: 'Combustible (octavos)', type: 'number', default: 8, attrs: 'min="0" max="8"' },
  { name: 'insurance_expiry', label: 'Vencimiento seguro', type: 'date' },
  { name: 'vtv_expiry', label: 'Vencimiento inspección técnica', type: 'date' },
  { name: 'registration_expiry', label: 'Vencimiento de la cédula de circulación', type: 'date', when: () => state.settings.country !== 'AR' },
  { name: 'insurance_company', label: 'Aseguradora' },
  { name: 'insurance_policy', label: 'N° de póliza' },
  { name: 'insurance_cost', label: 'Cuota mensual del seguro (se carga sola como gasto el día 1)', type: 'number', default: 0 },
  { name: 'permit_number', label: 'N° de habilitación (remis / apps)', when: () => choferesMode() },
  { name: 'permit_expiry', label: 'Vencimiento de la habilitación', type: 'date', when: () => choferesMode() },
  { name: 'service_due', label: 'Próximo service (fecha; avisa un mes antes)', type: 'date' },
  { name: 'service_every_km', label: 'Service cada (km, 0 = sin aviso)', type: 'number', default: 0 },
  // Cada auto puede cobrar distinto: su precio manda sobre el de la categoría.
  { name: 'period_rate', get label() { return `Precio por ${periodWord()} de este auto (0 = el de la categoría)`; }, type: 'number', default: 0, when: () => choferesMode() && !payModes() },
  { name: 'rest_day_rate', label: 'Precio de domingos y feriados de este auto (0 = el mismo)', type: 'number', default: 0, when: () => choferesMode() && state.settings.rent_period === 'dia' },
  { name: 'rest_day_free', label: 'Domingos y feriados libres (no se cobran)', type: 'checkbox', full: true, when: () => choferesMode() && state.settings.rent_period === 'dia' },
  { name: 'panapass_number', label: 'N° de Panapass', when: () => panapassOn() },
  { name: 'panapass', label: 'Saldo de Panapass', type: 'number', when: () => panapassOn() },
  { name: 'web_inquiry', label: 'En la web, solo consulta por WhatsApp (no se puede reservar ni pagar online)', type: 'checkbox', full: true },
  { name: 'notes', label: 'Notas', type: 'textarea', full: true },
];

/** Pantalla de listado + alta/edición/baja genérica. */
// rowFilter: qué filas mostrar (p. ej. solo los seguros); defaults: valores que se agregan al crear.
// summary(rows): una línea arriba de la tabla (p. ej. el total de los gastos que se ven).
function crudPage({ title, endpoint, fields, columns, searchable, after, before, head, extraActions, onEdit, confirmEdit, canWrite = () => true, canDelete, nav, rowFilter, defaults, summary, limit, searchHint, excel }) {
  const mayDelete = () => (canDelete ? canDelete() : canWrite());
  return async (view) => {
    if (before) await before();
    view.innerHTML = `<div class="page-head"><h1>${esc(title)}</h1>${canWrite() ? '<button class="btn primary" data-new>+ Agregar</button>' : ''}</div>
      ${searchable ? `<div class="toolbar"><input id="crud-q" type="search" placeholder="${esc(searchHint || 'Buscar…')}"/>${excel ? excelButton() : ''}</div>` : ''}
      ${summary ? '<div id="crud-summary"></div>' : ''}<div class="table-wrap" id="crud-table"></div>`;
    if (head) head($('.page-head', view));
    const load = async () => {
      const q = searchable ? $('#crud-q').value.trim() : '';
      // Con limit se pide uno de más, para saber si quedan otros sin mostrar.
      const got = await GET(`/${endpoint}?${new URLSearchParams({ ...(q && { q }), ...(limit && { limit: limit + 1 }) })}`);
      const more = limit && got.length > limit;
      const all = more ? got.slice(0, limit) : got;
      const rows = rowFilter ? all.filter(rowFilter) : all;
      if (summary) $('#crud-summary').innerHTML = summary(rows);
      $('#crud-table').innerHTML = rows.length
        ? `<table><thead><tr>${columns.map((c) => `<th>${esc(c.label)}</th>`).join('')}<th></th></tr></thead><tbody>
          ${rows
            .map(
              (r) => `<tr data-id="${r.id}">${columns.map((c) => `<td>${c.render ? c.render(r) : esc(r[c.key])}</td>`).join('')}
              <td class="right nowrap">${extraActions ? extraActions(r) : ''}${canWrite() ? '<button class="btn small" data-edit>Editar</button>' : ''}${mayDelete() ? ' <button class="btn small danger" data-del>Borrar</button>' : ''}</td></tr>`,
            )
            .join('')}</tbody></table>${more ? `<p class="muted" style="padding:10px 12px">Se ven los primeros ${limit}. Escribí arriba para encontrar a los demás.</p>` : ''}`
        : `<div class="card muted">${q ? 'No hay ninguno con eso.' : 'Todavía no hay registros.'}</div>`;
      $$('[data-edit]', view).forEach((b) =>
        b.addEventListener('click', () => {
          const row = rows.find((r) => r.id === Number(b.closest('tr').dataset.id));
          openModal(`Editar · ${title}`, formHtml(fields, row), async (d) => {
            if (confirmEdit && !(await confirmEdit(row, d))) return false;
            await PUT(`/${endpoint}/${row.id}`, d);
            toast('Guardado');
            if (after) await after();
            load();
          });
          if (onEdit) onEdit(row);
        }),
      );
      $$('[data-del]', view).forEach((b) =>
        b.addEventListener('click', async () => {
          if (!(await confirmModal({ title: `Borrar · ${title}`, text: 'Se borra para siempre de la lista.', ok: 'Borrar', danger: true }))) return;
          await run(() => DEL(`/${endpoint}/${b.closest('tr').dataset.id}`), 'Borrado');
          if (after) await after();
          load();
        }),
      );
      if (nav) $$('tbody tr', view).forEach((tr) => nav(tr, rows.find((r) => r.id === Number(tr.dataset.id))));
    };
    const nb = $('[data-new]', view);
    if (nb)
      nb.addEventListener('click', () =>
        openModal(`Agregar · ${title}`, formHtml(fields), async (d) => {
          await POST(`/${endpoint}`, { ...d, ...(defaults || {}) });
          toast('Guardado');
          if (after) await after();
          load();
        }),
      );
    if (excel)
      $('[data-excel]', view)?.addEventListener('click', async () => {
        const q = $('#crud-q').value.trim();
        const rows = await run(() => GET(`/${endpoint}${q ? `?q=${encodeURIComponent(q)}` : ''}`)); // todos, no sólo los primeros que se ven
        downloadList(excel.name, excel.headers, rows.map(excel.row));
      });
    if (searchable) {
      let t;
      $('#crud-q').addEventListener('input', () => {
        clearTimeout(t);
        t = setTimeout(load, 250);
      });
    }
    await load();
  };
}

const isAdmin = () => state.user && state.user.role === 'admin';

/* ---------- Autos: una tarjeta por auto. Primero qué auto es y si está libre; después los datos. ---------- */
const FLEET_FILTERS = [
  ['', 'Todos'],
  ['disponible', 'Disponibles'],
  ['alquilado', 'Alquilados'],
  ['mantenimiento', 'En el taller'],
  ['fuera_servicio', 'Fuera de servicio'],
];
// "Alquilado" no se elige a mano: lo ponen la entrega y la devolución (el servidor también lo controla).
const vehicleFields = (v) =>
  VEHICLE_FIELDS.map((f) =>
    f.name !== 'status'
      ? f
      : v && v.status === 'alquilado'
        ? { ...f, options: [['alquilado', 'Alquilado (vuelve a libre al registrar la devolución)']] }
        : { ...f, options: f.options.filter((o) => o !== 'alquilado') },
  );

// Taller: tipos de trabajo, con nombre para leer.
const MAINT_KINDS = [
  ['service', 'Service'],
  ['reparacion', 'Reparación'],
  ['neumaticos', 'Neumáticos'],
  ['chapa_pintura', 'Chapa y pintura'],
  ['limpieza', 'Limpieza'],
  ['otro', 'Otro'],
];
// En el taller: por estado o, si está alquilado, por tener un trabajo abierto (el chofer espera sin pagar).
const inShop = (v) => v.status === 'mantenimiento' || (v.status === 'alquilado' && !!(v.shop_kind || v.shop));
const SHOP_RENTED = '<p class="muted"><b>Está alquilado:</b> el alquiler sigue abierto y los días que empiecen con el auto en el taller no se cobran. Si le das otro auto, usá <b>Cambiar de auto</b>.</p>';
const maintKind = (k) => (MAINT_KINDS.find(([v]) => v === k) || [k, k])[1];

/** "hoy 10:00", "mañana 09:30" o "03/11 10:00": cuándo pasa algo, para leer de un vistazo. */
const whenShort = (s) => {
  const day = String(s).slice(0, 10);
  const today = localISO(new Date()).slice(0, 10);
  const label = day === today ? 'hoy' : day === localISO(addDays(new Date(), 1)).slice(0, 10) ? 'mañana' : day < today ? `el ${fmtD(s)} (atrasada)` : `el ${fmtD(s)}`;
  return `${label} ${esc(String(s).slice(11, 16))}`;
};
// Tarjeta del auto: además del estado de ahora, qué le toca después (sale, vuelve) y qué se le hace en el taller.
const nextMove = (v) => {
  const lines = [];
  if (inShop(v) && v.shop_kind) lines.push(`${ICON.wrench}<span><b>${esc(maintKind(v.shop_kind))}</b> desde el ${fmtD(v.shop_since)}</span>`);
  if (v.back_at) lines.push(`${ICON.in}<span>Vuelve <b>${whenShort(v.back_at)}</b></span>`);
  if (v.next_out) lines.push(`${ICON.out}<span>Próxima salida <b>${whenShort(v.next_out)}</b></span>`);
  const soon = v.next_out && v.next_out.slice(0, 10) <= localISO(new Date()).slice(0, 10);
  return lines.length ? `<div class="vcard-next${soon ? ' soon' : ''}">${lines.map((l) => `<p>${l}</p>`).join('')}</div>` : '';
};

on(
  /^\/flota(?:\?estado=(\w+))?$/,
  async (view, estado) => {
    if (isAux()) return auxFleet(view);
    let filter = FLEET_FILTERS.some(([k]) => k === estado) ? estado : '';
    view.innerHTML = `<div class="page-head"><h1>Autos</h1><div class="chips" style="margin:0 0 0 auto" role="group" aria-label="Ver como"><button type="button" class="chip" data-look="cards">Tarjetas</button><button type="button" class="chip" data-look="list">Lista</button></div><button class="btn primary" data-new>${ICON.plus}Agregar auto</button></div>
      <div class="fleet-bar"><input id="fleet-q" type="search" placeholder="Buscar por placa, marca o modelo" aria-label="Buscar auto"/>
        <div class="chips" id="fleet-chips" role="group" aria-label="Estado"></div>${excelButton()}</div>
      <div id="fleet"></div>`;
    // Seguro e inspección técnica: rojo si venció, ámbar si vence en 30 días.
    const doc = (label, d) => `<div><dt>${label}</dt><dd class="doc-${d ? dueTone(d) : 'wait'}">${d ? fmtD(d) : '—'}</dd></div>`;
    const card = (v) => `<article class="vcard st-${v.status}" data-id="${v.id}">
        ${v.photo ? `<img class="vcard-photo" alt="" loading="lazy" src="${catalogPhotoSrc('vehicles', v)}">` : ''}
        <div class="vcard-top">
          <div class="vcard-name"><b>${esc([v.brand, v.model].filter(Boolean).join(' ') || v.category_name)}</b><small>${[v.year, `Cat. ${esc(v.category_code)}`, esc(v.color || ''), choferesMode() && v.period_rate > 0 ? `${moneyRound(v.period_rate)} ${payEveryOn() && Number(v.pay_every) === 12 ? 'cada 12 h' : `por ${periodWord()}`}` : '', payEveryOn() && !(v.period_rate > 0) && Number(v.pay_every) === 12 ? 'paga cada 12 h' : '', choferesMode() && v.rest_day_free ? 'domingos libres' : ''].filter(Boolean).join(' · ')}</small></div>
          ${badge(v.status)}
        </div>
        <div class="vcard-id"><span class="plate">${esc(v.plate)}</span><span class="muted">${esc(v.branch_name || '')}</span></div>
        ${nextMove(v)}
        <dl class="vcard-facts">
          <div><dt>Km</dt><dd>${num(v.km || 0)}</dd></div>
          <div><dt>Combustible</dt><dd>${fuel(v.fuel) || '—'}</dd></div>
          ${doc('Seguro', v.insurance_expiry)}${doc(inspectionWord(), v.vtv_expiry)}${v.registration_expiry ? doc('Cédula de circulación', v.registration_expiry) : ''}${v.service_due ? doc('Service', v.service_due) : ''}${choferesMode() && v.permit_expiry ? doc('Habilitación', v.permit_expiry) : ''}
        </dl>
        <div class="vcard-actions">
          <button class="btn pill small" type="button" data-hist>${ICON.list}Historial</button>
          <button class="btn pill small" type="button" data-edit>Editar</button>
          <button class="btn pill small" type="button" data-papers>${ICON.doc}Papeles</button>
          ${v.status !== 'alquilado' && fleetBranchOptions().length > 1 ? '<button class="btn pill small" type="button" data-branch>Cambiar sucursal</button>' : ''}
          <button class="btn pill small${inShop(v) ? ' warm' : ''}" type="button" data-shop>${ICON.wrench}${inShop(v) ? 'Sacar del taller' : 'Mandar al taller'}</button>
          ${isAdmin() ? `<button class="btn icon danger" type="button" data-del aria-label="Borrar ${esc(v.plate)}" title="Borrar">${ICON.trash}</button>` : ''}
        </div>
      </article>`;
    // Fila de la vista en lista: lo mismo que la tarjeta, en una línea (útil con muchos autos).
    const row = (v) => `<tr class="vcard-row" data-id="${v.id}"><td><span class="plate">${esc(v.plate)}</span></td><td><b>${esc([v.brand, v.model].filter(Boolean).join(' ') || v.category_name)}</b>${v.year ? ` <small class="muted">${esc(v.year)}</small>` : ''}</td><td>${esc(v.category_code)}</td><td>${esc(v.branch_name || '')}</td><td>${badge(v.status)}</td><td class="right nowrap">${num(v.km || 0)}</td><td class="nowrap">${v.insurance_expiry ? `<span class="doc-${dueTone(v.insurance_expiry)}">${fmtD(v.insurance_expiry)}</span>` : '—'}</td><td class="nowrap right"><button class="btn small" type="button" data-hist>Historial</button> <button class="btn small" type="button" data-edit>Editar</button> <button class="btn small" type="button" data-papers>Papeles</button></td></tr>`;
    const table = (list) =>
      `<div class="table-wrap"><table><thead><tr><th>Placa</th><th>Auto</th><th>Categoría</th><th>Sucursal</th><th>Estado</th><th class="right">Km</th><th>Seguro vence</th><th></th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div>`;
    // Ajuste fleet_grouped: un título por categoría (en el orden de las tarifas) y debajo sus autos, en tarjetas o en lista.
    const grouped = (list, body) => {
      if (String(state.settings.fleet_grouped) !== '1') return body(list);
      const order = (code) => {
        const i = (state.categories || []).findIndex((c) => c.code === code);
        return i < 0 ? 999 : i;
      };
      const groups = new Map();
      for (const v of list) groups.set(v.category_code, [...(groups.get(v.category_code) || []), v]);
      return [...groups]
        .sort(([a], [b]) => order(a) - order(b) || String(a).localeCompare(String(b)))
        .map(([, vs]) => `<h2 style="margin:18px 0 8px">${esc(vs[0].category_name || vs[0].category_code || 'Sin categoría')} <small class="muted">(${vs.length})</small></h2>${body(vs)}`)
        .join('');
    };
    let look = 'cards';
    try {
      look = localStorage.getItem('fleet_look') === 'list' ? 'list' : 'cards';
    } catch {}
    let rows = [];
    const paint = () => {
      for (const b of view.querySelectorAll('[data-look]')) {
        b.classList.toggle('on', b.dataset.look === look);
        b.setAttribute('aria-pressed', b.dataset.look === look);
      }
      const counts = Object.fromEntries(FLEET_FILTERS.map(([k]) => [k, k ? rows.filter((v) => v.status === k).length : rows.length]));
      $('#fleet-chips').innerHTML = FLEET_FILTERS.filter(([k]) => !k || counts[k] || k === filter)
        .map(([k, l]) => `<button type="button" class="chip${k === filter ? ' on' : ''}" data-f="${k}" aria-pressed="${k === filter}">${l} <span class="chip-n">${counts[k]}</span></button>`)
        .join('');
      const list = filter ? rows.filter((v) => v.status === filter) : rows;
      $('#fleet').innerHTML = list.length
        ? grouped(list, (vs) => (look === 'list' ? table(vs) : `<div class="fleet">${vs.map(card).join('')}</div>`))
        : `<div class="card muted">${rows.length ? 'No hay autos en este estado.' : 'Todavía no cargaste autos. Tocá "Agregar auto" o pasalos desde una planilla en Más → Pasar datos de una planilla.'}</div>`;
    };
    const load = async () => {
      const q = $('#fleet-q').value.trim();
      rows = await GET(`/vehicles${q ? `?q=${encodeURIComponent(q)}${branchQS('&')}` : branchQS()}`);
      paint();
    };
    $('[data-excel]', view)?.addEventListener('click', () =>
      downloadList(
        'autos',
        ['Placa', 'Marca', 'Modelo', 'Año', 'Color', 'Categoría', 'Sucursal', 'Estado', 'Km', 'Vence el seguro', `Vence ${inspectionWord()}`],
        (filter ? rows.filter((v) => v.status === filter) : rows).map((v) => [v.plate, v.brand, v.model, v.year, v.color, v.category_name, v.branch_name, STATUS_LABEL[v.status] || v.status, v.km, fmtD(v.insurance_expiry), fmtD(v.vtv_expiry)]),
      ),
    );
    $('.page-head', view).addEventListener('click', (e) => {
      const b = e.target.closest('[data-look]');
      if (!b) return;
      look = b.dataset.look;
      try {
        localStorage.setItem('fleet_look', look);
      } catch {}
      paint();
    });
    $('#fleet-chips').addEventListener('click', (e) => {
      const b = e.target.closest('[data-f]');
      if (!b) return;
      filter = b.dataset.f;
      paint();
    });
    let t;
    $('#fleet-q').addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => run(load), 250);
    });
    $('#fleet').addEventListener('click', async (e) => {
      const box = e.target.closest('.vcard, .vcard-row');
      if (!box) return;
      const v = rows.find((x) => x.id === Number(box.dataset.id));
      const shopJobs = async () => (await GET(`/maintenance?q=${encodeURIComponent(v.plate)}`)).filter((m) => m.vehicle_id === v.id);
      if (e.target.closest('[data-hist]')) {
        const [hist, jobs, moves] = await Promise.all([GET(`/reservations?vehicle_id=${v.id}&limit=50`), shopJobs(), proOn() ? GET(`/vehicles/${v.id}/moves`) : []]);
        // Funciones en prueba: los traslados entre sucursales, con quién lo movió.
        const movesHtml = !proOn()
          ? ''
          : `<h3>Traslados entre sucursales</h3>${
              moves.length
                ? `<table class="mini"><thead><tr><th>Fecha</th><th>De</th><th>A</th><th>Quién</th></tr></thead><tbody>${moves.map((m) => `<tr><td class="nowrap">${fmtDT(m.at)}</td><td>${esc(m.from_name || '—')}</td><td>${esc(m.to_name || '—')}</td><td>${esc(m.user_name || '')}</td></tr>`).join('')}</tbody></table>`
                : '<p class="muted">Sin traslados registrados.</p>'
            }`;
        openModal(
          `Historial · ${v.plate}`,
          `<h3>Reservas</h3>${historyTable(hist)}<h3>Fotos de los alquileres</h3><div id="hist-photos">${
            hist.filter((r) => ['en_curso', 'finalizada'].includes(r.status)).map((r) => `<details data-photos="${r.id}"><summary><b>${esc(r.code)}</b> · ${fmtD(r.pickup_at)} → ${fmtD(r.return_at)} · ${esc(r.customer_name)}</summary><div class="muted">Cargando…</div></details>`).join('') ||
            '<p class="muted">Todavía no tuvo alquileres.</p>'
          }</div><h3>Taller</h3>${
            jobs.length
              ? `<table class="mini"><thead><tr><th>Fechas</th><th>Trabajo</th><th>Costo</th><th>Estado</th></tr></thead><tbody>${jobs
                  .map(
                    (m) =>
                      `<tr><td class="nowrap">${fmtD(m.start_date)} → ${fmtD(m.end_date) || '…'}</td><td><b>${esc(maintKind(m.kind))}</b>${m.description ? `<br><small class="muted">${esc(m.description)}</small>` : ''}</td><td class="nowrap">${m.cost ? money(m.cost) : '—'}</td><td>${m.status === 'abierto' ? '<span class="badge b-mantenimiento">En el taller</span>' : '<span class="badge b-finalizada">Terminado</span>'}</td></tr>`,
                  )
                  .join('')}</tbody></table>`
              : '<p class="muted">Nunca fue al taller.</p>'
          }${movesHtml}`,
          null,
          { wide: true },
        );
        // Las fotos de cada alquiler se piden recién al abrirlo.
        $$('#hist-photos [data-photos]').forEach((box) =>
          box.addEventListener(
            'toggle',
            () =>
              run(async () => {
                const files = (await GET(`/reservations/${box.dataset.photos}/files`)).filter((f) => ['entrega', 'devolucion'].includes(f.stage));
                const group = (stage) => {
                  const list = files.filter((f) => f.stage === stage);
                  return `<h4 style="margin:8px 0 4px">${STAGE_LABEL[stage]} <small class="muted">(${list.length})</small></h4><div class="thumbs">${
                    list.map((f) => `<a class="thumb" target="_blank" rel="noopener" title="${esc(f.name)}">${f.mime.startsWith('image/') ? `<img alt="${esc(f.name)}" data-thumb="${f.id}"/>` : `<span data-thumb="${f.id}">${fileWord(f)}</span>`}</a>`).join('') || '<span class="muted">Sin fotos.</span>'
                  }</div>`;
                };
                box.lastElementChild.outerHTML = `<div>${group('entrega')}${group('devolucion')}</div>`;
                $$('[data-thumb]', box).forEach((el) =>
                  fileUrl(Number(el.dataset.thumb))
                    .then((u) => {
                      if (el.tagName === 'IMG') el.src = u;
                      el.closest('a').href = u;
                    })
                    .catch(() => {}),
                );
              }),
            { once: true },
          ),
        );
      } else if (e.target.closest('[data-shop]')) {
        const today = localISO(new Date()).slice(0, 10); // el día de acá, no el de UTC: de noche caía en mañana
        if (inShop(v)) {
          // Sacar del taller: se cierran sus trabajos abiertos (con la fecha y el costo final) y vuelve a disponible.
          const open = (await shopJobs()).filter((m) => m.status === 'abierto');
          openModal(
            `Sacar del taller · ${v.plate}`,
            `${open.map((m) => `<p><b>${esc(maintKind(m.kind))}</b> desde el ${fmtD(m.start_date)}${m.description ? ` · ${esc(m.description)}` : ''}</p>`).join('')}` +
              formHtml(
                [
                  { name: 'end_date', label: 'Salió el', type: 'date', required: true },
                  { name: 'cost', label: 'Costo total (opcional)', type: 'number' },
                ],
                { end_date: today, cost: open.length === 1 ? open[0].cost || '' : '' },
                'Sacar del taller',
              ) +
              (v.status === 'alquilado' ? '<p class="muted">El auto vuelve con su chofer, el alquiler se cobra de nuevo y el trabajo queda en su historial.</p>' : '<p class="muted">El auto vuelve a <b>Disponible</b> y el trabajo queda en su historial.</p>'),
            async (d) => {
              for (const m of open) await PUT(`/maintenance/${m.id}`, { ...m, status: 'cerrado', end_date: d.end_date, cost: open.length === 1 && d.cost !== '' ? d.cost : m.cost });
              // Sin trabajos abiertos (quedó en taller a mano): se pasa a disponible desde la ficha.
              if (!open.length && v.status !== 'alquilado') await PUT(`/vehicles/${v.id}`, { ...v, status: 'disponible' });
              toast(`${v.plate} volvió a la flota`);
              load();
            },
          );
        } else {
          openModal(
            `Mandar al taller · ${v.plate}`,
            formHtml(
              [
                { name: 'kind', label: 'Qué se le hace', type: 'select', required: true, options: MAINT_KINDS },
                { name: 'start_date', label: 'Entra el', type: 'date', required: true },
                { name: 'km', label: 'Km', type: 'number' },
                { name: 'cost', label: 'Costo (opcional)', type: 'number' },
                { name: 'description', label: 'Justificación (por qué va al taller)', type: 'textarea', full: true, rows: 2, required: true },
              ],
              { kind: 'service', start_date: today, km: v.km },
              'Mandar al taller',
            ) + (v.status === 'alquilado' ? SHOP_RENTED : '') + '<p class="muted">Mientras esté en el taller no se puede reservar ni entregar. Cuando vuelva, tocá <b>Sacar del taller</b>.</p>',
            async (d) => {
              // Reservas que todavía no salieron y tenían este auto: avisar antes de sacarlo de circulación.
              const ahead = (await GET(`/reservations?vehicle_id=${v.id}&status=pendiente,confirmada&from=${d.start_date}`)).sort((a, b) => a.pickup_at.localeCompare(b.pickup_at));
              if (
                ahead.length &&
                !(await confirmModal({
                  title: `${v.plate} tiene ${plural(ahead.length, 'reserva', 'reservas')} por delante`,
                  text: `${ahead.map((r) => `${r.code} · ${r.customer_name} · retira el ${fmtD(r.pickup_at)}`).join(' — ')}. Si lo mandás al taller, a cada una se le asigna otro auto libre de la misma categoría; si no hay, queda sin auto para que la resuelvas.`,
                  ok: 'Mandar y reasignar',
                }))
              )
                return false;
              await POST('/maintenance', { ...d, vehicle_id: v.id, status: 'abierto' });
              if (ahead.length) {
                const moved = await POST(`/vehicles/${v.id}/release`, { reservation_ids: ahead.map((r) => r.id) });
                const lost = moved.filter((m) => !m.plate);
                toast(
                  lost.length
                    ? `${v.plate} quedó en el taller. ${plural(lost.length, 'reserva quedó', 'reservas quedaron')} sin auto: ${lost.map((m) => m.code).join(', ')}`
                    : `${v.plate} quedó en el taller y sus reservas pasaron a ${moved.map((m) => m.plate).join(', ')}`,
                  lost.length > 0,
                );
              } else toast(`${v.plate} quedó en el taller`);
              load();
            },
          );
        }
      } else if (e.target.closest('[data-branch]')) {
        openModal(
          `Cambiar sucursal · ${v.plate}`,
          formHtml([{ name: 'branch_id', label: 'Sucursal', type: 'select', options: fleetBranchOptions, required: true }], v, 'Cambiar sucursal'),
          async (d) => {
            if (settingOn('move_confirm') && Number(d.branch_id) !== v.branch_id && !(await confirmMove(v, d.branch_id))) return false;
            await PUT(`/vehicles/${v.id}`, { ...v, branch_id: Number(d.branch_id) });
            toast('Sucursal cambiada');
            load();
          },
        );
      } else if (e.target.closest('[data-edit]')) {
        openModal(`Editar · ${v.plate}`, formHtml(vehicleFields(v), v), async (d) => {
          if (settingOn('move_confirm') && d.branch_id && Number(d.branch_id) !== v.branch_id && !(await confirmMove(v, d.branch_id))) return false;
          await PUT(`/vehicles/${v.id}`, d);
          toast('Guardado');
          load();
        });
        catalogPhotoField('vehicles', v, 'Foto del auto (se ve en esta pantalla y en el link de reservas)', paint);
      } else if (e.target.closest('[data-papers]')) {
        openVehiclePapers(v);
      } else if (e.target.closest('[data-del]')) {
        if (!(await confirmModal({ title: `Borrar ${v.plate}`, text: 'El auto se borra de la flota. Si tiene reservas, no se puede borrar: ponelo "Fuera de servicio".', ok: 'Borrar auto', danger: true }))) return;
        await run(() => DEL(`/vehicles/${v.id}`), 'Auto borrado');
        load();
      }
    });
    $('[data-new]', view).addEventListener('click', () =>
      openModal('Agregar auto', formHtml(vehicleFields(null)), async (d) => {
        await POST('/vehicles', d);
        toast('Auto agregado');
        load();
      }),
    );
    await load();
  },
  'flota',
);

on(
  /^\/clientes$/,
  crudPage({
    title: 'Clientes',
    endpoint: 'customers',
    fields: CUSTOMER_FIELDS,
    // Funciones en prueba: cambiar el nombre, el documento o el nacimiento de un cliente pide confirmación.
    confirmEdit: (row, d) =>
      !proOn() ||
      !['full_name', 'doc_number', 'birth_date'].some((f) => String(row[f] ?? '') !== String(d[f] ?? '')) ||
      confirmModal({ title: 'Cambiar datos del cliente', text: `Vas a cambiar el nombre, el documento o la fecha de nacimiento de ${row.full_name}. Queda así en todas sus reservas.`, ok: 'Cambiar' }),
    searchable: true,
    searchHint: 'Buscar por nombre, documento o teléfono',
    excel: {
      name: 'clientes',
      headers: ['Nombre', 'Tipo de documento', 'Documento', 'Teléfono', 'Email', 'Dirección', 'Nacimiento', 'Licencia', 'Vencimiento de la licencia'],
      row: (c) => [c.full_name, docTypeOf(c.doc_type), c.doc_number, plainPhone(c.phone), c.email, c.address, fmtD(c.birth_date), c.license_number, fmtD(c.license_expiry)],
    },
    limit: 100,
    canWrite: () => true,
    canDelete: () => isAdmin(),
    columns: [
      { label: 'Nombre', render: (r) => `<b>${esc(r.full_name)}</b>${r.anonymized_at ? ' <span class="badge">anonimizado</span>' : ''}${r.blocked_reason ? ` <span class="badge b-cancelada" title="${esc(r.blocked_reason)}">bloqueado</span>` : ''}` },
      { label: 'Documento', render: (r) => (r.doc_number ? `${esc(docTypeOf(r.doc_type))} ${esc(r.doc_number)}` : '') },
      { label: 'Teléfono', key: 'phone' },
      { label: 'Email', key: 'email' },
      { label: 'Licencia', render: (r) => (r.license_number ? `${esc(r.license_number)} <small class="muted">${fmtD(r.license_expiry)}</small>` : '<span class="badge b-pendiente">Falta</span>') },
    ],
    extraActions: (r) =>
      `<button class="btn small" data-hist="${r.id}">Reservas</button> ${r.anonymized_at ? '' : `<button class="btn small" data-docs="${r.id}">Documentación</button> <button class="btn small" data-block="${r.id}">${r.blocked_reason ? 'Desbloquear' : 'Bloquear'}</button> `}${isAdmin() && !r.anonymized_at ? `<button class="btn small" data-anon="${r.id}">Anonimizar</button> ` : ''}`,
    nav: (tr, r) => {
      const b = tr.querySelector('[data-hist]');
      if (b)
        b.addEventListener('click', async () => {
          const rows = await GET(`/reservations?customer_id=${r.id}&limit=50`);
          const all = settingOn('customer_total') ? await GET(`/customers/${r.id}/total`) : null;
          openModal(`Reservas de ${r.full_name}`, `${all ? `<div class="notice">Total generado: <b>${money(all.total)}</b> en ${plural(all.rentals, 'alquiler', 'alquileres')}</div>` : ''}${historyTable(rows)}`);
        });
      tr.querySelector('[data-docs]')?.addEventListener('click', () => openDocuments(r.id, r.full_name));
      tr.querySelector('[data-block]')?.addEventListener('click', () =>
        r.blocked_reason
          ? openModal(
              `Desbloquear a ${r.full_name}`,
              `<p>Está bloqueado por: <b>${esc(r.blocked_reason)}</b></p><p>Al desbloquearlo vuelve a poder reservar.</p>
               <form><div class="actions"><button class="btn primary" type="submit">Desbloquear</button><button class="btn" type="button" data-close>Cancelar</button></div></form>`,
              async () => {
                await PUT(`/customers/${r.id}`, { blocked_reason: '' });
                toast('Cliente desbloqueado');
                route();
              },
            )
          : openModal(
              `Bloquear a ${r.full_name}`,
              formHtml([{ name: 'blocked_reason', label: 'Motivo (lo ve solo la agencia)', type: 'textarea', full: true, rows: 2, required: true }], {}, 'Bloquear') +
                '<p class="muted">No va a poder reservar por el link ni desde el sistema. Sus reservas ya hechas no cambian.</p>',
              async (d) => {
                if (!String(d.blocked_reason || '').trim()) return toast('Escribí el motivo');
                await PUT(`/customers/${r.id}`, { blocked_reason: String(d.blocked_reason).trim().slice(0, 300) });
                toast('Cliente bloqueado');
                route();
              },
            ),
      );
      const a = tr.querySelector('[data-anon]');
      if (a)
        a.addEventListener('click', () =>
          openModal(
            `Anonimizar a ${r.full_name}`,
            `<p>Se borran para siempre sus datos personales (nombre, documento, contacto, licencia, domicilio y notas).
             Sus reservas, pagos y contratos se conservan sin datos personales, para la contabilidad.</p>
             <p>Usalo cuando el cliente pida la baja de sus datos. <b>No se puede deshacer.</b></p>
             <form><div class="actions"><button class="btn danger" type="submit">Anonimizar</button><button class="btn" type="button" data-close>Cancelar</button></div></form>`,
            async () => {
              await POST(`/customers/${r.id}/anonymize`);
              toast('Cliente anonimizado');
              route();
            },
          ),
        );
    },
    onEdit: (r) => {
      if (!r.anonymized_at) docsButton(r);
    },
  }),
  'clientes',
);

function historyTable(rows) {
  return rows.length
    ? `<table><thead><tr><th>Código</th><th>Fechas</th><th>Cliente / Vehículo</th><th>Estado</th><th class="right">Total</th></tr></thead><tbody>${rows
        .map(
          (r) =>
            `<tr class="click" data-href="#/reservas/${r.id}"><td>${esc(r.code)}</td><td class="nowrap">${fmtD(r.pickup_at)} → ${fmtD(r.return_at)}</td><td>${esc(r.customer_name)} · ${esc(r.vehicle_plate || r.category_code)}</td><td>${badge(r.status)}</td><td class="right">${money(r.total)}</td></tr>`,
        )
        .join('')}</tbody></table>`
    : '<p class="muted">Sin reservas.</p>';
}
document.addEventListener('click', (e) => {
  if (e.target.closest('#modal [data-href]')) closeModal();
});

/* ---------- Gastos de cada auto (modo choferes): se restan en la caja de Estadísticas. ---------- */
// Los rubros propios de la agencia (Configuración) van antes de "Otro", que queda último.
const expenseKinds = () => {
  const own = String(state.settings.extra_expense_kinds || '').split('\n').map((m) => m.trim().slice(0, 40)).filter(Boolean).map((m) => [m, m]);
  return [...EXPENSE_KINDS.slice(0, -1), ...own.filter(([m]) => !EXPENSE_KINDS.some(([k, l]) => k === m || l === m)), EXPENSE_KINDS[EXPENSE_KINDS.length - 1]];
};
const EXPENSE_KINDS = [
  ['taller', 'Taller / mecánico'],
  ['repuestos', 'Repuestos'],
  ['combustible', 'Combustible'],
  ['seguro', 'Seguro'],
  ['patente', 'Impuestos del auto'],
  ['lavado', 'Lavado'],
  ['peajes', 'Peajes / Panapass'],
  ['estacionamiento', 'Estacionamiento'],
  ['legales', 'Gastos legales'],
  ['otro', 'Otro'],
];
let expenseVehicles = [];
on(
  /^\/gastos$/,
  crudPage({
    title: 'Gastos de los autos',
    // Planilla para Excel con los gastos de un mes (sin mes = todos).
    head: (h) => {
      const box = document.createElement('span');
      box.className = 'actions';
      box.innerHTML = `<input type="month" aria-label="Mes a descargar" title="Mes a descargar (vacío = todos)" value="${localISO(new Date()).slice(0, 7)}" style="width:auto"/><button class="btn" type="button">Descargar</button>`;
      $('h1', h).after(box);
      $('button', box).addEventListener('click', () => {
        const m = $('input', box).value;
        run(() => downloadCsv(`/expenses${m ? `?month=${m}` : ''}`, `gastos-${m || 'todos'}.csv`));
      });
    },
    endpoint: 'expenses',
    before: async () => {
      expenseVehicles = await GET('/vehicles');
    },
    fields: [
      { name: 'date', label: 'Fecha', type: 'date', required: true },
      { name: 'vehicle_id', label: 'Auto (vacío = gasto general)', type: 'select', options: () => expenseVehicles.map((v) => [v.id, [v.plate, v.brand, v.model].filter(Boolean).join(' · ')]) },
      { name: 'kind', label: 'Tipo', type: 'select', required: true, options: expenseKinds, default: 'taller' },
      { name: 'amount', label: 'Importe', type: 'number', required: true },
      { name: 'description', label: 'Detalle', full: true },
    ],
    searchable: true,
    canDelete: () => isAdmin(),
    // Total de lo que se ve (con la búsqueda aplicada) y lo de este mes.
    summary: (rows) => {
      const month = localISO(new Date()).slice(0, 7);
      const sum = (list) => list.reduce((a, e) => a + Number(e.amount || 0), 0);
      return `<div class="stat-tiles" style="margin-bottom:12px">
        <div class="stat-tile"><b>${money(sum(rows))}</b><span>gasto total (${plural(rows.length, 'gasto', 'gastos')})</span></div>
        <div class="stat-tile"><b>${money(sum(rows.filter((e) => String(e.date).startsWith(month))))}</b><span>gastado este mes</span></div>
      </div>`;
    },
    columns: [
      { label: 'Fecha', render: (e) => fmtD(e.date) },
      { label: 'Auto', render: (e) => (e.plate ? `<b>${esc(e.plate)}</b>` : '<span class="muted">General</span>') },
      { label: 'Tipo', render: (e) => esc((EXPENSE_KINDS.find(([k]) => k === e.kind) || [e.kind, e.kind])[1]) },
      { label: 'Detalle', key: 'description' },
      { label: 'Importe', render: (e) => money(e.amount) },
    ],
  }),
  'mas',
);

// El taller se maneja desde cada auto (botón "Taller"): la pantalla vieja lleva a Autos filtrado.
on(
  /^\/mantenimiento$/,
  () => {
    location.hash = '#/flota?estado=mantenimiento';
  },
  'flota',
);
// Recargos de la agencia: son ajustes (PUT /settings), no una lista como las otras pestañas.
async function surchargesTab(box) {
  const s = await GET('/settings');
  box.innerHTML = `<div class="page-head"><h1>Recargos</h1></div><div class="card">${formHtml(
    [
      { name: 'paypal_surcharge_pct', label: 'Recargo al cobrar con PayPal (%)', type: 'number', attrs: 'min="0" max="100"', when: () => s.country !== 'AR' }, // en Argentina no se cobra con PayPal
      { name: 'young_driver_fee', label: 'Recargo por conductor menor (una vez por alquiler)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'young_driver_age', label: 'Paga ese recargo quien tiene menos de (años)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'after_hours_fee', label: 'Recargo por retirar o devolver fuera de hora (una vez por alquiler)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'after_hours_from', label: 'Fuera de hora: desde las', type: 'time', when: () => !choferesMode() },
      { name: 'after_hours_to', label: 'Fuera de hora: hasta las (después no se entregan autos)', type: 'time', when: () => !choferesMode() },
      { name: 'one_way_fee', label: 'Recargo por devolver en otro lugar', type: 'number', when: () => !choferesMode() },
      { name: 'fuel_charge_per_eighth', label: 'Cargo por cada 1/8 de combustible faltante', type: 'number' },
      { name: 'grace_hours', label: 'Tolerancia (horas) antes de cobrar un día más', type: 'number' },
      { name: 'late_hour_fee', label: 'Precio de cada hora de más, pasada la tolerancia (0 = se cobra un día)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'late_hour_max', label: 'Horas de más que se cobran por hora (con más, es un día entero)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'km_limit_max_days', label: 'El límite de km rige en alquileres de hasta (días, 0 = siempre)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'weekend_rates_on', label: 'Usar la tarifa de fin de semana (retirando viernes, sábado o domingo, hasta 5 días)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'holiday_rates_on', label: 'Usar la tarifa de feriados (sólo en los días y temporadas de la lista)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'holidays', label: 'Feriados y temporadas con tarifa de feriado: fechas (25/12/2026) o rangos (20/12/2026-5/1/2027), separados por coma', full: true, when: () => !choferesMode() },
    ],
    s,
  )}</div>`;
  const form = $('form', box);
  $('[data-close]', form).remove();
  if (!isAdmin()) $('button[type=submit]', form).remove();
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    await run(() => PUT('/settings', formData(form)), 'Recargos guardados');
    await loadCatalogs();
  });
  // Recargos propios de la agencia: son adicionales de tipo "recargo"; se tildan al armar la reserva y el cliente no los ve en el cotizador.
  box.insertAdjacentHTML('beforeend', '<div id="rec-list" style="margin-top:24px"></div>');
  await crudPage({
    title: 'Otros recargos',
    endpoint: 'extras',
    fields: [
      { name: 'name', label: 'Nombre del recargo', required: true, full: true, attrs: 'placeholder="Ej.: Entrega fuera de horario"' },
      { name: 'price', label: 'Monto', type: 'number', required: true, default: 0 },
      { name: 'charge_type', label: 'Se cobra', type: 'select', options: [['fijo', 'Por alquiler'], ['dia', 'Por día']], required: true, default: 'fijo' },
      { name: 'delivery_zone', label: 'Zona de entrega a domicilio en el link de reservas (vacío = no se muestra al cliente)', full: true, attrs: 'placeholder="Ej.: Gamboa"', when: () => state.settings.chat_home === '1' },
      { name: 'categories', label: 'Solo para estas categorías (códigos separados por coma; vacío = todas)', full: true, attrs: 'placeholder="Ej.: SUV, CAM"', when: () => state.settings.chat_home === '1' },
      { name: 'active', label: 'Activo', type: 'checkbox', default: 1 },
    ],
    columns: [
      { label: 'Recargo', render: (r) => `<b>${esc(r.name)}</b>` },
      { label: 'Monto', render: (r) => `${money(r.price)} ${r.charge_type === 'dia' ? '/día' : '/alquiler'}` },
      { label: 'Activo', render: (r) => (r.active ? '✔' : '—') },
    ],
    canWrite: isAdmin,
    after: loadCatalogs,
    rowFilter: (r) => r.kind === 'recargo',
    defaults: { kind: 'recargo' },
  })($('#rec-list', box));
  $('#rec-list .page-head', box).insertAdjacentHTML('afterend', '<p class="muted tab-intro">Cargá los recargos que cobra tu agencia. Aparecen con una casilla al armar la reserva: se tildan y se suman al precio.</p>');
}
/* ---------- Tarifas y sucursales (pestañas) ---------- */
on(/^\/tarifas$/, async (view) => {
  const tabs = [
    {
      key: 'categories',
      label: 'Categorías y tarifas',
      onEdit: (row) => catalogPhotoField('categories', row, 'Foto de la categoría (se ve en el link de reservas; sin foto, sale la de uno de sus autos)'),
      fields: [
        { name: 'code', label: 'Código (el que usa el cotizador)', required: true },
        { name: 'name', label: 'Nombre', required: true },
        { name: 'daily_rate', label: 'Tarifa diaria', type: 'number', default: 0 },
        { name: 'weekly_rate', label: 'Tarifa semanal (7+ días, opcional)', type: 'number', default: 0 },
        { name: 'rate_1', label: 'Tarifa de 1 solo día (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'rate_6', label: 'Tarifa por día de 6 a 9 días (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'rate_10', label: 'Tarifa por día desde 10 días (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'weekend_rate', label: 'Tarifa por día de fin de semana (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'weekend_rate', label: 'Precio por día de fin de semana (0 = la diaria)', type: 'number', default: 0, when: () => payModes() },
        { name: 'weekend_from', label: 'Fin de semana', type: 'select', options: WEEKEND_FROM, default: '5', required: true, when: () => payModes() },
        { name: 'holiday_rate', label: 'Tarifa por día feriado o de temporada alta (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'young_rate', label: 'Tarifa por día para conductor joven (0 = no usar)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'no_deposit_fee', label: 'Recargo por día por alquilar sin depósito (0 = no se ofrece)', type: 'number', default: 0, when: () => !choferesMode() },
        { name: 'monthly_rate', label: 'Tarifa mensual (choferes)', type: 'number', default: 0, when: () => choferesMode() },
        { name: 'deposit', label: 'Garantía', type: 'number', default: 0 },
        { name: 'km_per_day', label: 'Km incluidos por día (0 = libres)', type: 'number', default: 0 },
        { name: 'km_per_period', label: payModes() ? 'Km incluidos por día (0 = libres; 1.750 por semana son 250)' : 'Km incluidos por período de alquiler (choferes, 0 = libres)', type: 'number', default: 0, when: () => choferesMode() },
        { name: 'rest_day_rate', label: 'Tarifa domingos y feriados (cobro por día, 0 = la diaria)', type: 'number', default: 0, when: () => choferesMode() },
        { name: 'extra_km_rate', label: 'Precio km excedente', type: 'number', default: 0 },
        { name: 'fuel_charge', label: 'Cargo por cada 1/8 de combustible faltante (0 = el general)', type: 'number', default: 0 },
        { name: 'seats', label: 'Plazas', type: 'number' },
        { name: 'transmission', label: 'Transmisión', type: 'select', options: [['Manual', 'Manual'], ['Automática', 'Automática']] },
        { name: 'active', label: 'Activa', type: 'checkbox', default: 1 },
        { name: 'aliases', label: 'Alias (nombres que usa el sitio web / cotizador, separados por coma)', full: true },
        { name: 'description', label: 'Descripción', type: 'textarea', full: true },
      ],
      columns: [
        { label: 'Código', render: (r) => `<b>${esc(r.code)}</b>` },
        { label: 'Nombre', key: 'name' },
        { label: 'Diaria', render: (r) => money(r.daily_rate) + (payModes() && r.weekend_rate > 0 ? `<br/><small class="muted">${weekendText(r)}</small>` : '') },
        { label: 'Semanal', render: (r) => (r.weekly_rate ? money(r.weekly_rate) : '—') },
        { label: 'Garantía', render: (r) => money(r.deposit) },
        { label: 'Km/día', render: (r) => esc(r.km_per_day || 'Libres') + (r.active ? '' : ' <span class="badge">inactiva</span>') },
      ],
    },
    {
      key: 'extras',
      label: 'Adicionales',
      fields: [
        { name: 'code', label: 'Código' },
        { name: 'name', label: 'Nombre', required: true },
        { name: 'price', label: 'Precio', type: 'number', default: 0 },
        { name: 'charge_type', label: 'Se cobra', type: 'select', options: [['dia', 'Por día'], ['fijo', 'Por alquiler']], required: true, default: 'dia' },
        { name: 'max_price', label: 'Tope por alquiler (0 = sin tope)', type: 'number', default: 0 },
        { name: 'categories', label: 'Solo para estas categorías (códigos separados por coma; vacío = todas)', full: true, attrs: 'placeholder="Ej.: SUV, CAM"' },
        { name: 'active', label: 'Activo', type: 'checkbox', default: 1 },
        { name: 'aliases', label: 'Alias (separados por coma)', full: true },
      ],
      columns: [
        { label: 'Código', key: 'code' },
        { label: 'Nombre', key: 'name' },
        { label: 'Precio', render: (r) => `${money(r.price)} ${r.charge_type === 'dia' ? '/día' : '/alquiler'}` },
        { label: 'Tope', render: (r) => (r.max_price ? money(r.max_price) : '—') },
        { label: 'Activo', render: (r) => (r.active ? '✔' : '—') },
      ],
      rowFilter: (r) => !['seguro', 'recargo'].includes(r.kind), // los recargos propios van en su pestaña
    },
    {
      // Los seguros son adicionales de tipo "seguro": en cada reserva se elige uno (y figura su franquicia).
      key: 'seguros',
      endpoint: 'extras',
      label: 'Seguros',
      intro: 'Cargá las coberturas que ofrecés, con su precio y su franquicia (lo que paga el cliente si hay un daño). En cada reserva se elige una, y figura en el voucher y en el contrato.',
      fields: [
        { name: 'name', label: 'Nombre del seguro', required: true, full: true, attrs: 'placeholder="Ej.: Cobertura total (sin franquicia)"' },
        { name: 'price', label: 'Precio (0 = incluido en la tarifa)', type: 'number', default: 0 },
        { name: 'one_day_price', label: 'Precio si el alquiler es de 1 día (0 = el mismo)', type: 'number', default: 0 },
        { name: 'km_free', label: 'Con esta cobertura el kilometraje es libre (no se cuentan km incluidos ni excedentes)', type: 'checkbox', full: true, when: () => proOn() },
        { name: 'charge_type', label: 'Se cobra', type: 'select', options: [['dia', 'Por día'], ['fijo', 'Por alquiler']], required: true, default: 'dia' },
        { name: 'deductible', label: 'Franquicia (0 = sin franquicia)', type: 'number', default: 0 },
        { name: 'max_price', label: 'Tope por alquiler (0 = sin tope)', type: 'number', default: 0 },
        { name: 'categories', label: 'Solo para estas categorías (códigos separados por coma; vacío = todas)', full: true, attrs: 'placeholder="Ej.: SUV, CAM"' },
        { name: 'code', label: 'Código (opcional)' },
        { name: 'active', label: 'Activo', type: 'checkbox', default: 1 },
      ],
      columns: [
        { label: 'Seguro', render: (r) => `<b>${esc(r.name)}</b>` },
        { label: 'Precio', render: (r) => (r.price ? `${money(r.price)} ${r.charge_type === 'dia' ? '/día' : '/alquiler'}` : 'Incluido') },
        { label: 'Franquicia', render: (r) => (r.deductible ? money(r.deductible) : 'Sin franquicia') },
        { label: 'Activo', render: (r) => (r.active ? '✔' : '—') },
      ],
      rowFilter: (r) => r.kind === 'seguro',
      defaults: { kind: 'seguro' },
    },
    {
      key: 'seasons',
      label: 'Temporadas',
      fields: [
        { name: 'name', label: 'Nombre', required: true, full: true },
        { name: 'start_date', label: 'Desde', type: 'date', required: true },
        { name: 'end_date', label: 'Hasta', type: 'date', required: true },
        { name: 'multiplier', label: 'Multiplicador (1.3 = +30%)', type: 'number', default: 1 },
      ],
      columns: [
        { label: 'Temporada', key: 'name' },
        { label: 'Desde', render: (r) => fmtD(r.start_date) },
        { label: 'Hasta', render: (r) => fmtD(r.end_date) },
        { label: 'Ajuste', render: (r) => `${r.multiplier >= 1 ? '+' : ''}${Math.round((r.multiplier - 1) * 100)}%` },
      ],
    },
    {
      key: 'promotions',
      label: 'Promociones',
      intro: 'Elegí el auto, el precio y los días. El cotizador la muestra sola, con tu tarifa tachada.',
      fields: [
        { name: 'name', label: 'Nombre de la promo', required: true, full: true },
        { name: 'category_id', label: 'Auto', type: 'select', required: true, options: () => state.categories.map((x) => [x.id, x.name]) },
        { name: 'promo_rate', label: 'Precio por día con la promo', type: 'number', required: true },
        { name: 'start_date', label: 'Desde', type: 'date', required: true },
        { name: 'days', label: 'Cantidad de días', type: 'number' },
        { name: 'end_date', label: 'O hasta esta fecha', type: 'date' },
        { name: 'min_days', label: 'Días mínimos de alquiler', type: 'number', when: () => proOn() },
        { name: 'active', label: 'Activa', type: 'checkbox', default: 1 },
      ],
      columns: [
        { label: 'Promo', render: (r) => `<b>${esc(r.name)}</b>${r.min_days > 1 ? ` <span class="badge">desde ${r.min_days} días</span>` : ''}${r.active ? '' : ' <span class="badge">pausada</span>'}` },
        { label: 'Auto', render: (r) => esc((state.categories.find((x) => x.id === r.category_id) || {}).name || '—') },
        { label: 'Precio por día', render: (r) => `<s>${money((state.categories.find((x) => x.id === r.category_id) || {}).daily_rate || 0)}</s> ${money(r.promo_rate)}` },
        { label: 'Días', render: (r) => `${fmtD(r.start_date)} → ${fmtD(r.end_date)}` },
      ],
    },
    { key: 'recargos', label: 'Recargos' },
    {
      key: 'branches',
      label: 'Sucursales / lugares de entrega',
      fields: [
        { name: 'code', label: 'Código', required: true },
        { name: 'name', label: 'Nombre', required: true },
        { name: 'address', label: 'Dirección', full: true },
        { name: 'phone', label: 'Teléfono' },
        { name: 'active', label: 'Activa', type: 'checkbox', default: 1 },
        { name: 'aliases', label: 'Alias (cómo lo nombra el sitio web, separados por coma)', full: true },
        { name: 'pickup_from', label: 'Cotizador web: se retira desde las (vacío = sin límite)', type: 'time' },
        { name: 'late_after', label: 'Cotizador web: reservas hechas después de las', type: 'time' },
        { name: 'late_pickup_from', label: '…se retiran recién desde las', type: 'time' },
        { name: 'fee', label: 'Recargo por entregar o devolver acá (una vez por alquiler)', type: 'number', default: 0 },
        { name: 'fee_free_days', label: 'Ese recargo no se cobra desde (días de alquiler, 0 = se cobra siempre)', type: 'number', default: 0 },
        { name: 'fee_by_category', label: 'Recargo distinto para algunas categorías (código:precio, por ejemplo SUV:250, CAM:270)', full: true },
        { name: 'hours', label: 'Horarios (salen en el voucher)', type: 'textarea', full: true, rows: 2 },
        { name: 'pickup_only', label: 'Es sólo un punto de entrega o devolución (por ejemplo un aeropuerto): se elige en las reservas, pero no guarda autos ni aparece en la lista de sucursales', type: 'checkbox', full: true, when: () => proOn() },
        { name: 'express_24h', label: 'Sin personal fijo (por ejemplo el aeropuerto): las reservas del link con menos de 24 hs son express', type: 'checkbox', full: true },
      ],
      columns: [
        { label: 'Código', render: (r) => `<b>${esc(r.code)}</b>` },
        { label: 'Nombre', key: 'name' },
        { label: 'Dirección', key: 'address' },
        { label: 'Alias', render: (r) => `<small class="muted">${esc(r.aliases || '')}</small>` },
        { label: 'Activa', render: (r) => (r.active ? '✔' : '—') },
      ],
    },
  ];
  if (choferesMode()) tabs.splice(0, tabs.length, ...tabs.filter((t) => !['extras', 'seguros', 'seasons'].includes(t.key)));
  const current = tabs.some((t) => t.key === state.tarifasTab) ? state.tarifasTab : 'categories';
  view.innerHTML = `<div class="tabs">${tabs.map((t) => `<button data-tab="${t.key}" class="${t.key === current ? 'active' : ''}">${t.label}</button>`).join('')}</div><div id="tab-body"></div>
    ${isAdmin() ? '' : '<p class="muted">Sólo los administradores pueden modificar tarifas.</p>'}`;
  $$('[data-tab]', view).forEach((b) =>
    b.addEventListener('click', () => {
      state.tarifasTab = b.dataset.tab;
      route();
    }),
  );
  if (current === 'recargos') return surchargesTab($('#tab-body', view));
  const tab = tabs.find((t) => t.key === current);
  await crudPage({ title: tab.label, endpoint: tab.endpoint || tab.key, fields: tab.fields, columns: tab.columns, canWrite: isAdmin, after: loadCatalogs, onEdit: tab.onEdit,rowFilter: tab.rowFilter, defaults: tab.defaults })($('#tab-body'));
  if (tab.intro) $('#tab-body .page-head').insertAdjacentHTML('afterend', `<p class="muted tab-intro">${esc(tab.intro)}</p>`);
}, 'tarifas');

/* ============================================================
   Cotizador / formulario web
   ============================================================ */
on(/^\/cotizador$/, async (view) => {
  const d = await GET('/integration');
  const copy = (id, value) => `<div class="copy"><input id="${id}" readonly value="${esc(value)}"/><button class="btn small" type="button" data-copy="${id}">Copiar</button></div>`;
  const tab = state.cotTab || 'web';
  const tabs = [
    ['web', 'Formulario web'],
    ['api', 'API del cotizador'],
    ['inbox', `Bandeja (${d.inbox.filter((x) => x.status === 'error').length} con error)`],
    ['out', 'Avisos salientes y WhatsApp'],
  ];
  view.innerHTML = `
    <div class="page-head"><h1>Integración con el cotizador</h1></div>
    <p class="muted">Las cotizaciones aceptadas en el sitio web o en el cotizador entran solas como reservas, sin volver a cargar los datos a mano.</p>
    <div class="tabs">${tabs.map(([k, l]) => `<button data-tab="${k}" class="${k === tab ? 'active' : ''}">${l}</button>`).join('')}</div>
    <div id="cot-body"></div>`;
  $$('[data-tab]', view).forEach((b) =>
    b.addEventListener('click', () => {
      state.cotTab = b.dataset.tab;
      route();
    }),
  );
  const body = $('#cot-body');

  if (tab === 'web') {
    const fromWeb = d.inbox.filter((i) => i.channel === 'web');
    const siteSet = d.webform.allowed_origins && !/discoverushuaia/.test(d.webform.allowed_origins);
    const devNote = `Hola! Necesito conectar el formulario de cotización de mi página con mi sistema de reservas. Pegá esta línea antes de </body> en la página del cotizador:\n\n${d.webform.script_tag}\n\nEl formulario sigue funcionando igual: solo manda una copia de cada pedido al sistema. Si la página tiene más de un formulario, cambiá data-form="form" por el selector del cotizador.`;
    const guide = `<div class="card stack" style="margin-bottom:16px">
        <h2>Dejar tu página conectada</h2>
        <form id="site-form" class="stack"><label><b>1.</b> Dirección de tu página<input name="webform_site" required placeholder="mipagina.com" value="${siteSet ? esc(d.webform.allowed_origins.split(',').pop()) : ''}"/></label>
          ${siteSet ? '<small class="muted">Ya acepta pedidos de esa página.</small>' : '<small class="error">Falta: sin esto, los pedidos de tu página no entran.</small>'}
          <div class="actions"><button class="btn">Guardar la dirección</button></div></form>
        <label><b>2.</b> Mandale esto a quien hace tu página<textarea id="dev-note" readonly rows="7" data-notr>${esc(devNote)}</textarea></label>
        <div class="actions"><button class="btn" type="button" data-copy="dev-note">Copiar</button></div>
        <p><b>3.</b> Mandá una cotización de prueba desde tu página. ${fromWeb.length ? `<span class="badge b-confirmada">Conectada</span> Último pedido: ${esc(fromWeb[0].received_at)}` : '<span class="badge b-pendiente">Todavía no llegó ningún pedido</span>'}</p>
      </div>`;
    body.innerHTML = `${guide}
      <div class="grid cols-2">
        <div class="card stack">
          <h2>Conectar el formulario del sitio</h2>
          <p>Opción A (recomendada): pegar esta línea en la página del cotizador, antes de <code>&lt;/body&gt;</code>. El formulario sigue funcionando igual que hoy y además envía una copia al sistema:</p>
          ${copy('wf-script', d.webform.script_tag)}
          <p>Opción B: que el formulario envíe directamente a esta dirección (<code>action</code> del form, método POST):</p>
          ${copy('wf-action', d.webform.action_url)}
          <p class="muted">Cada solicitud entra como <b>reserva pendiente</b> con origen "Formulario web". El precio se calcula con tus tarifas.
          Si falta un dato o no se reconoce la categoría/lugar, queda en la Bandeja para resolverla a mano.</p>
        </div>
        <form class="card stack" id="wf-form">
          <h2>Configuración</h2>
          <label class="check"><input type="checkbox" name="webform_enabled" ${d.webform.enabled ? 'checked' : ''}/> Recibir solicitudes del formulario web</label>
          <label>Sitios autorizados (separados por coma)<input name="webform_allowed_origins" value="${esc(d.webform.allowed_origins)}"/></label>
          <label>Página de "gracias" a la que volver (opción B, opcional)<input name="webform_redirect_url" value="${esc(d.webform.redirect_url)}" placeholder="https://www.discoverushuaia.com.ar/gracias.html"/></label>
          <label><span>Mapeo de campos: dato del sistema → atributo <code>name</code> del campo en el formulario</span>
            <textarea class="code" name="webform_mapping">${esc(JSON.stringify(d.webform.mapping, null, 2))}</textarea></label>
          <p class="muted"><b>No hace falta completar el mapeo a mano:</b> los campos que no figuran acá se reconocen solos por su nombre
          (nombre, email, teléfono, fecha y hora de retiro/devolución, lugar, vehículo, vuelo, comentarios…). El mapeo sólo sirve para forzar un campo puntual.
          Si la fecha y la hora están en campos separados, usá <code>pickup_at</code> + <code>pickup_time</code>. La categoría y el lugar se reconocen por código, nombre o los <b>alias</b> cargados en Tarifas y sucursales.</p>
          <div class="actions"><button class="btn primary">Guardar</button></div>
        </form>
      </div>
      <div class="card stack" style="margin-top:16px">
        <h2>Probar con datos del formulario</h2>
        <p class="muted">Pegá un ejemplo de lo que envía el formulario (JSON, o texto tipo <code>nombre=Ana&amp;email=…</code>) para ver cómo se interpreta.</p>
        <textarea class="code" id="wf-sample" style="min-height:140px">${esc(
          state.cotSample || JSON.stringify(
            {
              nombre: 'Ana López',
              email: 'ana@example.com',
              telefono: '+54 9 11 5555-0000',
              vehiculo: 'SUV',
              fecha_retiro: '15/01/2027',
              hora_retiro: '10:00',
              fecha_devolucion: '20/01/2027',
              hora_devolucion: '10:00',
              lugar_retiro: 'Aeropuerto',
              lugar_devolucion: 'Aeropuerto',
              comentarios: 'Llego en el vuelo AR1872',
            },
            null,
            2,
          ),
        )}</textarea>
        <div class="actions"><button class="btn" id="wf-preview">Ver interpretación</button><button class="btn primary" id="wf-import">Crear reserva con estos datos</button></div>
        <pre id="wf-out" class="hidden"></pre>
      </div>`;
    const sample = () => {
      const raw = $('#wf-sample').value.trim();
      if (raw.startsWith('{')) return JSON.parse(raw);
      return Object.fromEntries(new URLSearchParams(raw));
    };
    $('#site-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      await run(() => PUT('/integration', { webform_site: formData(e.target).webform_site }), 'Dirección guardada');
      route();
    });
    $('#wf-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      await run(() => PUT('/integration', { ...f, webform_enabled: !!f.webform_enabled, webform_mapping: JSON.parse(f.webform_mapping) }), 'Configuración guardada');
    });
    $('#wf-preview').addEventListener('click', async () => {
      const out = await run(() => POST('/integration/preview', { channel: 'web', payload: sample(), mapping: JSON.parse($('[name=webform_mapping]').value) }));
      $('#wf-out').classList.remove('hidden');
      $('#wf-out').textContent = JSON.stringify(out, null, 2);
    });
    $('#wf-import').addEventListener('click', async () => {
      const out = await run(() => POST('/integration/import', { channel: 'web', payload: sample() }));
      toast(`Reserva ${out.reservation.code} creada`);
      location.hash = `#/reservas/${out.reservation.id}`;
    });
  }

  if (tab === 'api') {
    body.innerHTML = `
      <div class="grid cols-2">
        <div class="card stack">
          <h2>Credenciales</h2>
          <label><span>API key (header <code>X-API-Key</code>)</span>${copy('api-key', d.api_key)}</label>
          <div class="actions"><button class="btn danger" id="regen">Regenerar API key</button></div>
          <h3>Direcciones</h3>
          <label>Catálogo (categorías, sucursales, adicionales)${copy('ep-cat', 'GET ' + d.endpoints.catalog)}</label>
          <label>Disponibilidad y precios${copy('ep-av', 'GET ' + d.endpoints.availability + '?pickup_at=2027-01-15T10:00&return_at=2027-01-20T10:00&pickup_branch=USH')}</label>
          <label>Cotizar una categoría${copy('ep-q', 'POST ' + d.endpoints.quote)}</label>
          <label>Crear reserva (formato estándar)${copy('ep-r', 'POST ' + d.endpoints.reservations)}</label>
          <label>Webhook con formato propio del cotizador (usa el mapeo)${copy('ep-in', 'POST ' + d.endpoints.inbound_webhook)}</label>
        </div>
        <form class="card stack" id="api-form">
          <h2>Reglas</h2>
          <label>Precio de las reservas del cotizador<select name="quote_price_source">
            <option value="cotizador" ${d.quote_price_source === 'cotizador' ? 'selected' : ''}>Respetar el total que envía el cotizador</option>
            <option value="sistema" ${d.quote_price_source === 'sistema' ? 'selected' : ''}>Recalcular con las tarifas del sistema</option></select></label>
          <label class="check"><input type="checkbox" name="quote_auto_confirm" ${d.quote_auto_confirm === '1' ? 'checked' : ''}/> Confirmar automáticamente (si no, entran como pendientes)</label>
          <label><span>Mapeo de campos del webhook: dato del sistema → ruta en el JSON del cotizador</span>
            <textarea class="code" name="mapping">${esc(JSON.stringify(d.mapping, null, 2))}</textarea></label>
          <div class="actions"><button class="btn primary">Guardar</button></div>
        </form>
      </div>
      <div class="card" style="margin-top:16px"><h2>Ejemplo</h2>
<pre>curl -X POST ${esc(d.endpoints.reservations)} \\
  -H "X-API-Key: ${esc(d.api_key)}" -H "Content-Type: application/json" \\
  -d '{"id":"COT-1001","customer":{"full_name":"Ana López","doc_number":"30111222","email":"ana@example.com","phone":"+54 9 2901 555555"},
       "category_code":"D","pickup_at":"2027-01-15T10:00","return_at":"2027-01-20T10:00",
       "pickup_branch":"USH","return_branch":"USH","extras":["GPS","CAD"],"total":420000}'</pre>
      <p class="muted">Si se envía dos veces el mismo <code>id</code> no se duplica la reserva.</p></div>`;
    $('#regen').addEventListener('click', async () => {
      if (!(await confirmModal({ title: 'Generar una clave nueva', text: 'La clave actual deja de andar enseguida: el cotizador de tu página no va a funcionar hasta que cargues la nueva.', ok: 'Generar clave nueva', danger: true }))) return;
      await run(() => POST('/integration/regenerate-key'), 'Nueva API key generada');
      route();
    });
    $('#api-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const f = formData(e.target);
      await run(() => PUT('/integration', { quote_price_source: f.quote_price_source, quote_auto_confirm: !!f.quote_auto_confirm, mapping: JSON.parse(f.mapping) }), 'Guardado');
    });
  }

  if (tab === 'inbox') {
    body.innerHTML = `
      <div class="card stack">
        <h2>Solicitudes recibidas</h2>
        ${
          d.inbox.length
            ? `<table><thead><tr><th>#</th><th>Recibida</th><th>Origen</th><th>Id externo</th><th>Estado</th><th>Detalle</th><th></th></tr></thead><tbody>${d.inbox
                .map(
                  (i) => `<tr><td>${i.id}</td><td class="nowrap">${esc(i.received_at)}</td><td>${esc(STATUS_LABEL[i.channel] || i.channel)}</td><td>${esc(i.external_id || '')}</td><td>${badge(i.status)}</td>
                  <td>${esc(i.message || '')}</td><td class="right nowrap"><button class="btn small" data-view="${i.id}">Ver datos</button>
                  ${i.reservation_id ? `<a class="btn small" href="#/reservas/${i.reservation_id}">Reserva</a>` : `<button class="btn small" data-retry="${i.id}">Reintentar</button>`}</td></tr>`,
                )
                .join('')}</tbody></table>`
            : '<p class="muted">Todavía no llegaron solicitudes.</p>'
        }
        <p class="muted">Si una solicitud falló (por ejemplo, categoría o lugar desconocido), corregí el alias o el mapeo y tocá "Reintentar".</p>
      </div>`;
    $$('[data-retry]', body).forEach((b) =>
      b.addEventListener('click', async () => {
        await run(() => POST(`/integration/inbox/${b.dataset.retry}/reprocess`), 'Reserva creada');
        route();
      }),
    );
    $$('[data-view]', body).forEach((b) =>
      b.addEventListener('click', async () => {
        const row = await GET(`/integration/inbox/${b.dataset.view}`);
        openModal(
          `Solicitud #${row.id}`,
          `<div class="grid cols-2"><div><h3>Lo que llegó</h3><pre>${esc(JSON.stringify(row.payload, null, 2))}</pre></div>
           <div><h3>Cómo se interpretó</h3><pre>${esc(JSON.stringify(row.interpreted, null, 2))}</pre></div></div>
           <p class="muted">${esc(row.message || '')}</p>
           <div class="actions"><button class="btn" id="use-sample">Usar como ejemplo en el probador</button></div>`,
          null,
          { wide: true },
        );
        $('#use-sample').addEventListener('click', () => {
          state.cotTab = row.channel === 'web' ? 'web' : 'api';
          state.cotSample = JSON.stringify(row.payload, null, 2);
          closeModal();
          route();
        });
      }),
    );
  }

  if (tab === 'out') {
    body.innerHTML = `
      <div class="grid cols-2">
        <form class="card stack" id="out-form">
          <h2>Avisar al cotizador los cambios</h2>
          <p class="muted">Cada vez que una reserva se crea, confirma, cancela, entrega o devuelve, se envía un POST JSON a esta URL (firmado con HMAC-SHA256 en el header <code>X-Signature</code>).</p>
          <label>URL del webhook<input name="webhook_url" value="${esc(d.webhook_url)}" placeholder="https://…"/></label>
          <label>Secreto de firma${copy('wh-secret', d.webhook_secret)}</label>
          <div class="actions"><button class="btn primary">Guardar</button><button class="btn" type="button" id="wh-test">Enviar prueba</button><button class="btn danger" type="button" id="wh-regen">Regenerar secreto</button></div>
        </form>
        <form class="card stack" id="wa-form">
          <h2>WhatsApp automático</h2>
          <p class="muted">Con el WhatsApp Business de la agencia conectado (Cloud API de Meta), los links de firma, fotos, devolución y tarjeta salen solos, sin abrir WhatsApp. Va con una plantilla aprobada por Meta, con una sola variable <code>{{1}}</code> para el mensaje. Por ejemplo: <i>Mensaje de tu alquiler: {{1}} Cualquier duda, respondé este mensaje.</i></p>
          <label>Identificador del número (Phone number ID)<input name="wa_phone_id" inputmode="numeric" value="${esc(d.whatsapp.phone_id)}"/></label>
          <label>Token de acceso<input name="wa_token" type="password" autocomplete="off" placeholder="${d.whatsapp.has_token ? 'Cargado. Dejalo vacío para no cambiarlo' : 'EAAG…'}"/></label>
          <label>Nombre de la plantilla<input name="wa_template" value="${esc(d.whatsapp.template)}" placeholder="floty_aviso"/></label>
          <label>Plantilla de cobro (opcional: nombre y estado de cuenta)<input name="wa_template_cobro" value="${esc(d.whatsapp.template_cobro || '')}" placeholder="estado_cuenta"/></label>
          <label>Idioma de la plantilla<input name="wa_template_lang" value="${esc(d.whatsapp.lang || 'es')}"/></label>
          <label class="check"><input type="checkbox" name="reminder_auto" ${d.whatsapp.reminder_auto ? 'checked' : ''}/> Mandarle solo al cliente un recordatorio 12 horas antes de la entrega</label>
          <small class="muted">Sin WhatsApp conectado, los recordatorios aparecen en Hoy para mandarlos con un toque.</small>
          ${
            choferesMode()
              ? `<label class="check"><input type="checkbox" name="paylink_auto" ${d.whatsapp.paylink_auto ? 'checked' : ''}/> Mandarle solo a cada chofer el link de pagos con lo que debe, todos los días, y su saldo cada vez que paga</label>
          <div class="form-grid"><label>Hora del link, turno mañana (y sin turno)<input name="paylink_time_manana" type="time" value="${esc(d.whatsapp.paylink_time_manana || '19:30')}"/></label>
          <label>Hora del link, turno noche<input name="paylink_time_noche" type="time" value="${esc(d.whatsapp.paylink_time_noche || '10:00')}"/></label></div>
          <small class="muted">Sale solo si debe algo hasta ese día.${d.whatsapp.connected ? '' : ' Necesita el WhatsApp de la agencia conectado.'}</small>`
              : ''
          }
          <p>${d.whatsapp.phone_id && d.whatsapp.has_token && d.whatsapp.template ? badge('confirmada') + ' Conectado' : '<span class="muted">Sin conectar: los mensajes salen con tu WhatsApp, como siempre.</span>'}</p>
          ${
            d.whatsapp.phone_id && d.whatsapp.has_token
              ? `<label>Dirección para los avisos de entrega (webhook de Meta)${copy('wa-hook', d.whatsapp.hook_url)}</label>
          <label>Token de verificación${copy('wa-hook-key', d.whatsapp.hook_key)}</label>
          <small class="muted">Con esto cargado en Meta, si un mensaje no se entrega queda el motivo en el historial de la reserva.</small>
          <div id="wa-check-out" role="status"></div>`
              : ''
          }
          <div class="actions"><button class="btn primary">Guardar</button>${d.whatsapp.phone_id && d.whatsapp.has_token ? '<button class="btn" type="button" id="wa-check">Revisar conexión</button>' : ''}</div>
        </form>
        <div class="card"><h2>Últimos envíos</h2>${
          d.webhook_log.length
            ? `<table><tbody>${d.webhook_log
                .map((w) => `<tr><td class="nowrap"><small>${esc(w.created_at)}</small></td><td>${esc(w.event)}</td><td>${w.status >= 200 && w.status < 300 ? badge('procesada') : `<span class="badge b-error">${w.status || 'sin respuesta'}</span>`}</td></tr>`)
                .join('')}</tbody></table>`
            : '<p class="muted">Sin envíos.</p>'
        }</div>
      </div>`;
    $('#wa-check')?.addEventListener('click', () =>
      run(async () => {
        const r = await POST('/integration/whatsapp-check', {});
        $('#wa-check-out').innerHTML = `<p><b>${r.ok ? 'Meta dice que el número puede mandar mensajes.' : 'Meta dice que el número no puede mandar todos los mensajes.'}</b></p>${r.problems.length ? `<ul>${r.problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>` : ''}`;
      }),
    );
    $('#out-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await run(() => PUT('/integration', { webhook_url: formData(e.target).webhook_url || '' }), 'Guardado');
    });
    $('#wa-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      await run(() => PUT('/integration', formData(e.target)), 'Guardado');
      state.settings = await GET('/settings');
      route();
    });
    $('#wh-test').addEventListener('click', async () => {
      const r = await run(() => POST('/integration/test-webhook'));
      toast(`Respuesta del servidor: ${r.status || 'sin respuesta'}`, !(r.status >= 200 && r.status < 300));
      route();
    });
    $('#wh-regen').addEventListener('click', async () => {
      await run(() => POST('/integration/regenerate-secret'), 'Secreto regenerado');
      route();
    });
  }

  $$('[data-copy]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const input = $(`#${b.dataset.copy}`);
      input.select();
      (navigator.clipboard ? navigator.clipboard.writeText(input.value) : Promise.resolve(document.execCommand('copy'))).then(() => toast('Copiado'));
    }),
  );
}, 'cotizador');

/* ============================================================
   Configuración y usuarios
   ============================================================ */
const CURRENCIES = [
  ['ARS', 'Peso argentino (ARS)'], ['CLP', 'Peso chileno (CLP)'], ['UYU', 'Peso uruguayo (UYU)'], ['PYG', 'Guaraní (PYG)'],
  ['BOB', 'Boliviano (BOB)'], ['PEN', 'Sol (PEN)'], ['COP', 'Peso colombiano (COP)'], ['MXN', 'Peso mexicano (MXN)'],
  ['CRC', 'Colón (CRC)'], ['DOP', 'Peso dominicano (DOP)'], ['GTQ', 'Quetzal (GTQ)'], ['BRL', 'Real (BRL)'],
  ['USD', 'Dólar (USD)'], ['EUR', 'Euro (EUR)'],
];
const LOCALES = [
  ['es-AR', 'Argentina'], ['es-CL', 'Chile'], ['es-UY', 'Uruguay'], ['es-PY', 'Paraguay'], ['es-BO', 'Bolivia'], ['es-PE', 'Perú'],
  ['es-CO', 'Colombia'], ['es-EC', 'Ecuador'], ['es-MX', 'México'], ['es-CR', 'Costa Rica'], ['es-PA', 'Panamá'],
  ['es-DO', 'República Dominicana'], ['es-GT', 'Guatemala'], ['es-ES', 'España'], ['es-US', 'Estados Unidos'], ['es-419', 'Latinoamérica (general)'],
];

on(/^\/config$/, async (view) => {
  const s = await GET('/settings');
  const presets = s.country_presets || {};
  view.innerHTML = `<div class="page-head"><h1>Configuración</h1></div><div class="card">${formHtml(
    [
      { name: 'company_name', label: 'Nombre de la empresa', required: true },
      { name: 'country', label: 'País (completa moneda, impuesto y formato)', type: 'select', options: Object.entries(presets).map(([k, p]) => [k, p.name]), required: true },
      { name: 'business_mode', label: 'Tipo de negocio', type: 'select', required: true, options: [['turismo', 'Alquiler turístico (por días)'], ['choferes', 'Autos para choferes de apps (se renueva solo)']] },
      { name: 'rent_period', label: 'Se cobra por adelantado y se renueva cada', type: 'select', required: true, options: [['dia', 'Día'], ['semana', 'Semana'], ['mes', 'Mes']], when: () => choferesMode() },
      { name: 'late_fee_per_day', label: 'Recargo por cada día de atraso en el pago', type: 'number', attrs: 'min="0"', when: () => choferesMode() },
      { name: 'late_grace_days', label: 'Días de tolerancia antes del recargo', type: 'number', attrs: 'min="0"', when: () => choferesMode() },
      { name: 'void_any_day', label: 'Anular pagos de cualquier día (sólo el administrador; se pide el motivo y queda quién lo anuló)', type: 'checkbox', full: true, when: () => choferesMode() },
      { name: 'admin_deletes', label: 'Sólo el administrador borra fotos y documentos y cancela reservas', type: 'checkbox', full: true, when: () => choferesMode() },
      { name: 'quick_delivery', label: 'Entregar sin pedir datos del cliente ni licencia, y entregar y recibir el auto sin fotos obligatorias', type: 'checkbox', full: true, when: () => choferesMode() },
      { name: 'shift_board', label: 'Calendario de asignaciones: quién tiene cada auto de día y de noche, con cambio de horario, cubres y bajas', type: 'checkbox', full: true, when: payModes },
      { name: 'cover_rate', label: 'Lo que paga por día un cubre (0 = sin cubres)', type: 'number', attrs: 'min="0"', when: payModes },
      { name: 'cover_weekend_rate', label: 'Lo que paga un cubre de viernes a domingo (0 = lo mismo)', type: 'number', attrs: 'min="0"', when: payModes },
      { name: 'charge_delay_hours', label: 'Horas después de empezar el turno para sumar la jornada (3 = 10:00 y 22:00)', type: 'number', attrs: 'min="0" max="11" step="1"', when: () => choferesMode() && state.settings.rent_period === 'dia' },
      { name: 'cash_day_discount_pct', label: 'Descuento por pagar el día en efectivo (%)', type: 'number', attrs: 'min="0" max="100"', when: () => choferesMode() && state.settings.rent_period === 'dia' },
      { name: 'week_ahead_discount_pct', label: 'Descuento por pagar la semana por adelantado (%)', type: 'number', attrs: 'min="0" max="100"', when: () => choferesMode() && state.settings.rent_period === 'dia' },
      { name: 'holidays', label: 'Feriados con tarifa de domingo (DD/MM/AAAA, separados por coma)', full: true, when: () => choferesMode() },
      { name: 'company_tax_id', label: `${s.tax_id_label || 'CUIT'} de la empresa` },
      { name: 'company_phone', label: 'Teléfono' },
      { name: 'company_address', label: 'Dirección', full: true },
      { name: 'contract_front_notes', label: 'Avisos de la primera hoja del contrato (salen recuadrados arriba, debajo de los datos de la empresa: multas, kilometraje, devolución del depósito, teléfonos de asistencia…)', type: 'textarea', full: true, rows: 4, when: () => !choferesMode() },
      { name: 'extra_pay_methods', label: 'Otros medios de pago (uno por renglón; aparecen al registrar un cobro)', type: 'textarea', full: true, rows: 3 },
      { name: 'extra_expense_kinds', label: 'Otros rubros de gastos (uno por renglón; aparecen al cargar un gasto)', type: 'textarea', full: true, rows: 3 },
      { name: 'currency', label: 'Moneda', type: 'select', options: CURRENCIES, required: true },
      { name: 'tax_name', label: 'Nombre del impuesto (IVA, IGV, ITBIS, IGIC…)' },
      { name: 'tax_rate', label: 'Impuesto %', type: 'number' },
      { name: 'prices_include_tax', label: 'Las tarifas incluyen el impuesto', type: 'checkbox' },
      { name: 'tax_id_label', label: 'Nombre de la identificación fiscal (CUIT, RUT, RFC, NIF…)' },
      { name: 'locale', label: 'Formato de números y fechas', type: 'select', options: LOCALES },
      { name: 'neutral_spanish', label: 'Español de Panamá: las pantallas y los mensajes al cliente tratan de "tú", y la licencia se pide como "Licencia de conducir / cédula"', type: 'checkbox', full: true, when: () => proOn() },
      { name: 'timezone', label: 'Zona horaria de la agencia (para el día de la caja y los horarios que anota el sistema)', type: 'select', options: [['', 'La del servidor (como siempre)'], ['America/Panama', 'Panamá'], ['America/Argentina/Buenos_Aires', 'Argentina'], ['America/Santiago', 'Chile'], ['America/Montevideo', 'Uruguay'], ['America/Bogota', 'Colombia'], ['America/Lima', 'Perú'], ['America/Mexico_City', 'México (centro)'], ['America/Costa_Rica', 'Costa Rica'], ['America/Santo_Domingo', 'República Dominicana']] },
      { name: 'turnaround_minutes', label: 'Minutos libres entre la devolución de un auto y su próximo alquiler', type: 'number', attrs: 'min="0"' },
      { name: 'dynamic_pricing_rules', label: 'Subir precios según ocupación (ocupación:recargo, por ejemplo 70:10, 90:20)', when: () => !choferesMode() },
      { name: 'min_driver_age', label: 'Edad mínima del conductor', type: 'number' },
      { name: 'deductible_amount', label: 'Franquicia del seguro (vacío = la de la póliza)', type: 'number' },
      { name: 'pending_free', label: 'Las reservas sin confirmar no bloquean el auto (varias cotizaciones pueden pedir el mismo auto y fechas; al confirmarse una, las que ya no tienen auto se cancelan solas)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'title_by_stage', label: 'Título según la etapa: la pantalla de la reserva dice "Reserva", "Contrato" (con el auto entregado) o "Factura" (con el auto devuelto, si usás ese nombre), con su número', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'driver_birth_date', label: 'Fecha de nacimiento de los conductores adicionales: se carga con cada conductor y sale en la reserva y el contrato', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'plate_search', label: 'Buscar por placa: en la entrega y la pre-entrega hay un campo para escribir la placa del auto', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'aux_assign', label: 'El auxiliar asigna la placa: en "Fotos y km" elige un auto libre de la categoría reservada, y así puede cargar km y combustible antes de la entrega', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'aux_send_photos', label: 'El auxiliar manda las fotos: en "Fotos y km" tiene un botón que abre WhatsApp con el link de las fotos del auto para el cliente', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'receivables', label: 'Cuentas por cobrar: el administrador puede cerrar un contrato con saldo sin cobrar, y se suma la pantalla "Cuentas por cobrar" en Más (administrador y contable)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'invoice_naming', label: 'Con el auto devuelto, el documento del contrato se llama "Factura", y se suma la pantalla "Facturas del mes" en Más', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'voucher_text', label: 'Texto propio del mensaje de confirmación por WhatsApp (vacío = el de Floty). Se completan solos: {nombre} {reserva} {estado} {retiro} {devolucion} {auto} {seguro} {total} {pagado} {saldo} {garantia} {empresa} {telefono} {cancelacion}', type: 'textarea', full: true, rows: 8, when: () => !choferesMode() },
      { name: 'precontract_short', label: 'Precontrato sin los bloques de entrega, devolución y estado del vehículo (salen recién en el contrato), con botón para descargarlo firmado al mandar el contrato', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'fleet_grouped', label: 'Pantalla de Autos agrupada por categoría (un título por categoría y debajo sus autos)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'reserve_now', label: '"Nueva reserva" arranca con la fecha y la hora actuales en el retiro (si no, mañana a las 10)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'hide_customer_email', label: 'No pedir el email del cliente (ni en las pantallas de la agencia ni en el link de reservas)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'fleet_search', label: 'Buscador por placa y modelo en el calendario y en Autos del auxiliar, rango de fechas en el calendario y elegir el día en Hoy del auxiliar', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'tax_breakdown', label: 'Reserva, contrato y factura muestran el importe gravable y el impuesto por separado, antes del total', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'agreed_price', label: 'Precio final acordado también al crear la reserva; con precio acordado, el voucher y el contrato muestran un solo renglón con ese precio (sin la tarifa)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'payment_tools', label: 'Pagos: repartir un cobro entre alquiler y garantía, descontar cargos de la garantía retenida y anular movimientos del día (anular, sólo administradores)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'staff_void', label: 'Anular movimientos del día: también los operadores, no sólo el administrador (se pide el motivo y queda quién lo anuló)', type: 'checkbox', full: true, when: () => proOn() && payToolsOn() && !choferesMode() },
      { name: 'billing_admin', label: 'Facturas del mes: la ve sólo el administrador', type: 'checkbox', full: true, when: () => proOn() && invoiceNaming() && !choferesMode() },
      { name: 'return_now', label: 'Devolución con la fecha del momento: al recibir el auto la fecha y la hora no se pueden cambiar', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
{ name: 'split_payments', label: 'Un cobro cubre primero el alquiler y lo que sobra queda de garantía. El check-in con tarjeta de crédito se marca aparte y no entra en la caja; las demás garantías sí', type: 'checkbox', full: true, when: () => proOn() && payToolsOn() && !choferesMode() },
      { name: 'contract_fixes', label: 'Contrato abierto: botón para corregir la tarifa, y el administrador corrige o quita los cargos hasta el cierre', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'overdue_column', label: 'Hoy: columna "Morosos" con los que no devolvieron el auto a tiempo', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'customer_total', label: 'Historial del cliente: total de todo lo que generó', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'quote_pdf', label: '"Nueva reserva": botón para mandar una cotización en PDF sin guardar la reserva', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'excel_lists', label: 'Botón "Descargar Excel" en Clientes, Autos, Reservas y Facturas del mes', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'reserve_by_category', label: 'En "Nueva reserva" se elige la categoría y no la patente (el auto se asigna después, al entregar)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'public_branding', label: 'Logo de la agencia y "N.º de reserva" en las páginas que ve el cliente (contrato para firmar y tarjeta) y en la pantalla de la reserva, y logo en el cierre de caja', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'insurance_agent', label: 'Agente que vendió la cobertura: en la reserva se elige quién vendió el seguro que se cobra aparte, y en Usuarios se ve cuántos vendió cada uno por mes (para la comisión)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'hide_deductible', label: 'No mostrar la franquicia del seguro: la cobertura figura sólo con su nombre en la reserva, los mensajes al cliente y el contrato', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'hide_company_signature', label: 'Contrato sin el lugar para la firma de la empresa (firma sólo el cliente)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'customer_notes_docs', label: 'Notas del cliente: las notas de la ficha salen en la reserva, el contrato y la factura, y la ficha suma notas internas que sólo ven administrador y operador (no salen en ningún documento)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'strict_contract', label: 'Controles estrictos del contrato: no se entrega el auto sin las fotos de la licencia y del documento, km, combustible, garantía y alquiler cobrados y la firma del cliente; y el contrato no se cierra mientras quede saldo sin cobrar', type: 'checkbox', full: true, when: () => !choferesMode() },
      // Cambios nuevos que la agencia prende el día que quiere (por ahora, sólo agencias con funciones en prueba).
      { name: 'move_confirm', label: 'Confirmar antes de cambiar un auto de sucursal, mostrando la placa, de dónde sale y a dónde va', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'driver_charges', label: 'Conductores adicionales: al quitar uno se quita también su cargo, y un administrador puede corregir los cargos de la reserva hasta el cierre del contrato', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'invoice_filters', label: 'Facturas del mes: filtro por estado (cerradas o pendientes de cierre) y orden por fecha o por número', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'sign_here', label: 'Botón "Firmar en esta pantalla" en la reserva: abre el contrato para que el cliente firme en la tablet o la computadora de la agencia, sin mandarle el link', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'quick_return', label: 'Botón "Recibir sin inspección": el auto se recibe sin km, combustible ni fotos, y la inspección se completa después; el auto queda libre para otro contrato y el anterior sigue abierto', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'fleet_by_branch', label: 'Autos por sucursal: cada usuario sólo ve, asigna y entrega los autos de su propia sucursal (los usuarios sin sucursal ven todos)', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'customer_search', label: 'Buscador de clientes en la reserva nueva: se busca al cliente ya cargado por nombre o documento y se completan sus datos', type: 'checkbox', full: true, when: () => !choferesMode() },
      { name: 'inspection_videos', label: 'Videos en la inspección: junto con las fotos de la entrega y la devolución se pueden subir videos cortos (hasta 40 MB cada uno y 4 por reserva)', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'date_typing', label: 'Fechas escritas a mano: en los formularios la fecha se puede tipear como DD/MM/AAAA, además de elegirla en el calendario', type: 'checkbox', full: true, when: () => proOn() && !choferesMode() },
      { name: 'jurisdiction', label: 'Jurisdicción del contrato (tribunales de...)', full: true },
      { name: 'contract_terms_choferes', label: 'Contrato para choferes (un párrafo por cláusula; {periodo}, {precio_periodo}, {recargo_atraso}, {garante} y las demás se completan solas)', type: 'textarea', full: true, rows: 16, when: () => choferesMode() },
      { name: 'contract_terms', label: 'Condiciones generales del contrato (un párrafo por cláusula, separadas por una línea en blanco)', type: 'textarea', full: true, rows: 16, when: () => !choferesMode() },
      // Factura electrónica: por ahora sólo de prueba (ver src/invoicing).
      { name: 'invoice_provider', label: 'Factura electrónica (sólo prueba)', type: 'select', options: [['arca', 'ARCA · Argentina'], ['sii', 'SII · Chile']] },
      { name: 'invoice_mode', label: 'Modo', type: 'select', required: true, options: [['simulado', 'Simulado (no se envía a ningún lado)'], ['homologacion', 'Homologación (servidor de prueba, necesita certificado)']] },
      { name: 'invoice_tax_id', label: 'CUIT o RUT de prueba' },
      { name: 'invoice_point_of_sale', label: 'Punto de venta (Argentina)', type: 'number' },
      { name: 'invoice_tax_condition', label: 'Condición frente al IVA (Argentina)', type: 'select', required: true, options: [['RI', 'Responsable Inscripto (Factura A o B)'], ['MONO', 'Monotributo (Factura C)']] },
      // Política de devolución de dinero al cancelar (src/refunds.js).
      { name: 'refund_full_hours', label: 'Devolución del 100 % si cancela con esta anticipación o más (horas)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'refund_partial_hours', label: 'Devolución parcial si cancela con esta anticipación o más (horas)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'refund_partial_pct', label: 'Porcentaje de la devolución parcial (%)', type: 'number', attrs: 'min="0" max="100"', when: () => !choferesMode() },
      { name: 'cancel_day_fee_hours', label: 'O cobrar 1 día de alquiler a quien cancela con menos de (horas, 0 = usar los porcentajes de arriba)', type: 'number', attrs: 'min="0"', when: () => !choferesMode() },
      { name: 'refund_terms', label: 'Condiciones extra de cancelación y devoluciones', type: 'textarea', full: true, rows: 3, when: () => !choferesMode() },
      { name: 'deposit_terms', label: 'Texto de la garantía en el voucher (vacío = el de Floty; con texto propio el voucher deja de pedir tarjeta de crédito)', type: 'textarea', full: true, rows: 2, when: () => !choferesMode() },
      // Versión en inglés: contrato, voucher y política cuando la app está en inglés (i18n.js).
      { name: 'jurisdiction_en', label: 'Jurisdicción del contrato en inglés (courts of...)', full: true, when: () => !choferesMode() },
      { name: 'contract_terms_en', label: 'Condiciones generales del contrato en inglés (se usan cuando la app está en inglés)', type: 'textarea', full: true, rows: 12, when: () => !choferesMode() },
      { name: 'refund_terms_en', label: 'Condiciones extra de cancelación y devoluciones en inglés', type: 'textarea', full: true, rows: 3, when: () => !choferesMode() },
    ],
    s,
  )}</div>`;
  $('form', view).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    f.prices_include_tax = f.prices_include_tax ? '1' : '0';
    await run(() => PUT('/settings', f), 'Configuración guardada');
    const modeChanged = f.business_mode !== state.settings.business_mode;
    if ('neutral_spanish' in f && String(f.neutral_spanish) !== state.settings.neutral_spanish) return location.reload(); // la página sale del servidor con el español elegido
    await loadCatalogs();
    if (modeChanged) route(); // aparecen o se van los campos del modo choferes
  });
  $('[data-close]', view).remove();
  // Al elegir el país se completan moneda, impuesto y formato (se pueden ajustar a mano después).
  const form = $('form', view);
  form.country.addEventListener('change', () => {
    const p = presets[form.country.value];
    if (!p) return;
    for (const k of ['currency', 'tax_name', 'tax_rate', 'tax_id_label', 'locale']) if (form[k]) form[k].value = p[k];
    toast(`Datos de ${p.name} cargados: revisalos y tocá Guardar`);
  });
  // Logo de la agencia (el mismo de la barra de arriba; sale también en el contrato): viaja con el resto al tocar Guardar.
  const logo = document.createElement('div');
  logo.className = 'full';
  logo.innerHTML = `<input type="hidden" name="company_logo" value="${esc(s.company_logo || '')}">
    <span class="muted">Logo (sale arriba en el sistema y en el contrato)</span>
    <div style="display:flex;gap:8px;align-items:center;margin-top:4px"><img alt="Logo" style="max-height:48px;max-width:140px;${s.company_logo ? '' : 'display:none'}" src="${esc(s.company_logo || '')}">
    <label class="btn small">Subir imagen<input type="file" accept="image/png,image/jpeg" hidden></label>
    <button type="button" class="btn small" data-logo-off ${s.company_logo ? '' : 'hidden'}>Quitar</button></div>`;
  $('[name=company_address]', view).closest('label').after(logo);
  const logoInput = $('[name=company_logo]', logo);
  const logoImg = $('img', logo);
  const showLogo = (src) => {
    logoInput.value = src;
    logoImg.src = src;
    logoImg.style.display = src ? '' : 'none';
    $('[data-logo-off]', logo).hidden = !src;
  };
  $('input[type=file]', logo).addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const src = await logoDataUrl(file).catch(() => null);
    if (!src) return toast('No se pudo leer la imagen', true);
    showLogo(src);
    toast('Logo listo: tocá Guardar');
  });
  $('[data-logo-off]', logo).addEventListener('click', () => showLogo(''));
  // En el modo autos para trabajo, la ayuda y "Restaurar" son del contrato para choferes.
  const work = choferesMode();
  const terms = $(work ? '[name=contract_terms_choferes]' : '[name=contract_terms]', view);
  const help = document.createElement('div');
  help.className = 'full';
  help.innerHTML = `<p class="muted" style="margin:0 0 8px">Estas palabras se completan solas en cada contrato: <code>{empresa}</code> ${
    work
      ? '<code>{periodo}</code> <code>{precio_periodo}</code> <code>{recargo_atraso}</code> <code>{dias_gracia}</code> <code>{garante}</code> <code>{uso}</code>'
      : '<code>{tolerancia}</code> <code>{edad_minima}</code> <code>{cargo_combustible}</code>'
  }
    <code>{kilometraje}</code> <code>{franquicia}</code> <code>{garantia}</code> <code>{jurisdiccion}</code>.
    Son condiciones de uso habitual: conviene que las revise un abogado antes de usarlas.</p>
    <button type="button" class="btn small" id="terms-reset">Restaurar condiciones sugeridas</button>`;
  terms.closest('label').after(help);
  const invNote = document.createElement('div');
  invNote.className = 'full';
  invNote.innerHTML = `<h2 style="margin:12px 0 4px">Factura electrónica</h2><p class="muted" style="margin:0">Por ahora funciona <b>sólo en modo de prueba</b>: las facturas no tienen validez fiscal. Para facturar de verdad faltan el certificado digital de la empresa y su ${esc(s.tax_id_label || 'CUIT')} habilitado para factura electrónica (lo gestiona el contador).</p>`;
  $('[name=invoice_provider]', view).closest('label').before(invNote);
  const refNote = document.createElement('div');
  refNote.className = 'full';
  refNote.innerHTML = `<h2 style="margin:12px 0 4px">Cancelaciones y devolución de dinero</h2><p class="muted" style="margin:0">Con menos horas que la devolución parcial, o si el cliente no se presenta, no hay devolución. Al cancelar una reserva, el sistema calcula cuánto corresponde devolver y lo deja registrado (no mueve dinero). Esta política sale en el voucher y en el contrato. <b>Los valores y el texto son un ejemplo: cada agencia los tiene que revisar según las leyes de su país</b> (por ejemplo, las de defensa del consumidor).</p>`;
  $('#terms-reset', view).addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Usar las condiciones sugeridas', text: 'Se reemplaza el texto actual. El cambio queda recién cuando tocás Guardar.', ok: 'Reemplazar' }))) return;
    terms.value = (work ? s.contract_terms_choferes_default : s.contract_terms_default) || '';
  });
  if (work) return; // lo que sigue (cancelaciones y textos en inglés) es del alquiler turístico
  $('[name=refund_full_hours]', view).closest('label').before(refNote);
  const enNote = document.createElement('div');
  enNote.className = 'full';
  enNote.innerHTML = `<h2 style="margin:12px 0 4px">Textos en inglés</h2><p class="muted" style="margin:0">Cuando la app está en inglés, el contrato, el voucher y la política de devolución usan estos textos. Si quedan vacíos se usan los de arriba.</p>`;
  $('[name=jurisdiction_en]', view).closest('label').before(enNote);
  const termsEn = $('[name=contract_terms_en]', view);
  const resetEn = document.createElement('div');
  resetEn.className = 'full';
  resetEn.innerHTML = '<button type="button" class="btn small">Restaurar condiciones sugeridas en inglés</button>';
  termsEn.closest('label').after(resetEn);
  $('button', resetEn).addEventListener('click', async () => {
    if (!(await confirmModal({ title: 'Usar las condiciones sugeridas', text: 'Se reemplaza el texto actual. El cambio queda recién cuando tocás Guardar.', ok: 'Reemplazar' }))) return;
    termsEn.value = s.contract_terms_en_default || '';
  });
}, 'config');

const AUDIT_LABEL = {
  login: 'Ingreso',
  login_fallido: 'Login fallido',
  login_bloqueado: 'Login bloqueado por intentos',
  logout: 'Salida',
  cambio_clave: 'Cambio de contraseña',
  cambio_clave_fallido: 'Cambio de contraseña fallido',
  usuario_creado: 'Usuario creado',
  usuario_modificado: 'Usuario modificado',
  cliente_anonimizado: 'Cliente anonimizado',
  registro_borrado: 'Registro borrado',
  archivo_borrado: 'Foto o documento borrado',
  configuracion_modificada: 'Configuración modificada',
  integracion_modificada: 'Integración modificada',
  api_key_regenerada: 'API key regenerada',
  secreto_webhook_regenerado: 'Secreto de webhook regenerado',
  importacion: 'Importación de datos',
};

on(/^\/usuarios$/, async (view) => {
  const [users, log] = await Promise.all([GET('/users'), GET('/audit')]);
  view.innerHTML = `<div class="page-head"><h1>Usuarios</h1><button class="btn primary" data-new>+ Agregar</button></div>
    <div class="table-wrap"><table><thead><tr><th>Nombre</th><th>Email</th><th>Rol</th><th>Activo</th><th></th></tr></thead><tbody>${users
      .map(
        (u) =>
          `<tr data-id="${u.id}"><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${esc(ROLE_LABEL[u.role] || u.role)}</td><td>${u.active ? '✔' : '—'}${u.must_change_password ? ' <span class="badge b-pendiente">cambia la clave al entrar</span>' : ''}</td><td class="right"><button class="btn small" data-edit>Editar</button></td></tr>`,
      )
      .join('')}</tbody></table></div>
    <p class="muted">El auxiliar de flota saca las fotos de entrega y devolución, carga km y combustible y mueve autos de sucursal: no entra a las reservas ni ve precios. Los operadores manejan reservas, flota y clientes. Los administradores además configuran tarifas, el cotizador y los usuarios, y son los únicos que pueden borrar o anonimizar clientes. Cada persona debería tener su propio usuario.</p>
    <div class="card" style="margin-top:16px"><h2>Actividad reciente</h2>
      <p class="muted">Ingresos, intentos fallidos y cambios importantes. Muchos "login fallido" seguidos pueden ser alguien probando contraseñas.</p>
      <div class="table-wrap"><table><thead><tr><th>Fecha</th><th>Qué pasó</th><th>Usuario</th><th>Detalle</th><th>IP</th></tr></thead><tbody>${
        log
          .map(
            (a) =>
              `<tr><td class="nowrap">${esc(new Date(a.at).toLocaleString(locale(), { hour12: false }))}</td><td>${esc(AUDIT_LABEL[a.action] || a.action)}</td><td>${esc(a.email || '')}</td><td><small>${esc(a.detail || '')}</small></td><td><small class="muted">${esc(a.ip || '')}</small></td></tr>`,
          )
          .join('') || '<tr><td colspan="5" class="muted">Sin actividad registrada.</td></tr>'
      }</tbody></table></div></div>`;
  if (settingOn('insurance_agent')) {
    view.querySelector('.table-wrap').insertAdjacentHTML('afterend', `<div class="card" style="margin-top:16px"><h2>Coberturas vendidas por agente</h2>
      <label>Mes <input type="month" data-cov-month value="${localISO(new Date()).slice(0, 7)}"/></label><div data-cov-list></div></div>`);
    const showCov = async () => {
      const d = await GET(`/users/coverage-sales?month=${$('[data-cov-month]', view).value}`);
      $('[data-cov-list]', view).innerHTML = `<div class="table-wrap"><table><thead><tr><th>Agente</th><th>Coberturas</th><th>Importe</th></tr></thead><tbody>${
        d.agents.map((a) => `<tr><td>${esc(a.name)}</td><td>${a.count}</td><td>${money(a.amount)}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Ninguna en este mes.</td></tr>'
      }</tbody></table></div><p class="muted">Por fecha de retiro; no cuenta las canceladas ni los no show.</p>`;
    };
    $('[data-cov-month]', view).addEventListener('change', showCov);
    showCov();
  }
  const roleField = { name: 'role', label: 'Rol', type: 'select', options: Object.entries(ROLE_LABEL).filter(([k]) => k !== 'contable' || proOn()).reverse(), required: true }; // Contabilidad: sólo en agencias con funciones en prueba
  // Funciones en prueba: la sucursal del usuario. Lo que cobra entra en la caja de esa sucursal.
  const branchField = proOn() ? [{ name: 'branch_id', label: 'Sucursal (lo que cobra entra en esa caja)', type: 'select', options: state.branches.filter((b) => b.active && !b.pickup_only).map((b) => [b.id, b.name]) }] : [];
  $('[data-new]', view).addEventListener('click', () =>
    openModal(
      'Nuevo usuario',
      formHtml(
        [
          { name: 'name', label: 'Nombre', required: true },
          { name: 'email', label: 'Email', type: 'email', required: true },
          { name: 'password', label: 'Contraseña inicial (la persona la cambia al entrar)', type: 'password', required: true, attrs: 'minlength="8" autocomplete="new-password"' },
          roleField,
          ...branchField,
        ],
        { role: 'operador' },
      ) + `<p class="muted">${PASSWORD_HINT}</p>`,
      async (d) => {
        await POST('/users', d);
        toast('Usuario creado');
        route();
      },
    ),
  );
  $$('[data-edit]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const u = users.find((x) => x.id === Number(b.closest('tr').dataset.id));
      openModal(
        `Editar ${u.name}`,
        formHtml([{ name: 'name', label: 'Nombre', required: true }, roleField, ...branchField, { name: 'active', label: 'Activo', type: 'checkbox' }, { name: 'password', label: 'Nueva contraseña (dejar vacío para no cambiar)', type: 'password', attrs: 'minlength="8" autocomplete="new-password"' }], u) +
          `<p class="muted">${PASSWORD_HINT} Si le ponés una contraseña nueva, la persona la tiene que cambiar en su próximo ingreso y se cierran sus sesiones abiertas.</p>`,
        async (d) => {
          await PUT(`/users/${u.id}`, d);
          toast('Usuario actualizado');
          route();
        },
      );
    }),
  );
}, 'usuarios');

/* ---------- Estadísticas: qué autos se piden, por categoría, seguros, rendimiento, daños y taller (administradores) ---------- */
// Períodos cerrados (desde, hasta): por defecto el mes en curso, sin mezclar lo pasado con lo que viene.
const ymd = (d) => localISO(d).slice(0, 10);
const STATS_PERIODS = [
  ['month', 'Este mes', (t) => [ymd(new Date(t.getFullYear(), t.getMonth(), 1)), ymd(new Date(t.getFullYear(), t.getMonth() + 1, 0))]],
  ['prev', 'Mes pasado', (t) => [ymd(new Date(t.getFullYear(), t.getMonth() - 1, 1)), ymd(new Date(t.getFullYear(), t.getMonth(), 0))]],
  ['next', 'Próximos 30 días', (t) => [ymd(t), ymd(addDays(t, 30))]],
  ['year', 'Este año', (t) => [ymd(new Date(t.getFullYear(), 0, 1)), ymd(new Date(t.getFullYear(), 11, 31))]],
];
// Importes grandes sin centavos: en las tarjetas se leen completos.
const moneyRound = (n) => money(Math.round(n || 0)).replace(/[.,]00(?=\D*$)/, '');
const SOURCE_TEXT = { manual: 'Mostrador', web: 'Por internet', cotizador: 'Cotizador', importado: 'Importadas' };

on(
  /^\/estadisticas$/,
  async (view) => {
    if (!isAdmin()) {
      view.innerHTML = '<div class="card"><p class="muted">Sólo los administradores ven las estadísticas.</p></div>';
      return;
    }
    await statsView(view, '/stats');
  },
  'estadisticas',
);

// El dueño de Floty ve las estadísticas de cada agencia desde su panel, sin entrar a su cuenta.
on(/^\/empresas\/(\d+)\/estadisticas$/, (view, id) => statsView(view, `/platform/companies/${id}/stats`, { owner: true }), 'empresas');

/** Pantalla de estadísticas: la de la agencia o, con owner, la de una agencia vista desde el Panel de Floty. */
async function statsView(view, url, { owner = false } = {}) {
  const key = STATS_PERIODS.some(([k]) => k === state.statsPeriod) ? state.statsPeriod : window.__demoReset ? 'prev' : 'month'; // la demo abre en un mes entero ya cerrado
  const [from, to] = STATS_PERIODS.find(([k]) => k === key)[2](new Date());
  const s = await GET(`${url}?from=${from}&to=${to}`);
  // Desde el panel del dueño no hay pantallas de la agencia a las que saltar: el texto va sin enlace.
  const link = (href, text) => (owner ? text : `<a href="${href}">${text}</a>`);
  const t = s.totals;
  const pct = (n, d) => (d ? Math.round((n / d) * 100) : 0);
  // Barras: una fila por ítem, el largo relativo al más alto. Un resultado negativo (pierde plata) va en rojo.
  const bars = (rows, value, label, sub, fmt = num) => {
    const max = Math.max(1, ...rows.map((r) => Math.abs(value(r))));
    return rows.length
      ? `<div class="bars">${rows
          .map(
            (r) => `<div class="bar-row${value(r) < 0 ? ' neg' : ''}"><div class="bar-label"><b>${label(r)}</b>${sub ? `<small>${sub(r)}</small>` : ''}</div>
              <div class="bar"><i style="width:${Math.max(2, (Math.abs(value(r)) / max) * 100)}%"></i></div><b class="bar-value">${fmt(value(r))}</b></div>`,
          )
          .join('')}</div>`
      : '<p class="muted">Todavía no hay datos en este período.</p>';
  };
  const tile = (v, l, tone = '') => `<div class="stat-tile ${tone}"><b>${v}</b><span>${l}</span></div>`;
  view.innerHTML = `
    <div class="page-head">${owner ? `<a class="btn link" href="#/empresas">← ${L('Tus agencias', 'Your agencies')}</a>` : ''}<h1>${owner ? `Estadísticas · ${esc(s.company.name)}` : 'Estadísticas'}</h1>${owner ? '' : '<button class="btn" type="button" id="stats-csv" title="Planilla para Excel con cada cobro, devolución, gasto y taller del período elegido">Descargar movimientos</button>'}</div>
    <div class="chips" role="group" aria-label="Período">${STATS_PERIODS.map(([k, l]) => `<button type="button" class="chip${k === key ? ' on' : ''}" data-period="${k}" aria-pressed="${k === key}">${l}</button>`).join('')}</div>
    <p class="muted stats-range">Reservas que se retiran entre el ${fmtD(s.from)} y el ${fmtD(s.to)}.</p>
    <h2 class="stats-sub">Plata</h2>
    <div class="stat-tiles">
      ${tile(moneyRound(t.collected), 'cobrado', 'good')}
      ${tile(moneyRound(t.to_collect), `por cobrar${t.booked_ahead ? ` (${moneyRound(t.booked_ahead)} de reservas que todavía no salieron)` : ''}`)}
      ${tile(moneyRound(t.shop_cost), 'gastos de taller')}
      ${tile(moneyRound(t.net), 'resultado: cobrado menos taller', t.net < 0 ? 'bad' : 'good')}
    </div>
    ${
      s.cash && (choferesMode() || s.cash.expenses)
        ? `<h2 class="stats-sub">Caja: lo que entró y lo que salió en el período</h2>
    <div class="stat-tiles">
      ${tile(moneyRound(s.cash.income), 'cobrado (por fecha de pago)', 'good')}
      ${tile(moneyRound(s.cash.shop_cost + s.cash.expenses), `gastos (taller ${moneyRound(s.cash.shop_cost)}, otros ${moneyRound(s.cash.expenses)})`)}
      ${tile(moneyRound(s.cash.net), 'ganancia: cobrado menos gastos', s.cash.net < 0 ? 'bad' : 'good')}
    </div>`
        : ''
    }
    <h2 class="stats-sub">Alquileres</h2>
    <div class="stat-tiles">
      ${tile(num(t.rentals), `alquileres (de ${plural(t.requested, 'reserva pedida', 'reservas pedidas')})`)}
      ${tile(moneyRound(t.avg_ticket), 'por alquiler, en promedio')}
      ${tile(plural(t.avg_days, 'día', 'días'), 'duración promedio')}
      ${tile(`${pct(t.cancelled, t.requested)} %`, `canceladas o no show (${num(t.cancelled)})`, pct(t.cancelled, t.requested) > 20 ? 'warn' : '')}
    </div>
    <div class="stats-grid">
      <section class="card">
        <h2>Qué categorías dejan más</h2>
        ${bars(s.categories.filter((c) => c.requested || c.shop_cost), (c) => c.net, (c) => `${esc(c.code)} · ${esc(c.name)}`, (c) => `${plural(c.requested, 'reserva', 'reservas')} · ${plural(c.days, 'día alquilado', 'días alquilados')} · cobrado ${moneyRound(c.collected)}${c.shop_cost ? ` · taller ${moneyRound(c.shop_cost)}` : ''}${c.occupancy !== null ? ` · ocupación ${c.occupancy} %` : ''}`, moneyRound)}
      </section>
      ${
        (s.branches || []).length > 1
          ? `<section class="card">
        <h2>Ganancias por sucursal</h2>
        <p class="muted">Lo cobrado de las reservas que se retiran en cada sucursal, menos el taller y los gastos de sus autos.</p>
        ${bars(s.branches, (b) => b.net, (b) => esc(b.name || 'Sin sucursal (hotel u otro lugar)'), (b) => `${plural(b.rentals, 'alquiler', 'alquileres')} · cobrado ${moneyRound(b.collected)} · gastos ${moneyRound(b.costs)}`, moneyRound)}
      </section>`
          : ''
      }
      <section class="card">
        <h2>Modelos que más facturan</h2>
        ${bars(s.models, (m) => m.revenue, (m) => esc([m.brand, m.model].filter(Boolean).join(' ')), (m) => `${plural(m.rentals, 'alquiler', 'alquileres')} · ${plural(m.days, 'día', 'días')}`, moneyRound)}
      </section>
      ${
        choferesMode()
          ? ''
          : `<section class="card">
        <h2>Seguros que llevan</h2>
        <p class="muted">${t.rentals ? `${pct(t.with_insurance, t.rentals)} % de los alquileres tiene un seguro elegido.` : ''} Los seguros se cargan en ${link('#/tarifas', 'Precios y lugares → Seguros')}.</p>
        ${bars(s.insurance, (x) => x.times, (x) => esc(x.name), (x) => (x.deductible ? `franquicia ${money(x.deductible)}` : 'sin franquicia'))}
      </section>
      <section class="card">
        <h2>Adicionales más pedidos</h2>
        ${bars(s.extras, (x) => x.times, (x) => esc(x.name))}
      </section>
      <section class="card">
        <h2>De dónde vienen las reservas</h2>
        ${bars(s.sources, (x) => x.requested, (x) => esc(SOURCE_TEXT[x.source] || x.source), (x) => `${x.rentals} concretadas · ${money(x.revenue)}`)}
      </section>`
      }
      <section class="card">
        <h2>Daños y accidentes</h2>
        ${
          s.damages.length
            ? `<p><b>${plural(s.damages.length, 'devolución', 'devoluciones')}</b> con daños · <b>${money(s.damages.reduce((x, d) => x + d.amount, 0))}</b> cobrados</p>
               <ul class="stats-list">${s.damages.map((d) => `<li>${link(`#/reservas/${d.id}`, esc(d.code))} ·<span class="plate">${esc(d.plate || '—')}</span> ${esc(d.vehicle)} · ${fmtD(d.at)} · ${d.amount ? money(d.amount) : plural(d.noted, 'daño anotado', 'daños anotados')}</li>`).join('')}</ul>`
            : '<p class="muted">Ninguna devolución con daños en este período. Los daños se cargan al recibir el auto.</p>'
        }
      </section>
      <section class="card">
        <h2>Taller</h2>
        ${bars(s.shop, (x) => x.jobs, (x) => esc(maintKind(x.kind)), (x) => money(x.cost))}
      </section>
    </div>
    <section class="card" style="margin-top:16px">
      <h2>Cada auto: cuánto deja</h2>
      <p class="muted">Tocá el título de una columna para ordenar.</p>
      <div class="table-scroll"><table class="mini sortable"><thead><tr>${VEHICLE_COLS.map(([k, l]) => `<th${k === 'plate' ? '' : ' class="right"'}><button type="button" class="th-sort" data-sort="${k}">${l}</button></th>`).join('')}</tr></thead><tbody data-rows></tbody></table></div>
    </section>`;
  // La tabla por auto se ordena por cualquier columna (por defecto, por resultado: del que más deja al que menos).
  let sort = ['net', -1];
  const paintRows = () => {
    const [k, dir] = sort;
    const rows = [...s.vehicles].sort((x, y) => (k === 'plate' ? x.plate.localeCompare(y.plate) : x[k] - y[k]) * dir);
    $('[data-rows]', view).innerHTML = rows
      .map(
        (v) => `<tr><td><span class="plate">${esc(v.plate)}</span> ${esc([v.brand, v.model].filter(Boolean).join(' '))} <small class="muted">${esc(v.category_code)}</small></td>
          <td class="right">${num(v.rentals)}</td><td class="right">${num(v.days)}</td>
          <td class="right"><span class="occ ${v.occupancy >= 60 ? 'hi' : v.occupancy >= 25 ? 'mid' : 'lo'}">${v.occupancy} %</span></td>
          <td class="right nowrap">${moneyRound(v.collected)}</td><td class="right nowrap">${v.costs ? moneyRound(v.costs) : '—'}</td>
          <td class="right nowrap"><b class="${v.net < 0 ? 'neg-text' : ''}">${moneyRound(v.net)}</b></td></tr>`,
      )
      .join('');
    $$('[data-sort]', view).forEach((b) => b.closest('th').setAttribute('aria-sort', b.dataset.sort === k ? (dir > 0 ? 'ascending' : 'descending') : 'none'));
  };
  paintRows();
  $$('[data-sort]', view).forEach((b) =>
    b.addEventListener('click', () => {
      const k = b.dataset.sort;
      sort = [k, sort[0] === k ? -sort[1] : k === 'plate' ? 1 : -1];
      paintRows();
    }),
  );
  // Movimientos de plata del período, por la fecha en que se movió la plata.
  $('#stats-csv', view)?.addEventListener('click', () => run(() => downloadCsv(`/stats/movements?from=${from}&to=${to}`, `movimientos-${from}-a-${to}.csv`)));
  $$('[data-period]', view).forEach((btn) =>
    btn.addEventListener('click', () => {
      state.statsPeriod = btn.dataset.period;
      route();
    }),
  );
}
const VEHICLE_COLS = [
  ['plate', 'Auto'],
  ['rentals', 'Alquileres'],
  ['days', 'Días'],
  ['occupancy', 'Ocupación'],
  ['collected', 'Cobrado'],
  ['costs', 'Taller y gastos'],
  ['net', 'Resultado'],
];

/* ---------- Panel de Floty: las agencias, sus direcciones y si todo funciona (sólo el dueño de Floty) ---------- */
/** "hace 3 días", "hoy", "nunca": para leer de un vistazo cuándo pasó algo. */
function ago(iso) {
  if (!iso) return L('nunca', 'never');
  const days = Math.floor((Date.now() - new Date(iso).getTime()) / 86400000);
  if (days <= 0) return L('hoy', 'today');
  if (days === 1) return L('ayer', 'yesterday');
  return L(`hace ${days} días`, `${days} days ago`);
}
/** Días que faltan para una fecha AAAA-MM-DD (negativo si ya pasó); null sin fecha. */
function daysTo(s) {
  if (!s) return null;
  const t = new Date();
  return Math.round((new Date(`${s}T12:00:00`) - new Date(t.getFullYear(), t.getMonth(), t.getDate(), 12)) / 86400000);
}
/** "vence hoy", "en 12 días", "venció hace 3 días". */
function dueText(s) {
  const n = daysTo(s);
  if (n === null) return L('sin fecha', 'no date');
  if (n === 0) return L('vence hoy', 'due today');
  if (n > 0) return n === 1 ? L('vence mañana', 'due tomorrow') : L(`en ${n} días`, `in ${n} days`);
  return L(`venció hace ${plural(-n, 'día', 'días')}`, `${plural(-n, 'day', 'days')} overdue`);
}
/** Tono de un vencimiento: rojo vencido, ámbar a 7 días, celeste a 30, gris lejos o sin fecha. */
const dueTone = (s, soon = 30) => {
  const n = daysTo(s);
  return n === null ? 'wait' : n < 0 ? 'bad' : n <= 7 ? 'warn' : n <= soon ? 'info' : 'ok';
};
/** Estado del abono de una agencia: [tono, texto]. */
function charge(c) {
  const t = daysTo(c.trial_ends);
  if (t !== null && t >= 0) return ['info', L(`En prueba hasta el ${fmtD(c.trial_ends)}`, `On trial until ${fmtD(c.trial_ends)}`)];
  if (!c.next_charge) return c.plan_price ? ['warn', L('Falta la fecha de cobro', 'Billing date missing')] : ['wait', L('Sin abono cargado', 'No plan set')];
  const n = daysTo(c.next_charge);
  if (n < 0) return ['bad', L('Atrasada', 'Overdue')];
  if (n <= 5) return ['warn', L('Por vencer', 'Due soon')];
  return ['ok', L('Al día', 'Up to date')];
}
const REPEAT_LABEL = { anual: 'Todos los años', mensual: 'Todos los meses', una_vez: 'Una sola vez' };

on(/^\/empresas$/, async (view) => {
  if (!state.user.platform_admin) {
    view.innerHTML = '<div class="card"><p class="muted">Sólo el dueño de Floty maneja las agencias.</p></div>';
    return;
  }
  const d = await GET('/platform/overview');
  const own = d.companies.find((c) => c.principal);
  const agencies = d.companies.filter((c) => !c.principal);
  const hoursSince = (iso) => (iso ? (Date.now() - new Date(iso).getTime()) / 3600000 : Infinity);
  const backupOk = d.backups.enabled && hoursSince(d.backups.last) < 30;
  const activeWeek = agencies.filter((c) => hoursSince(c.last_login) < 24 * 7).length;

  // Avisos en palabras simples: lo que conviene mirar hoy.
  const warnings = [];
  if (!d.backups.enabled) warnings.push(['bad', L('Las copias de seguridad están apagadas. Si se rompe algo, no hay cómo volver atrás.', 'Backups are turned off. If something breaks, there is no way back.')]);
  else if (!backupOk) warnings.push(['warn', d.backups.last ? L(`La última copia de seguridad es de ${ago(d.backups.last)}. Debería hacerse una por día.`, `The last backup was ${ago(d.backups.last)}. There should be one a day.`) : L('Todavía no se hizo ninguna copia de seguridad. La primera se hace un minuto después de arrancar.', 'No backup yet. The first one runs a minute after starting.')]);
  for (const c of agencies) {
    if (!c.last_login && hoursSince(c.created_at) > 72) warnings.push(['warn', L(`${c.name} todavía no entró nunca. ¿Le llegaron el usuario y la contraseña?`, `${c.name} has never signed in. Did they get their user and password?`)]);
    else if (c.last_login && hoursSince(c.last_login) > 24 * 14) warnings.push(['warn', L(`${c.name} no entra desde ${ago(c.last_login)}.`, `${c.name} hasn't signed in since ${ago(c.last_login)}.`)]);
    if (c.last_login && !c.vehicles) warnings.push(['info', L(`${c.name} entró pero todavía no cargó autos.`, `${c.name} signed in but hasn't added cars yet.`)]);
    const [tone] = charge(c);
    if (tone === 'bad') warnings.push(['bad', L(`${c.name} debe el abono desde el ${fmtD(c.next_charge)}.`, `${c.name} owes the subscription since ${fmtD(c.next_charge)}.`)]);
    else if (tone === 'warn' && c.next_charge) warnings.push(['warn', L(`Cobrarle el abono a ${c.name}: ${dueText(c.next_charge)} (${fmtD(c.next_charge)}).`, `Charge ${c.name}: ${dueText(c.next_charge)} (${fmtD(c.next_charge)}).`)]);
    const t = daysTo(c.trial_ends);
    if (t !== null && t >= 0 && t <= 7) warnings.push(['warn', L(`A ${c.name} se le termina la prueba gratis ${dueText(c.trial_ends)}.`, `${c.name}'s free trial ends ${dueText(c.trial_ends)}.`)]);
    else if (t !== null && t < 0 && !c.next_charge) warnings.push(['warn', L(`A ${c.name} se le terminó la prueba gratis. ¿Arranca a pagar?`, `${c.name}'s free trial is over. Will they start paying?`)]);
    for (const [k, what] of [['domain_expires', L('el dominio propio', 'their own domain')], ['cert_expires', L('el certificado de factura', 'the invoice certificate')]]) {
      const tone2 = dueTone(c[k]);
      if (['bad', 'warn', 'info'].includes(tone2)) warnings.push([tone2 === 'info' ? 'warn' : tone2, L(`Avisale a ${c.name}: ${what} ${daysTo(c[k]) < 0 ? 'venció' : 'vence'} el ${fmtD(c[k])} (${dueText(c[k])}).`, `Tell ${c.name}: ${what} expires on ${fmtD(c[k])} (${dueText(c[k])}).`)]);
    }
  }
  for (const r of d.reminders) {
    const tone = dueTone(r.due_date);
    if (['bad', 'warn', 'info'].includes(tone)) warnings.push([tone, L(`${r.title}: ${daysTo(r.due_date) < 0 ? 'venció' : 'vence'} el ${fmtD(r.due_date)} (${dueText(r.due_date)}).`, `${r.title}: due ${fmtD(r.due_date)} (${dueText(r.due_date)}).`)]);
  }
  const diskPct = d.disk && d.disk.total ? Math.round((d.disk.used / d.disk.total) * 100) : null;
  if (diskPct >= 80) warnings.push([diskPct >= 95 ? 'bad' : 'warn', L(`El disco está al ${diskPct} %. Conviene agrandarlo en Render antes de que se llene.`, `The disk is ${diskPct}% full. Grow it in Render before it fills up.`)]);
  const ORDER = { bad: 0, warn: 1, info: 2 };
  warnings.sort((a, b) => ORDER[a[0]] - ORDER[b[0]]);
  const overdue = agencies.filter((c) => charge(c)[0] === 'bad').length;
  const gb = (n) => `${(n / 1024 ** 3).toFixed(n < 10 * 1024 ** 3 ? 1 : 0)} GB`;

  const host = (a) => esc(String(a || '').replace(/^https:\/\//, ''));
  const card = (c) => `<article class="agency" data-id="${c.id}">
      <div class="agency-top">
        <span class="agency-ic" aria-hidden="true">${c.logo ? `<img src="${esc(c.logo)}" alt="">` : ICON.building}</span>
        <div class="agency-name"><b>${esc(c.name)}</b><small>${L('Alta', 'Created')} ${fmtD(stampLocal(c.created_at))}${c.business_mode === 'choferes' ? ` · ${L('Autos para trabajo', 'Work cars')}` : ''}</small></div>
        <span class="st wait" data-status>${c.address ? L('Revisando…', 'Checking…') : L('Sin dirección', 'No address')}</span>
      </div>
      <div class="agency-addr">${
        c.address
          ? `<a href="${esc(c.address)}" target="_blank" rel="noopener" data-notr>${host(c.address)}</a>${c.domain ? ` <span class="tag">${L('dominio propio', 'own domain')}</span>` : ''}<button class="btn icon" type="button" data-copy="${esc(c.address)}" aria-label="Copiar dirección" title="Copiar dirección">${ICON.copy}</button>`
          : `<span class="muted">${L('Falta conectar el dominio de Floty (FLOTY_DOMAIN).', 'Floty domain not connected yet (FLOTY_DOMAIN).')}</span>`
      }</div>
      <dl class="agency-facts">
        <div><dt>${L('Administrador', 'Admin')}</dt><dd data-notr>${esc(c.admin_email || '—')}</dd></div>
        <div><dt>${L('Último ingreso', 'Last sign-in')}</dt><dd>${ago(c.last_login)}</dd></div>
        <div><dt>${L('Autos', 'Cars')}</dt><dd>${c.vehicles}</dd></div>
        <div><dt>${L('Reservas (30 días)', 'Bookings (30 days)')}</dt><dd>${c.reservations_30d}</dd></div>
        ${
          c.contact_name || c.contact_phone
            ? `<div class="wide"><dt>${L('Contacto', 'Contact')}</dt><dd>${esc(c.contact_name || '')}${
                c.contact_phone ? ` <a href="https://wa.me/${esc(String(c.contact_phone).replace(/\D/g, ''))}" target="_blank" rel="noopener" data-notr>${esc(c.contact_phone)}</a>` : ''
              }</dd></div>`
            : ''
        }
      </dl>
      ${c.notes ? `<p class="agency-notes">${esc(c.notes)}</p>` : ''}
      <div class="agency-charge">
        <span class="st ${charge(c)[0]}">${charge(c)[1]}</span>
        <span class="muted">${c.next_charge ? `${L('Próximo cobro', 'Next charge')} ${fmtD(c.next_charge)}${c.plan_price ? ` · ${money(c.plan_price)}` : ''}` : c.plan_price ? money(c.plan_price) : ''}</span>
        ${c.next_charge || c.plan_price ? `<button class="btn pill small" type="button" data-charge>${ICON.check}Marcar pagado</button>` : ''}
      </div>
      <div class="agency-actions">
        <button class="btn primary pill" type="button" data-profile>${ICON.building}Editar agencia</button>
        <button class="btn pill" type="button" data-account>${ICON.user}Ficha y abono</button>
        <a class="btn pill" href="#/empresas/${c.id}/estadisticas">${ICON.chart}Estadísticas</a>
        <div class="agency-actions-2">
          <button class="btn pill" type="button" data-check>${ICON.reset}Probar dirección</button>
          <button class="btn pill" type="button" data-domain>${ICON.globe}Dominio propio</button>
          <button class="btn pill danger" type="button" data-remove>Eliminar</button>
        </div>
      </div>
    </article>`;
  // Vencimientos del dueño y, de solo lectura, los dominios propios y certificados de las agencias.
  const dueRow = (r) => `<li class="due" data-rem="${r.id}">
      <span class="st ${dueTone(r.due_date)}">${r.due_date ? fmtD(r.due_date) : L('Sin fecha', 'No date')}</span>
      <div class="due-what"><b>${esc(r.title)}</b><small>${esc(REPEAT_LABEL[r.repeat] || r.repeat)}${r.amount ? ` · ${money(r.amount)}` : ''}${r.due_date ? ` · ${dueText(r.due_date)}` : ''}${r.note ? ` · ${esc(r.note)}` : ''}</small></div>
      <div class="due-actions">${r.due_date || r.repeat === 'una_vez' ? `<button class="btn pill small" type="button" data-rem-paid>${ICON.check}Pagado</button>` : ''}<button class="btn pill small" type="button" data-rem-edit>Editar</button></div>
    </li>`;
  const agencyDues = agencies.flatMap((c) =>
    [
      ['domain_expires', L('Dominio propio', 'Own domain')],
      ['cert_expires', L('Certificado de factura', 'Invoice certificate')],
    ]
      .filter(([k]) => c[k])
      .map(([k, what]) => ({ c, date: c[k], what })),
  );
  const agencyDueRow = ({ c, date: dd, what }) => `<li class="due">
      <span class="st ${dueTone(dd)}">${fmtD(dd)}</span>
      <div class="due-what"><b>${esc(what)} · ${esc(c.name)}</b><small>${L('Lo paga la agencia: avisale antes', 'The agency pays it: remind them')} · ${dueText(dd)}</small></div>
      <div class="due-actions"><button class="btn pill small" type="button" data-account-of="${c.id}">Ficha</button></div>
    </li>`;
  const expenseAmount = (currency, n) => `${currency} ${Number(n).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  const expenseTotals = ['ARS', 'USD']
    .map((cur) => [cur, d.expenses.filter((x) => x.currency === cur).reduce((sum, x) => sum + x.amount, 0)])
    .filter(([, total]) => total > 0)
    .map(([cur, total]) => expenseAmount(cur, total))
    .join(' + ');
  const expenseRow = (x) => `<li class="due" data-expense="${x.id}">
      <span class="st">${fmtD(x.paid_on)}</span>
      <div class="due-what"><b>${esc(x.concept)}</b><small>${expenseAmount(x.currency, x.amount)}${x.note ? ` · ${esc(x.note)}` : ''}</small></div>
      <div class="due-actions"><button class="btn pill small" type="button" data-expense-edit>Editar</button></div>
    </li>`;

  view.innerHTML = `
    <div class="own-head">
      <div><h1>Tus agencias</h1><p class="muted">Solo lo ves vos. Desde acá das de alta agencias, les conectás su dirección y revisás que todo ande.</p></div>
      <button class="btn primary pill big" type="button" data-new>${ICON.plus}Nueva agencia</button>
    </div>
    <div class="own-tiles">
      <div class="own-tile"><span class="ic out" aria-hidden="true">${ICON.building}</span><b>${agencies.length}</b><span>${L('agencias', 'agencies')}</span></div>
      <div class="own-tile"><span class="ic free" aria-hidden="true">${ICON.user}</span><b>${activeWeek}</b><span>${L('entraron esta semana', 'signed in this week')}</span></div>
      <div class="own-tile ${backupOk ? 'good' : d.backups.enabled ? 'warn' : 'bad'}"><span class="ic" aria-hidden="true">${ICON.backup}</span><b>${backupOk ? L('Al día', 'Up to date') : d.backups.enabled ? L('Atrasadas', 'Behind') : L('Apagadas', 'Off')}</b><span>${L('copias de seguridad', 'backups')}${d.backups.last ? ` · ${L('última', 'last')} ${ago(d.backups.last)}` : ''}</span></div>
      <div class="own-tile" data-up-tile><span class="ic out" aria-hidden="true">${ICON.globe}</span><b data-up>—</b><span>${L('direcciones funcionando', 'addresses working')}</span></div>
      <div class="own-tile ${overdue ? 'bad' : agencies.some((c) => c.next_charge) ? 'good' : ''}"><span class="ic" aria-hidden="true">${ICON.money}</span><b>${overdue}</b><span>${L('cobros atrasados', 'overdue charges')}</span></div>
      ${
        diskPct === null
          ? ''
          : `<div class="own-tile ${diskPct >= 95 ? 'bad' : diskPct >= 80 ? 'warn' : 'good'}"><span class="ic" aria-hidden="true">${ICON.disk}</span><b>${diskPct} %</b><span>${L('del disco', 'of the disk')} · ${gb(d.disk.used)} ${L('de', 'of')} ${gb(d.disk.total)}</span></div>`
      }
    </div>
    ${
      warnings.length
        ? `<section class="own-warn"><h2>Para mirar</h2><ul>${warnings.map(([k, t]) => `<li class="${k}">${esc(t)}</li>`).join('')}</ul></section>`
        : `<section class="own-warn calm-ok"><p>${ICON.check} ${L('Todo en orden: no hay nada para revisar.', 'All good: nothing to check.')}</p></section>`
    }
    <section class="own-dues">
      <div class="own-sec-head"><h2>Mis vencimientos</h2><button class="btn pill small" type="button" data-rem-new>${ICON.plus}Agregar</button></div>
      <p class="muted">Lo que tenés que pagar o renovar. Te avisamos en "Para mirar" 30 días antes, más fuerte a 7 días y en rojo si ya venció. Al marcarlo pagado, la fecha pasa sola al mes o al año siguiente.</p>
      <ul class="dues">${d.reminders.map(dueRow).join('') + agencyDues.map(agencyDueRow).join('') || `<li class="muted">${L('No hay vencimientos cargados.', 'No due dates yet.')}</li>`}</ul>
    </section>
    <section class="own-dues">
      <div class="own-sec-head"><h2>Mis gastos</h2><button class="btn pill small" type="button" data-expense-new>${ICON.plus}Agregar</button></div>
      <p class="muted">Lo que ya pagaste para sostener Floty.${expenseTotals ? ` Total: <b data-notr>${expenseTotals}</b>.` : ''} Cada moneda se suma por separado, sin convertir.</p>
      <ul class="dues">${d.expenses.map(expenseRow).join('') || '<li class="muted">No hay gastos cargados.</li>'}</ul>
    </section>
    <h2 class="own-sec-title">Agencias</h2>
    ${
      agencies.length
        ? `<div class="agencies">${agencies.map(card).join('')}</div>`
        : `<div class="card own-empty"><span class="agency-ic" aria-hidden="true">${ICON.building}</span><h2>Todavía no hay agencias</h2>
             <p class="muted">Cuando un cliente te compre Floty, tocá <b>Nueva agencia</b>: en un minuto tiene su dirección, su usuario y su contraseña.</p></div>`
    }
    <details class="own-help"><summary>¿Cómo funcionan las direcciones?</summary>
      <p>Cada agencia entra por su dirección de Floty${d.floty_domain ? `, por ejemplo <b data-notr>su-agencia.${esc(d.floty_domain)}</b>` : ''}. Se crea sola al dar de alta la agencia.</p>
      <p>Si la agencia quiere usar un dominio suyo (por ejemplo <b data-notr>reservas.suagencia.com.ar</b>): quien maneja ese dominio agrega un registro <b>CNAME</b> que apunte a Floty, vos lo cargás en <b>Dominio propio</b> y también en Render (Settings → Custom Domains). Puede tardar hasta 24 horas.</p>
      <p>Tu entrada a este panel es <b data-notr>${own && own.address ? host(own.address) : esc(location.host)}</b>.</p>
    </details>`;

  // Probar todas las direcciones al abrir: el estado aparece en cada tarjeta.
  let up = 0;
  const withAddress = agencies.filter((c) => c.address);
  const upEl = $('[data-up]', view);
  if (!withAddress.length) upEl.textContent = '—';
  const check = async (c) => {
    const box = $(`.agency[data-id="${c.id}"]`, view);
    const st = $('[data-status]', box);
    st.className = 'st wait';
    st.textContent = L('Revisando…', 'Checking…');
    const r = await POST(`/platform/companies/${c.id}/check`).catch((e) => ({ ok: false, reason: e.message }));
    st.className = `st ${r.ok ? 'ok' : 'bad'}`;
    st.textContent = r.ok ? L('Funciona', 'Working') : L('No responde', 'Not responding');
    st.title = r.ok ? `${r.ms} ms` : r.reason || `HTTP ${r.status}`;
    return r.ok;
  };
  // El número se pinta: rojo apenas una falla, verde cuando respondieron todas.
  let done = 0;
  withAddress.forEach((c) =>
    check(c).then((ok) => {
      done++;
      if (ok) up++;
      upEl.textContent = `${up} / ${withAddress.length}`;
      $('[data-up-tile]', view).classList.toggle('bad', up < done);
      $('[data-up-tile]', view).classList.toggle('good', done === withAddress.length && up === done);
    }),
  );

  const history = (list) =>
    list.length
      ? `<h3>Pagos anotados</h3><ul class="pay-history">${list.map((p) => `<li><b>${fmtD(p.paid_at)}</b> ${p.amount ? money(p.amount) : ''}${p.period ? ` <span class="muted">(${L('vencía', 'was due')} ${fmtD(p.period)})</span>` : ''}${p.note ? ` · ${esc(p.note)}` : ''}</li>`).join('')}</ul>`
      : '';
  // "Pagado": confirma el monto (se puede cambiar) y lo anota en el historial.
  const payDialog = (title, value, url, okMsg) =>
    openModal(
      title,
      formHtml(
        [
          { name: 'amount', label: 'Monto (opcional)', type: 'number' },
          { name: 'note', label: 'Nota (opcional)', attrs: 'placeholder="Transferencia, efectivo…"' },
        ],
        { amount: value ?? '' },
        'Marcar pagado',
      ),
      async (f) => {
        const r = await POST(url, f);
        route();
        toastUndo(okMsg, async () => {
          await run(() => POST(`/platform/payments/${r.payment_id}/undo`), 'Listo: quedó como estaba');
          route();
        });
      },
    );
  const ACCOUNT_FIELDS = [
    { name: 'contact_name', label: 'Responsable' },
    { name: 'contact_phone', label: 'WhatsApp o teléfono', attrs: 'placeholder="+código de país y número"' },
    { name: 'notes', label: 'Notas', type: 'textarea', full: true, rows: 3, attrs: 'placeholder="Le prometí cargarle la flota…"' },
    { name: 'plan_price', label: 'Precio del plan (por mes)', type: 'number' },
    { name: 'billing_day', label: 'Día de cobro (1 a 31)', type: 'number', step: '1' },
    { name: 'next_charge', label: 'Próximo cobro', type: 'date' },
    { name: 'trial_ends', label: 'Fin de la prueba gratis', type: 'date' },
    { name: 'domain_expires', label: 'Su dominio propio vence el', type: 'date' },
    { name: 'cert_expires', label: 'Su certificado de factura (ARCA o SII) vence el', type: 'date' },
  ];
  // Datos de la agencia: nombre, tipo de negocio, logo y su administrador; y una contraseña nueva si la perdió.
  const openProfile = (c) => {
    let logo; // undefined = no se toca; '' = se quita; data URL = el nuevo
    openModal(
      `Datos de la agencia · ${c.name}`,
      `<div class="agency-logo-edit"><span class="agency-ic big" data-logo-preview>${c.logo ? `<img src="${esc(c.logo)}" alt="">` : ICON.building}</span>
        <div><label class="btn small">Elegir logo o foto<input type="file" accept="image/png,image/jpeg,image/webp" data-logo-file hidden></label>
        ${c.logo ? '<button type="button" class="btn small link" data-logo-remove>Quitar</button>' : ''}
        <p class="muted" style="margin:6px 0 0">Aparece en tu panel y arriba a la izquierda en el sistema de la agencia.</p></div></div>` +
        formHtml(
          [
            { name: 'name', label: 'Nombre de la agencia', required: true, full: true },
            { name: 'business_mode', label: 'Tipo de negocio', type: 'select', required: true, options: [['turismo', 'Alquiler turístico'], ['choferes', 'Autos para trabajo (choferes de apps)']] },
            { name: 'pay_modes', label: 'Modalidad de pago por auto: cada 24 o cada 12 horas (autos para trabajo, cobro por día)', type: 'checkbox', full: true },
            { name: 'pro_features', label: 'Funciones en prueba: precios por demanda, intervalo entre alquileres, firma, entrega express y tarjeta', type: 'checkbox', full: true },
            { name: 'admin_name', label: 'Nombre del administrador' },
            { name: 'admin_email', label: 'Email del administrador (con el que entra)', type: 'email', required: true, full: true },
            // Banco de la agencia (NeoPayment): con los tres datos, su link de pago lo arma el banco y el cobro entra solo. Es sólo de esta agencia.
            { name: 'neo_host', label: `Banco de la agencia: dirección que le dio el banco${c.pay_gateway ? ' · conectado' : ''}`, type: 'url', full: true, attrs: 'placeholder="https://" maxlength="200"' },
            { name: 'neo_client_id', label: 'Banco: ClientID', attrs: 'maxlength="100" autocomplete="off"' },
            { name: 'neo_client_secret', label: `Banco: SecretID${c.pay_gateway ? ' (vacío = dejar el que está; "-" = borrarlo)' : ''}`, type: 'password', attrs: 'maxlength="200" autocomplete="new-password"' },
            // WhatsApp por Callbell: con la clave, los mensajes al cliente salen por la cuenta de Callbell de esta agencia.
            { name: 'callbell_token', label: `WhatsApp por Callbell: clave API${c.callbell ? ' · conectado (vacío = dejar la que está; "-" = borrarla)' : ''}`, type: 'password', full: true, attrs: 'maxlength="200" autocomplete="new-password"' },
            { name: 'callbell_template', label: 'Callbell: plantilla (identificador, opcional)', attrs: 'maxlength="36" autocomplete="off"' },
            { name: 'callbell_channel', label: 'Callbell: canal (identificador, opcional)', attrs: 'maxlength="36" autocomplete="off"' },
          ],
          { name: c.name, business_mode: c.business_mode || 'turismo', pay_modes: c.pay_modes || 0, pro_features: c.pro_features || 0, admin_name: c.admin_name || '', admin_email: c.admin_email || '', neo_host: c.neo_host || '', neo_client_id: c.neo_client_id || '', callbell_template: c.callbell_template || '', callbell_channel: c.callbell_channel || '' },
          'Guardar',
        ) +
        `<div class="card" style="margin-top:14px"><b>¿El administrador no puede entrar?</b>
          <p class="muted" style="margin:4px 0 8px">Le damos una contraseña inicial nueva. La anterior deja de servir y, al entrar, elige una propia.</p>
          <button type="button" class="btn small" data-reset-pw>Darle una contraseña nueva</button></div>
        <div class="card" style="margin-top:14px"><b>Ejemplo para presentar</b>
          <p class="muted" style="margin:4px 0 8px">Carga una agencia de Panamá ficticia donde el mismo auto sube de precio según la disponibilidad. Solo funciona en una agencia vacía.</p>
          <button type="button" class="btn small" data-demand-example>Ver el ejemplo de precios</button></div>`,
      async (f) => {
        await run(() => PUT(`/platform/companies/${c.id}/profile`, { ...f, ...(logo !== undefined ? { logo } : {}) }), 'Datos de la agencia guardados');
        route();
      },
    );
    const preview = $('#modal [data-logo-preview]');
    $('#modal [data-logo-file]').addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        logo = await logoDataUrl(file);
        preview.innerHTML = `<img src="${logo}" alt="">`;
      } catch {
        toast('No se pudo leer esa imagen. Probá con un PNG o un JPG.', true);
      }
    });
    $('#modal [data-logo-remove]')?.addEventListener('click', () => {
      logo = '';
      preview.innerHTML = ICON.building;
    });
    $('#modal [data-demand-example]').addEventListener('click', async () => {
      const ex = await run(() => POST(`/platform/companies/${c.id}/demand-example`));
      if (!ex) return;
      const fmt = (n, cur) => new Intl.NumberFormat('es-PA', { style: 'currency', currency: cur }).format(n);
      const sep = ex.booking_url.includes('?') ? '&' : '?';
      openModal(
        `Precios según disponibilidad · ${c.name}`,
        `<p class="muted">El mismo ${esc(ex.scenarios[0].category)}, ${ex.scenarios[0].days} días. Tocá cada fila para abrir el cotizador en esas fechas.</p>
        <div class="demand-rows">${ex.scenarios
          .map(
            (s) => `<a class="demand-row" target="_blank" rel="noopener" href="${esc(`${ex.booking_url}${sep}desde=${s.pickup_at.slice(0, 10)}&dias=${s.days}`)}">
              <span><b>${esc(s.label)}</b><small>${fmtD(s.pickup_at)} · ${s.booked} de ${s.fleet} reservados</small></span>
              <span class="demand-price"><b>${esc(fmt(s.total, s.currency))}</b><small class="${s.pct ? 'up' : ''}">${s.pct ? `+${s.pct}%` : 'Precio normal'}</small></span>
            </a>`,
          )
          .join('')}</div>`,
      );
    });
    $('#modal [data-reset-pw]').addEventListener('click', async () => {
      if (!(await confirmModal({ title: `Contraseña nueva · ${c.name}`, text: `El administrador (${c.admin_email}) va a tener que entrar con la contraseña nueva. La anterior deja de servir.`, ok: 'Darle una nueva' }))) return;
      const r = await run(() => POST(`/platform/companies/${c.id}/reset-password`));
      if (r) setTimeout(() => showCredentials('Contraseña nueva', `Pasale estos datos al administrador de <b>${esc(c.name)}</b>.`, r.address, r.email, r.password));
    });
  };
  const openAccount = (c) =>
    openModal(
      `Ficha y abono · ${c.name}`,
      formHtml(ACCOUNT_FIELDS, c, 'Guardar') +
        '<p class="muted">Floty no cobra nada solo: esto es para que lleves la cuenta. El certificado de factura se carga a mano (vence una vez por año o cada dos, según cómo lo haya sacado la agencia).</p>' +
        history(c.payments),
      async (f) => {
        await run(() => PUT(`/platform/companies/${c.id}/account`, f), 'Ficha guardada');
        route();
      },
    );
  const openReminder = (r) => {
    openModal(
      r ? `Editar · ${r.title}` : 'Nuevo vencimiento',
      formHtml(
        [
          { name: 'title', label: 'Qué hay que pagar o renovar', required: true, full: true, attrs: 'placeholder="Dominio, servidor, contador…"' },
          { name: 'due_date', label: 'Vence el', type: 'date' },
          { name: 'repeat', label: 'Se repite', type: 'select', required: true, options: Object.entries(REPEAT_LABEL) },
          { name: 'amount', label: 'Monto (opcional)', type: 'number' },
          { name: 'note', label: 'Nota (opcional)', full: true },
        ],
        r || { repeat: 'anual' },
        'Guardar',
      ) +
        (r ? `<div class="actions" style="margin-top:12px"><button class="btn danger small" type="button" data-rem-del>Borrar este vencimiento</button></div>${history(r.payments)}` : ''),
      async (f) => {
        await run(() => (r ? PUT(`/platform/reminders/${r.id}`, f) : POST('/platform/reminders', f)), 'Vencimiento guardado');
        route();
      },
    );
    $('#modal [data-rem-del]')?.addEventListener('click', async () => {
      if (!(await confirmModal({ title: `Borrar "${r.title}"`, text: 'Se borra de tus vencimientos junto con su historial de pagos.', ok: 'Borrar', danger: true }))) return;
      await run(() => DEL(`/platform/reminders/${r.id}`), 'Vencimiento borrado');
      closeModal();
      route();
    });
  };
  const openExpense = (x) => {
    openModal(
      x ? `Editar · ${x.concept}` : 'Nuevo gasto',
      formHtml(
        [
          { name: 'paid_on', label: 'Fecha del pago', type: 'date', required: true },
          { name: 'concept', label: 'Qué pagaste', required: true, attrs: 'placeholder="Servidor, dominio, publicidad…"' },
          { name: 'amount', label: 'Monto', type: 'number', required: true },
          { name: 'currency', label: 'Moneda', type: 'select', required: true, options: [['ARS', 'Pesos (ARS)'], ['USD', 'Dólares (USD)']] },
          { name: 'note', label: 'Nota (opcional)', full: true },
        ],
        x || { currency: 'USD' },
        'Guardar',
      ) + (x ? '<div class="actions" style="margin-top:12px"><button class="btn danger small" type="button" data-expense-del>Borrar este gasto</button></div>' : ''),
      async (f) => {
        await run(() => (x ? PUT(`/platform/expenses/${x.id}`, f) : POST('/platform/expenses', f)), 'Gasto guardado');
        route();
      },
    );
    $('#modal [data-expense-del]')?.addEventListener('click', async () => {
      if (!(await confirmModal({ title: `Borrar "${x.concept}"`, text: 'Se borra de tus gastos.', ok: 'Borrar', danger: true }))) return;
      await run(() => DEL(`/platform/expenses/${x.id}`), 'Gasto borrado');
      closeModal();
      route();
    });
  };
  $('[data-expense-new]', view).addEventListener('click', () => openExpense(null));
  $$('[data-expense]', view).forEach((li) => {
    $('[data-expense-edit]', li).addEventListener('click', () => openExpense(d.expenses.find((x) => x.id === Number(li.dataset.expense))));
  });
  $('[data-rem-new]', view).addEventListener('click', () => openReminder(null));
  $$('[data-rem]', view).forEach((li) => {
    const r = d.reminders.find((x) => x.id === Number(li.dataset.rem));
    $('[data-rem-edit]', li).addEventListener('click', () => openReminder(r));
    $('[data-rem-paid]', li)?.addEventListener('click', () => payDialog(`Pagado · ${r.title}`, r.amount, `/platform/reminders/${r.id}/paid`, 'Anotado como pagado'));
  });
  $$('[data-account-of]', view).forEach((b) => b.addEventListener('click', () => openAccount(agencies.find((x) => x.id === Number(b.dataset.accountOf)))));

  $$('.agency', view).forEach((box) => {
    const c = agencies.find((x) => x.id === Number(box.dataset.id));
    $('[data-account]', box).addEventListener('click', () => openAccount(c));
    $('[data-profile]', box).addEventListener('click', () => openProfile(c));
    $('[data-remove]', box).addEventListener('click', async () => {
      const text = `${c.name} deja de poder entrar al sistema y sale de tu panel. Sus datos no se borran: quedan guardados en el servidor.`;
      if (!(await confirmModal({ title: `Eliminar · ${c.name}`, text, ok: 'Eliminar agencia', danger: true }))) return;
      if (await run(() => DEL(`/platform/companies/${c.id}`), 'Agencia eliminada')) route();
    });
    $('[data-charge]', box)?.addEventListener('click', () => payDialog(`Abono pagado · ${c.name}`, c.plan_price, `/platform/companies/${c.id}/paid`, 'Cobro anotado'));
    $('[data-check]', box).addEventListener('click', () => (c.address ? check(c) : toast(L('Esta agencia todavía no tiene dirección.', 'This agency has no address yet.'), true)));
    $('[data-copy]', box)?.addEventListener('click', (e) =>
      (navigator.clipboard ? navigator.clipboard.writeText(e.currentTarget.dataset.copy) : Promise.reject()).then(() => toast('Copiado'), () => toast('Seleccioná el texto y copialo', true)),
    );
    $('[data-domain]', box).addEventListener('click', () =>
      openModal(
        `Dominio propio · ${c.name}`,
        formHtml([{ name: 'domain', label: 'Dominio (vacío = sin dominio propio)', full: true, attrs: 'placeholder="reservas.suagencia.com.ar"' }], { domain: c.domain || '' }) +
          '<p class="muted">Primero, quien maneja el dominio (en NIC.ar si es .com.ar, o donde lo haya comprado) agrega un registro <b>CNAME</b> que apunte a la dirección de Floty. Después se carga acá y en Render (Settings → Custom Domains). Puede tardar hasta 24 horas en funcionar.</p>',
        async (f) => {
          await run(() => PUT(`/platform/companies/${c.id}/domain`, { domain: f.domain }), 'Dominio guardado');
          route();
        },
      ),
    );
  });

  $('[data-new]', view).addEventListener('click', () =>
    openModal(
      'Nueva agencia',
      formHtml(
        [
          { name: 'name', label: 'Nombre de la agencia', required: true, full: true },
          { name: 'country', label: 'País', type: 'select', options: Object.entries(state.settings.country_presets || { AR: { name: 'Argentina' } }).map(([k, p]) => [k, p.name]), required: true },
          { name: 'business_mode', label: 'Tipo de negocio', type: 'select', required: true, options: [['turismo', 'Alquiler turístico'], ['choferes', 'Autos para trabajo (choferes de apps)']] },
          { name: 'admin_name', label: 'Nombre del administrador', required: true },
          { name: 'admin_email', label: 'Email del administrador', type: 'email', required: true, full: true },
        ],
        { country: 'AR', business_mode: 'turismo' },
        'Crear agencia',
      ) + '<p class="muted">Se crea vacía, con los datos del país elegido, y con su dirección propia. Te mostramos una contraseña inicial para pasarle al administrador: la cambia en su primer ingreso.</p>',
      async (f) => {
        const r = await POST('/platform/companies', f);
        // La contraseña se muestra una sola vez: no queda guardada en ningún lado.
        setTimeout(() => showCredentials('Agencia creada', `<b>${esc(r.company.name)}</b> ya está lista. Pasale estos datos al administrador.`, r.company.address, r.admin.email, r.admin.password));
        route();
      },
    ),
  );
}, 'empresas');

/** Usuario y contraseña inicial de una agencia, con botón para copiar (se muestran una sola vez). */
function showCredentials(title, intro, address, email, password) {
  openModal(
    title,
    `<p>${intro} La contraseña mandala aparte (en persona, por llamada o en otro mensaje).</p>
     <dl class="info"><dt>Dirección</dt><dd data-notr>${esc(address || location.origin)}</dd><dt>Usuario</dt><dd data-notr><b>${esc(email)}</b></dd>
       <dt>Contraseña inicial</dt><dd data-notr><code style="font-size:18px;letter-spacing:.06em">${esc(password)}</code> <button type="button" class="btn small" data-copy-pw>Copiar</button></dd></dl>
     <p class="muted">No tiene letras que se confundan (como I y l, u O y 0). Esta contraseña no se vuelve a mostrar: al entrar, la app le pide elegir una propia.</p>
     <div class="actions"><button class="btn primary" data-close>Listo</button></div>`,
  );
  $('#modal [data-copy-pw]').addEventListener('click', () =>
    (navigator.clipboard ? navigator.clipboard.writeText(password) : Promise.reject()).then(() => toast('Contraseña copiada'), () => toast('Seleccioná la contraseña y copiala', true)),
  );
}

/** Logo de una agencia: se achica a 256 px en el navegador y se guarda como imagen dentro de su configuración. */
async function logoDataUrl(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 256 / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale);
  c.height = Math.round(bmp.height * scale);
  c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
  // PNG mantiene el fondo transparente de los logos; las fotos van en JPG, que pesa menos.
  return file.type === 'image/png' ? c.toDataURL('image/png') : c.toDataURL('image/jpeg', 0.85);
}

/* ============================================================
   Importar datos de sistemas anteriores (sólo administradores)
   ============================================================ */
const IMPORT_KINDS = [
  { key: 'flota', label: '1 · Flota', hint: 'Placa, marca, modelo, año, categoría, estado, km, vencimientos de seguro e inspección técnica.' },
  { key: 'clientes', label: '2 · Clientes', hint: 'Nombre, documento, email, teléfono, domicilio, licencia, fecha de nacimiento. Para una lista de bloqueados, sumá una columna "Motivo de bloqueo".' },
  { key: 'reservas', label: '3 · Reservas', hint: 'Cliente, fechas y horas de entrega y devolución, placa o categoría, estado, total y seña.' },
];
const IMPORT_ACTION = {
  creado: ['Nuevo', 'b-en_curso'],
  actualizado: ['Actualizado', 'b-confirmada'],
  sin_cambios: ['Sin cambios', 'b-finalizada'],
  omitido: ['Ya existía', 'b-finalizada'],
  error: ['Error', 'b-error'],
};

/** Lee el archivo como texto: las planillas de Google vienen en UTF-8; las de Excel a veces en Windows-1252. */
async function readTextFile(file) {
  const buf = await file.arrayBuffer();
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

on(/^\/importar$/, async (view) => {
  if (!isAdmin()) {
    view.innerHTML = '<div class="card"><p class="muted">Sólo los administradores pueden importar datos.</p></div>';
    return;
  }
  const st = { kind: 'flota', text: '', fileName: '', analysis: null };
  view.innerHTML = `<div class="page-head"><h1>Importar datos</h1></div>
    <div class="card import-intro">
      <p>Pasá acá lo que tenían en el Drive y en el sistema anterior. Conviene seguir este orden: <b>primero la flota, después los clientes y al final las reservas</b> (así cada reserva encuentra su auto y su cliente).</p>
      <details><summary>¿Cómo saco los datos de la planilla?</summary>
        <ul>
          <li><b>Google Drive (Hojas de cálculo):</b> abrí la planilla → <i>Archivo</i> → <i>Descargar</i> → <i>Valores separados por comas (.csv)</i>. Si tiene varias pestañas, descargá cada una.</li>
          <li><b>Excel:</b> <i>Archivo</i> → <i>Guardar como</i> → tipo <i>CSV UTF-8</i>.</li>
          <li><b>Otra página o sistema:</b> buscá un botón "Exportar" / "Descargar Excel". Si no tiene, seleccioná la tabla con el mouse, copiala y pegala abajo.</li>
          <li>También podés <b>copiar las celdas</b> directo de la planilla (incluida la fila de títulos) y pegarlas en el cuadro de texto.</li>
        </ul>
      </details>
      <p class="muted">Los datos se procesan en este sistema y no se envían a ningún otro lado. El archivo no se guarda: sólo los registros importados. Después de importar, borrá el archivo descargado de tu computadora y dejá de compartir la planilla vieja.</p>
    </div>
    <div class="seg import-kinds">${IMPORT_KINDS.map((k) => `<button type="button" class="btn${k.key === st.kind ? ' primary' : ''}" data-kind="${k.key}">${k.label}</button>`).join('')}</div>
    <div class="card">
      <p class="muted" id="imp-hint"></p>
      <div class="form-grid">
        <label class="full">Archivo CSV<input type="file" id="imp-file" accept=".csv,.tsv,.txt,text/csv,text/plain"></label>
        <label class="full">…o pegá acá las celdas copiadas<textarea id="imp-paste" rows="5" placeholder="Copiá de la planilla las columnas con sus títulos y pegalas acá"></textarea></label>
      </div>
      <div class="actions" style="margin-top:14px"><button class="btn primary" id="imp-analyze" type="button">Leer datos</button></div>
    </div>
    <div id="imp-step2"></div>
    <div id="imp-report"></div>`;

  const setKind = (kind) => {
    st.kind = kind;
    st.analysis = null;
    $$('[data-kind]', view).forEach((b) => b.classList.toggle('primary', b.dataset.kind === kind));
    $('#imp-hint').textContent = `Columnas que se reconocen: ${IMPORT_KINDS.find((k) => k.key === kind).hint} Las columnas pueden tener otros nombres: después podés corregir cuál es cuál.`;
    $('#imp-step2').innerHTML = '';
    $('#imp-report').innerHTML = '';
  };
  $$('[data-kind]', view).forEach((b) => b.addEventListener('click', () => setKind(b.dataset.kind)));
  setKind(st.kind);

  $('#imp-analyze').addEventListener('click', async () => {
    const file = $('#imp-file').files[0];
    const pasted = $('#imp-paste').value;
    try {
      if (file) {
        if (/\.(xlsx?|ods|numbers)$/i.test(file.name)) throw new Error('Ese archivo es de Excel/Hojas de cálculo: guardalo como CSV (ver "¿Cómo saco los datos?") o copiá y pegá las celdas.');
        if (file.size > 5 * 1024 * 1024) throw new Error('El archivo pesa más de 5 MB: dividilo en partes.');
        st.text = await readTextFile(file);
        st.fileName = file.name;
      } else if (pasted.trim()) {
        st.text = pasted;
        st.fileName = 'datos pegados';
      } else throw new Error('Elegí un archivo o pegá los datos');
      st.analysis = await POST('/import/analyze', { kind: st.kind, text: st.text });
      renderMapping();
    } catch (e) {
      toast(e.message, true);
    }
  });

  function renderMapping() {
    const a = st.analysis;
    const opt = (sel) => `<option value="">— no está —</option>${a.headers.map((h, i) => `<option value="${i}"${sel === i ? ' selected' : ''}>${esc(h)}</option>`).join('')}`;
    const needsCategory = st.kind !== 'clientes';
    $('#imp-step2').innerHTML = `<div class="card" style="margin-top:16px">
      <h2>¿Qué es cada columna?</h2>
      <p class="muted">${esc(st.fileName)} · ${plural(a.total_rows, 'fila', 'filas')}. Revisá lo que reconoció el sistema y corregí lo que haga falta.</p>
      <div class="form-grid">${a.fields
        .filter((f) => f.key !== 'panapass_number' || panapassOn())
        .map((f) => `<label>${esc(f.label)}${f.required ? ' *' : ''}<select data-map="${f.key}">${opt(a.mapping[f.key])}</select></label>`)
        .join('')}</div>
      <h3 style="margin-top:18px">Primeras filas</h3>
      <div class="table-wrap table-scroll"><table><thead><tr>${a.headers.map((h) => `<th>${esc(h)}</th>`).join('')}</tr></thead><tbody>${a.preview
        .map((r) => `<tr>${a.headers.map((_, i) => `<td class="nowrap">${esc(r[i] || '')}</td>`).join('')}</tr>`)
        .join('')}</tbody></table></div>
      <div class="form-grid" style="margin-top:18px">
        ${
          st.kind === 'reservas'
            ? ''
            : `<label>Si ya estaba cargado<select id="imp-mode"><option value="completar">Completar sólo los datos que faltan</option><option value="reemplazar">Reemplazar con los datos del archivo</option><option value="omitir">No tocarlo</option></select></label>`
        }
        ${
          needsCategory
            ? `<label>Categoría por defecto (si falta o no se reconoce)<select id="imp-cat"><option value="">— ninguna —</option>${(state.categories || [])
                .map((c) => `<option value="${c.id}">${esc(c.code)} · ${esc(c.name)}</option>`)
                .join('')}</select></label>`
            : ''
        }
        <label class="check full"><input type="checkbox" id="imp-extra" checked> Guardar las columnas que no tienen lugar en "Observaciones" (para no perder nada)</label>
      </div>
      <p class="muted">${
        st.kind === 'reservas'
          ? 'Las reservas que ya se importaron antes (mismo número, o mismo cliente y fechas) se saltean, así que podés volver a importar el archivo sin duplicar. Los clientes que no estén cargados se crean.'
          : 'Los registros repetidos se detectan solos (clientes por documento, email o teléfono; autos por placa), así que podés volver a importar sin duplicar.'
      }</p>
      <div class="actions" style="margin-top:14px"><button class="btn" id="imp-test" type="button">Probar (no guarda nada)</button><button class="btn primary" id="imp-run" type="button">Importar</button></div>
    </div>`;
    $('#imp-test').addEventListener('click', () => run(true));
    $('#imp-run').addEventListener('click', () => run(false));
  }

  async function run(dryRun) {
    const mapping = {};
    $$('[data-map]', view).forEach((s) => {
      if (s.value !== '') mapping[s.dataset.map] = Number(s.value);
    });
    const options = {
      dry_run: dryRun,
      mode: $('#imp-mode') ? $('#imp-mode').value : undefined,
      default_category_id: $('#imp-cat') ? $('#imp-cat').value || null : null,
      keep_extra: $('#imp-extra').checked,
    };
    if (!dryRun && !(await confirmModal({ title: 'Importar los datos', text: `Se cargan ${plural(st.analysis.total_rows, 'fila', 'filas')} de ${IMPORT_KINDS.find((k) => k.key === st.kind).label.slice(4)}. Revisá antes la prueba: lo que se importa no se deshace solo.`, ok: 'Importar', danger: true }))) return;
    const buttons = $$('#imp-test, #imp-run', view);
    buttons.forEach((b) => (b.disabled = true));
    try {
      const r = await POST('/import/run', { kind: st.kind, text: st.text, mapping, options });
      renderReport(r);
      if (!dryRun) {
        toast('Importación terminada');
        $('#imp-file').value = '';
        $('#imp-paste').value = '';
      }
    } catch (e) {
      toast(e.message, true);
    } finally {
      buttons.forEach((b) => (b.disabled = false));
    }
  }

  function renderReport(r) {
    const c = r.counts;
    const pill = (n, label, cls) => `<div class="imp-count ${cls}"><b>${n}</b><span>${label}</span></div>`;
    const issues = r.rows.filter((x) => x.action === 'error' || x.messages.length);
    const rowHtml = (x) => {
      const [label, cls] = IMPORT_ACTION[x.action] || [x.action, ''];
      return `<tr><td class="nowrap">Fila ${x.line}</td><td><span class="badge ${cls}">${label}</span></td><td>${esc(x.label)}</td><td><small>${x.messages.map(esc).join('<br>')}</small></td></tr>`;
    };
    $('#imp-report').innerHTML = `<div class="card" style="margin-top:16px">
      <h2>${r.dry_run ? 'Prueba: así quedaría (todavía no se guardó nada)' : 'Resultado de la importación'}</h2>
      <div class="imp-counts">${pill(c.creado, r.dry_run ? 'se crearían' : 'nuevos', 'ok')}${pill(c.actualizado, r.dry_run ? 'se actualizarían' : 'actualizados', 'info')}${pill(c.omitido + c.sin_cambios, 'ya estaban', '')}${pill(c.error, 'con error', c.error ? 'bad' : '')}${pill(r.warnings, 'avisos', r.warnings ? 'warn' : '')}</div>
      ${
        r.dry_run
          ? `<p class="muted">${c.error ? 'Las filas con error no se van a importar: corregilas en la planilla y volvé a leer el archivo, o importá igual y cargalas a mano.' : 'Si está todo bien, tocá <b>Importar</b>.'}</p>`
          : `<p class="muted">Quedó registrado en la actividad de Usuarios. ${st.kind === 'reservas' ? 'Las reservas importadas dicen "importado" como origen.' : ''}</p>`
      }
      ${
        issues.length
          ? `<h3>Filas para revisar (${issues.length})</h3><div class="table-wrap table-scroll"><table><thead><tr><th>Fila</th><th>Resultado</th><th>Registro</th><th>Detalle</th></tr></thead><tbody>${issues.map(rowHtml).join('')}</tbody></table></div>`
          : '<p>Ninguna fila tiene avisos.</p>'
      }
      <details style="margin-top:12px"><summary>Ver todas las filas (${r.rows.length})</summary><div class="table-wrap table-scroll"><table><tbody>${r.rows.map(rowHtml).join('')}</tbody></table></div></details>
    </div>`;
    $('#imp-report').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}, 'importar');

/* ============================================================
   Link de reservas (y el chat para pegar en la página web de la agencia)
   ============================================================ */
function loadChatScript() {
  if (window.RentChat) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = '/chat.js';
    sc.setAttribute('data-manual', '1');
    sc.onload = resolve;
    sc.onerror = () => reject(new Error('No se pudo cargar el asistente'));
    document.head.append(sc);
  });
}

on(/^\/asistente$/, async (view) => {
  if (!isAdmin()) {
    view.innerHTML = '<div class="card"><p class="muted">Sólo los administradores configuran el link de reservas.</p></div>';
    return;
  }
  const s = await GET('/settings');
  // En una instalación con varias empresas, el link y el código llevan la empresa (salvo la principal).
  const co = state.user.company;
  const empresa = co && !co.principal ? co.slug : '';
  const link = clientLink('reservar');
  const share = `https://wa.me/?text=${encodeURIComponent(`${L('Reservá tu auto acá', 'Book your car here')}: ${link}`)}`;
  const snippet = `<script src="${location.origin}/chat.js"${empresa ? ` data-empresa="${empresa}"` : ''} async></script>`;
  const copy = (text) =>
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast('Copiado'), () => toast('Seleccioná el texto y copialo', true));
  view.innerHTML = `<div class="page-head"><h1>Link de reservas</h1></div>
    <div class="grid cols-2">
      <div class="card">
        <h2>Tu link</h2>
        <p class="muted">Es opcional: sirve si tu agencia no tiene reservas por internet. Si ya tenés tu página o tu link de reservas, dejalo apagado y conectá tu página en <a href="#/cotizador">Página web: formulario</a>.</p>
        <p class="muted">Ponelo en la biografía de Instagram y mandalo por WhatsApp. El cliente elige las fechas, ve los autos libres con su precio y pide la reserva. Te aparece en Hoy, en "Para confirmar".</p>
        <input id="link-url" readonly value="${esc(link)}" data-notr/>
        <div class="actions" style="margin-top:10px">
          <button class="btn primary" type="button" id="copy-link">Copiar el link</button>
          <a class="btn" href="${esc(link)}" target="_blank" rel="noopener">Abrir</a>
          <a class="btn" href="${esc(share)}" target="_blank" rel="noopener">${WA_ICON}Compartir por WhatsApp</a>
        </div>
        ${s.chat_enabled === '1' ? '' : '<p class="notice warn" style="margin-top:12px">El link está apagado: activalo abajo y guardá.</p>'}
      </div>
      <div class="card">
        <h2>Lo que ve el cliente</h2>
        <form id="chat-form" class="form-grid">
          <label class="check full"><input type="checkbox" name="chat_enabled" ${s.chat_enabled === '1' ? 'checked' : ''}/> Link de reservas activado</label>
          <label class="full">Mensaje de bienvenida<input name="chat_welcome" maxlength="300" placeholder="¡Hola! Elegí las fechas y te mostramos los autos libres." value="${esc(s.chat_welcome || '')}"/></label>
          <label class="full">WhatsApp de la agencia (con código de país, ej. 5492901123456)<input name="chat_whatsapp" maxlength="30" value="${esc(s.chat_whatsapp || '')}"/></label>
          <label class="full">Link de pago de la reserva (el de tu banco o pasarela; vacío = todavía no tenés)<input name="payment_link_url" type="url" maxlength="300" placeholder="https://" value="${esc(s.payment_link_url || '')}"/></label>
          <label class="full">Link de pago de la garantía<input name="deposit_link_url" type="url" maxlength="300" placeholder="https://" value="${esc(s.deposit_link_url || '')}"/></label>
          <label class="check full"><input type="checkbox" name="express_requires_payment" ${s.express_requires_payment === '1' ? 'checked' : ''}/> Entrega express sólo con la reserva paga</label>
          <label class="check full"><input type="checkbox" name="chat_hotel" ${s.chat_hotel === '1' ? 'checked' : ''}/> Ofrecer la entrega en hotel (con menos de 24 hs es express)</label>
          ${proOn() ? `<label class="check full"><input type="checkbox" name="chat_home" ${s.chat_home === '1' ? 'checked' : ''}/> Llamarla "Entrega a domicilio (hotel, oficina o residencia)" y ofrecerla también en la devolución</label>
          <label class="full">Lugares que salen primero (códigos separados por coma, por ejemplo TRA, VLU). El primero es la oficina de donde sale el auto a domicilio<input name="chat_places_first" maxlength="200" value="${esc(s.chat_places_first || '')}"/></label>` : ''}
          <label class="check full"><input type="checkbox" name="chat_confirm_wa" ${s.chat_confirm_wa === '1' ? 'checked' : ''}/> Al terminar el pedido, el cliente confirma por WhatsApp (no se le pide la tarjeta)</label>
          <label class="full">Preguntas frecuentes (una por línea: Pregunta | Respuesta)<textarea name="chat_faq" rows="7">${esc(s.chat_faq || s.chat_faq_default || '')}</textarea></label>
          <div class="actions full"><button class="btn primary" type="submit">Guardar</button></div>
        </form>
      </div>
    </div>
    <details class="card" id="chat-web" style="margin-top:16px">
      <summary>Si tenés página web: un chat de reservas para pegar en ella</summary>
      <p class="muted">Hace lo mismo que el link, pero adentro de tu página. Quien administra la página tiene que pegar esta línea antes de <code>&lt;/body&gt;</code>:</p>
      <pre class="snippet">${esc(snippet)}</pre>
      <div class="actions"><button class="btn" type="button" id="copy-snippet">Copiar</button></div>
      <p class="muted">La dirección de la página tiene que estar en <a href="#/cotizador">Cotizador web → sitios autorizados</a>. Opcional: <code>data-color="#0a7"</code> cambia el color del botón.</p>
      <h3>Vista previa</h3>
      <p class="muted">Las reservas que pidas acá entran de verdad como pendientes.</p>
      <div id="chat-preview"></div>
    </details>`;
  $('#copy-link', view).addEventListener('click', () => copy(link));
  $('#copy-snippet', view).addEventListener('click', () => copy(snippet));
  const details = $('#chat-web', view);
  const preview = async () => {
    const box = $('#chat-preview', view);
    if (!details.open) return;
    box.replaceChildren();
    if (s.chat_enabled !== '1') {
      box.innerHTML = '<p class="muted">Activá el link de reservas y guardá para verlo.</p>';
      return;
    }
    try {
      await loadChatScript();
      const host = document.createElement('div');
      box.append(host);
      window.RentChat.mount(host, { base: '' });
    } catch (e) {
      box.innerHTML = `<p class="error">${esc(e.message)}</p>`;
    }
  };
  details.addEventListener('toggle', preview);
  $('#chat-form', view).addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = formData(e.target);
    f.chat_enabled = f.chat_enabled ? '1' : '0';
    f.express_requires_payment = f.express_requires_payment ? '1' : '0';
    f.chat_hotel = f.chat_hotel ? '1' : '0';
    if (e.target.chat_home) f.chat_home = f.chat_home ? '1' : '0';
    f.chat_confirm_wa = f.chat_confirm_wa ? '1' : '0';
    await run(() => PUT('/settings', f), 'Link de reservas guardado');
    route(); // vuelve a dibujar la pantalla (el aviso de apagado y la vista previa)
  });
}, 'asistente');

/* ============================================================
   Páginas públicas (sin usuario): el link de reservas y la hoja "Cómo funciona"
   ============================================================ */
function publicPage(html) {
  document.body.classList.add('public-mode');
  const page = document.createElement('main');
  page.className = 'pub';
  page.innerHTML = html;
  page.appendChild(languageSwitch());
  document.body.appendChild(page);
  return page;
}

/** /reservar[?empresa=slug]: la página que la agencia pone en Instagram y manda por WhatsApp. */
async function bookingPage() {
  const empresa = new URLSearchParams(location.search).get('empresa');
  const call = async (method, p, body) => {
    const res = await fetch(`/api/public/chat${p}${empresa ? `?empresa=${encodeURIComponent(empresa)}` : ''}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
    return data;
  };
  let cfg;
  try {
    cfg = await call('GET', '/config');
  } catch {
    publicPage('<div class="card pub-done"><h1>Reservas</h1><p class="muted">Este link de reservas no está disponible por ahora.</p></div>');
    return;
  }
  Object.assign(state.settings, { currency: cfg.currency, locale: cfg.locale });
  document.title = `${cfg.company} · ${L('Reservas', 'Bookings')}`;
  // Vuelve del link de pago del banco (?pago=ok o ?pago=no): se le dice cómo salió, no se le muestra el formulario.
  const paid = new URLSearchParams(location.search).get('pago');
  if (paid) {
    const wa = cfg.whatsapp ? `<a class="btn ok big" href="https://wa.me/${esc(cfg.whatsapp)}" target="_blank" rel="noopener">${WA_ICON}${L('Escribirle a la agencia', 'Message the agency')}</a>` : '';
    publicPage(
      paid === 'ok'
        ? `<div class="card pub-done"><div class="pub-ok" aria-hidden="true">✓</div>
            <h1>${L('¡Gracias! Recibimos tu pago', 'Thank you! We received your payment')}</h1>
            <p class="muted">${L(`Apenas el banco lo confirma, tu reserva queda confirmada. ${esc(cfg.company)} te avisa por WhatsApp.`, `As soon as the bank confirms it, your booking is confirmed. ${esc(cfg.company)} will message you on WhatsApp.`)}</p>${wa}</div>`
        : `<div class="card pub-done"><h1>${L('El pago no se completó', 'The payment was not completed')}</h1>
            <p class="muted">${L('Podés intentarlo de nuevo con el mismo link de pago. Si te parece que se cobró igual, escribinos y lo revisamos.', 'You can try again with the same payment link. If you think you were charged anyway, message us and we will check.')}</p>${wa}</div>`,
    );
    return;
  }
  const t = new Date();
  let from = new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1, 10, 0);
  let to = addDays(from, 3);
  // Se puede entrar con lo ya elegido: así la página de la agencia, otro cotizador o un aviso mandan directo acá.
  // ?desde=AAAA-MM-DD&dias=3, o con horas y lugares: &hora=HH:MM&hasta=AAAA-MM-DD&hora_hasta=HH:MM&retiro=CODIGO&devolucion=CODIGO
  const wanted = new URLSearchParams(location.search);
  const at = (day, hour) => (/^\d{4}-\d{2}-\d{2}$/.test(wanted.get(day) || '') ? new Date(`${wanted.get(day)}T${/^([01]\d|2[0-3]):[0-5]\d$/.test(wanted.get(hour) || '') ? wanted.get(hour) : '10:00'}`) : null);
  const start = at('desde', 'hora');
  if (start && !Number.isNaN(start.getTime()) && start >= new Date(t.getFullYear(), t.getMonth(), t.getDate())) {
    from = start;
    const end = at('hasta', 'hora_hasta');
    to = end && end > from && end - from <= 90 * 86400000 ? end : addDays(from, Math.min(90, Math.max(1, Number(wanted.get('dias')) || 3)));
  }
  const picked = new Set();
  let options = [];
  let pick = null;
  const QUICK = [
    [1, '1 día'],
    [3, '3 días'],
    [7, '1 semana'],
  ];
  // Ajuste chat_home: la entrega es a domicilio (no sólo hotel) y se elige en el retiro y en la devolución.
  const home = Boolean(cfg.hotel && cfg.hotel.home);
  const hotelOption = home ? L('Entrega a domicilio (hotel, oficina o residencia)', 'Home delivery (hotel, office or residence)') : L('Hotel (te lo llevamos)', 'Hotel (we bring it to you)');
  // Zonas con precio propio (recargos con "lugar en el link"); el precio puede cambiar según el auto elegido.
  const zones = [...new Set(((cfg.hotel && cfg.hotel.zones) || []).map((z) => z.zone))];
  const hotelFee = (zone = '', cat = '') => {
    const prices = zone ? cfg.hotel.zones.filter((z) => z.zone === zone && (!cat || !z.categories.length || z.categories.includes(cat.toUpperCase()))).map((z) => z.price) : [cfg.hotel.fee];
    const [min, max] = [Math.min(...prices), Math.max(...prices)];
    if (!max) return L('Sin costo extra.', 'No extra cost.');
    const cost = min === max ? `<b>${money(min)}</b>` : L(`<b>${money(min)}</b> a <b>${money(max)}</b> según el auto`, `<b>${money(min)}</b> to <b>${money(max)}</b> depending on the car`);
    return L(`La entrega ${home ? 'a domicilio' : 'en hotel'} tiene un costo extra de ${cost}. Ya está sumado al precio.`, `${home ? 'Home' : 'Hotel'} delivery has an extra cost of ${cost}. It is already included in the price.`);
  };
  const placeSelect = (name, label) =>
    `<label class="qr-field">${label}<select name="${name}">${cfg.branches.map((b) => `<option value="${esc(b.code)}">${esc(b.name)}</option>`).join('')}${cfg.hotel && (home || name === 'branch') ? `<option value="__hotel">${hotelOption}</option>` : ''}</select></label>`;
  const extraPrice = (x) => `${money(x.price)}${x.charge_type === 'fijo' ? '' : ` ${L('por día', 'per day')}`}`;
  const page = publicPage(`
    <header class="pub-head quoter-head"><h1>${pubLogo(cfg) || esc(cfg.company)}</h1><p>${esc(cfg.welcome)}</p></header>
    <form class="qr quoter" id="bk" novalidate>
      <section class="quoter-step">
        <h2><span>1</span>${L('¿Cuándo y dónde?', 'When and where?')}</h2>
        <div class="qr-dates">
          <label class="qr-field">${L('Retiro', 'Pick-up')}<input type="datetime-local" name="from" required></label>
          <label class="qr-field">${L('Devolución', 'Return')}<input type="datetime-local" name="to" required></label>
        </div>
        ${cfg.after_hours ? `<p class="field-warn hidden" id="bk-late">${ICON.alert}${L(`Retirar o devolver el auto de ${cfg.after_hours.from} a ${cfg.after_hours.to} tiene un recargo de ${money(cfg.after_hours.fee)} por fuera de hora (se cobra una sola vez). Ya está sumado al precio.`, `Picking up or returning between ${cfg.after_hours.from} and ${cfg.after_hours.to} has a ${money(cfg.after_hours.fee)} after-hours surcharge (charged once). It is already included in the price.`)}</p>` : ''}
        <div class="chips">${QUICK.map(([n, label]) => `<button type="button" class="chip" data-days="${n}">${label}</button>`).join('')}</div>
        ${cfg.branches.length > 1 || cfg.hotel ? `<div class="qr-dates" style="margin-top:8px">${placeSelect('branch', L('Lugar de retiro', 'Pick-up place'))}${placeSelect('return_branch', L('Lugar de devolución', 'Return place'))}</div>` : ''}
        ${cfg.hotel ? `<div class="qr-hotel hidden" id="bk-hotel">
          ${cfg.hotel.fee || zones.length ? `<p class="hotel-fee">${ICON.money}<span id="bk-hotel-fee">${hotelFee()}</span></p>` : ''}
          ${zones.length ? `<label class="qr-field">${L('¿A qué zona?', 'Which area?')}<select name="h_zone"><option value="">${L('En la ciudad', 'In the city')}</option>${zones.map((z) => `<option value="${esc(z)}">${esc(z)}</option>`).join('')}</select></label>` : ''}
          <p class="muted">${home ? L('Contanos a dónde te llevamos el auto o dónde lo pasamos a buscar.', 'Tell us where to bring the car or where to collect it.') : L('Contanos en qué hotel estás para llevarte el auto.', 'Tell us which hotel you are staying at so we can bring the car.')}</p>
          <div class="qr-hotel-grid">${hotelInputs({}, 'qr-field', home ? HOME_LABELS() : {})}</div>
          ${home ? '' : `<label class="check"><input type="checkbox" name="h_return" checked/> ${L('Devuelvo el auto en el mismo hotel', 'I will return the car at the same hotel')}</label>`}
        </div>` : ''}
        <p class="field-warn hidden" id="bk-express">${ICON.alert}${L('Reserva express: falta menos de 24 hs y no retirás en la oficina. Para confirmarla hay que pagar el total y subir tus datos y la foto de tu licencia.', 'Express booking: pick-up is in less than 24 hours and not at the office. To confirm it you must pay the total and upload your details and a photo of your license.')}</p>
      </section>
      <section class="quoter-step">
        <h2><span>2</span>${L('Elegí el auto', 'Choose your car')}</h2>
        <div class="cars" id="bk-cars" aria-live="polite"><div class="car-skeleton"></div><div class="car-skeleton"></div></div>
      </section>
      ${
        cfg.extras.length
          ? `<section class="quoter-step">
        <h2><span>3</span>${L('Sumá lo que necesites', 'Add what you need')} <small class="muted">${L('opcional', 'optional')}</small></h2>
        <div class="quoter-extras">${cfg.extras
          .map(
            (x) => `<label class="quoter-extra" data-cats="${esc(x.categories.join(','))}"><input type="checkbox" value="${esc(x.code)}" data-extra data-kind="${esc(x.kind)}"${/conductor|driver/i.test(x.name) ? ' data-driver' : ''}><span>${esc(x.name)}</span><small>${extraPrice(x)}</small></label>`,
          )
          .join('')}</div>
        <p id="bk-extras-note" class="muted" hidden style="margin-top:10px">${L('Elegí un auto para ver sus coberturas y adicionales.', 'Choose a car to see its coverages and add-ons.')}</p>
        <p id="bk-driver" class="muted" hidden style="margin-top:10px">${L('Cuando confirmemos tu reserva te pedimos por WhatsApp los datos del conductor adicional.', 'Once we confirm your booking we will ask you on WhatsApp for the additional driver details.')}</p>
      </section>`
          : ''
      }
      <section class="quoter-step">
        <h2><span>${cfg.extras.length ? 4 : 3}</span>${L('Tus datos', 'Your details')}</h2>
        <div style="display:flex;flex-direction:column;gap:8px">
          <label class="qr-field">${L('Nombre y apellido', 'Full name')}<input name="name" autocomplete="name" maxlength="120" required></label>
          <label class="qr-field">${L('WhatsApp (con código de país)', 'WhatsApp (with country code)')}<input name="phone" type="tel" inputmode="tel" autocomplete="tel" maxlength="40" placeholder="${esc(cfg.phone_hint)}" required></label>
          ${cfg.hide_email ? '' : `<label class="qr-field">${L('Email', 'Email')}<input name="email" type="email" autocomplete="email" maxlength="160"></label>`}
          <label class="qr-field">${L('Documento o pasaporte N°', 'ID or passport number')}<input name="doc_number" maxlength="40" required></label>
          <label class="qr-field">${L('Fecha de nacimiento', 'Date of birth')}<input name="birth_date" type="date" autocomplete="bday" required></label>
          ${cfg.young_driver ? `<p class="muted" style="margin:0;font-size:13px">${(() => {
            // Acá todavía no hay auto elegido: sólo se nombra el seguro si vale para todos.
            const ins = bestInsurance(cfg.extras.filter((x) => x.kind === 'seguro' && !x.categories.length));
            const y = cfg.young_driver;
            const pays = y.fee ? L(`se suma un recargo de ${money(y.fee)}`, `a ${money(y.fee)} surcharge applies`) : L('el alquiler tiene una tarifa propia', 'the rental has its own rate');
            return L(`Si tenés menos de ${y.age} años ${pays}${ins ? ` y es obligatorio llevar el seguro ${esc(ins.name)}` : ' y es obligatorio llevar la cobertura completa'}. El alquiler mínimo es de 2 días.`, `If you are under ${y.age}, ${pays}${ins ? ` and the ${esc(ins.name)} insurance is mandatory` : ' and full coverage is mandatory'}. Minimum rental is 2 days.`);
          })()}</p>` : ''}
          <label class="qr-field">${L('Domicilio', 'Home address')}<input name="address" autocomplete="street-address" maxlength="200" required></label>
          <label class="qr-field">${L('Licencia de conducir N°', 'Driver license number')}<input name="license_number" maxlength="40"></label>
          <label class="qr-field">${L('Vencimiento de la licencia', 'License expiry date')}<input name="license_expiry" type="date" required></label>
          <label class="trap" aria-hidden="true">No completar<input name="_gotcha" tabindex="-1" autocomplete="off"></label>
        </div>
      </section>
      ${
        cfg.pay_gateway
          ? `<section class="quoter-step">
        <h2><span>${cfg.extras.length ? 5 : 4}</span>${L('¿Cómo querés pagar?', 'How do you want to pay?')}</h2>
        <div class="quoter-extras">
          <label class="quoter-extra"><input type="radio" name="pay" value="tarjeta" checked><span>${L('Con tarjeta, ahora', 'By card, now')}<br><small class="muted" style="white-space:normal">${L('Pagás en la página del banco y tu reserva queda confirmada.', 'You pay on the bank page and your booking is confirmed.')}</small></span></label>
          <label class="quoter-extra"><input type="radio" name="pay" value="despues"><span>${L('En efectivo o por transferencia', 'Cash or bank transfer')}<br><small class="muted" style="white-space:normal">${L('Dejás el pedido y la agencia te lo confirma por WhatsApp.', 'You leave the request and the agency confirms it by WhatsApp.')}</small></span></label>
        </div>
      </section>`
          : ''
      }
      <div class="qr-total">
        <div class="sum"><span class="muted" id="bk-what">${L('Elegí un auto', 'Choose a car')}</span><b id="bk-sum"></b></div>
        <button class="btn primary big" type="submit" id="bk-submit">${cfg.pay_gateway ? L('Pagar y confirmar', 'Pay and confirm') : L('Pedir la reserva', 'Request booking')}</button>
        ${cfg.whatsapp ? `<a class="btn wa big" href="https://wa.me/${esc(cfg.whatsapp)}?text=${encodeURIComponent(L('Hola, tengo una consulta sobre una reserva.', 'Hi, I have a question about a booking.'))}" target="_blank" rel="noopener">${WA_ICON}${L('Consultar o pagar por transferencia', 'Ask or pay by bank transfer')}</a>` : ''}
        ${cfg.whatsapp && cfg.amex_by_whatsapp ? `<a class="btn wa big" href="https://wa.me/${esc(cfg.whatsapp)}?text=${encodeURIComponent(L('Hola, quiero pagar una reserva con American Express.', 'Hi, I would like to pay for a booking with American Express.'))}" target="_blank" rel="noopener">${WA_ICON}${L('Pagar con American Express', 'Pay with American Express')}</a>` : ''}
        <small class="muted" id="bk-pay-note">${cfg.pay_gateway ? L('Pagás en la página segura del banco. Al pagar, tu reserva queda confirmada.', 'You pay on the bank’s secure page. Once paid, your booking is confirmed.') : L('No pagás nada ahora. La agencia te confirma por WhatsApp.', 'You pay nothing now. The agency confirms by WhatsApp.')}</small>
      </div>
    </form>
    ${
      cfg.faq.length
        ? `<section class="pub-faq"><h2>Preguntas frecuentes</h2>${cfg.faq.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('')}</section>`
        : ''
    }`);
  const form = $('#bk', page);
  // Lugares que vienen en la dirección, por código de sucursal. Uno que no existe se ignora.
  for (const [param, field] of [['retiro', 'branch'], ['devolucion', 'return_branch']]) {
    const opt = form[field] && [...form[field].options].find((o) => o.value.toUpperCase() === (wanted.get(param) || '').toUpperCase());
    if (opt) form[field].value = opt.value;
  }
  // Con el banco conectado el cliente elige: con tarjeta paga ahora y la reserva se confirma al pagar; si no, deja el pedido.
  const wantCard = () => Boolean(cfg.pay_gateway && form.pay && form.pay.value === 'tarjeta');
  const payNote = () => (wantCard() ? L('Pagás en la página segura del banco. Al pagar, tu reserva queda confirmada.', 'You pay on the bank’s secure page. Once paid, your booking is confirmed.') : L('No pagás nada ahora. La agencia te confirma por WhatsApp.', 'You pay nothing now. The agency confirms by WhatsApp.'));
  form.addEventListener('change', (e) => {
    if (e.target.name !== 'pay') return;
    $('#bk-submit', form).textContent = wantCard() ? L('Pagar y confirmar', 'Pay and confirm') : L('Pedir la reserva', 'Request booking');
    $('#bk-pay-note', form).textContent = payNote();
  });
  const days = () => Math.max(1, Math.round((to - from) / 86400000));
  const inHotel = () => Boolean(form.branch && form.branch.value === '__hotel');
  const backHotel = () => (home ? form.return_branch.value === '__hotel' : inHotel() && form.h_return.checked);
  const anyHotel = () => inHotel() || backHotel();
  const paintFee = () => {
    const el = $('#bk-hotel-fee', form);
    if (el) el.innerHTML = hotelFee(form.h_zone && form.h_zone.value, pick || '');
  };
  // Con hotel el auto sale de la oficina (lo decide el servidor); si lo devuelve en el hotel, vuelve a la misma.
  const places = () => ({
    pickup_branch: inHotel() ? undefined : form.branch ? form.branch.value : cfg.branches[0] && cfg.branches[0].code,
    return_branch: backHotel() || !form.return_branch ? undefined : form.return_branch.value,
  });
  const set = () => {
    if (cfg.hotel) $('#bk-hotel', form).classList.toggle('hidden', !anyHotel());
    paintFee();
    $('#bk-express', form).classList.toggle('hidden', !((inHotel() || cfg.express_places.includes(places().pickup_branch)) && localISO(from) < cfg.express_before));
    form.from.value = localISO(from);
    form.to.value = localISO(to);
    form.from.min = localISO(new Date(t.getFullYear(), t.getMonth(), t.getDate()));
    const lateAt = (d) => localISO(d).slice(11, 16) >= cfg.after_hours.from && localISO(d).slice(11, 16) <= cfg.after_hours.to;
    if (cfg.after_hours) $('#bk-late', form).classList.toggle('hidden', !(lateAt(from) || lateAt(to)));
    $$('.chip', form).forEach((c) => c.classList.toggle('on', Number(c.dataset.days) === Math.round((to - from) / 86400000)));
  };
  const dayWord = (n) => (n === 1 ? L('día', 'day') : L('días', 'days'));
  // Conductor menor según la fecha de nacimiento: el servidor ya manda el precio con su tarifa o su recargo.
  const isYoung = () => isYoungDriver(form.birth_date.value, localISO(from), cfg.young_driver);
  // Conductor menor: el mejor seguro (menor franquicia) queda tildado y no se puede sacar.
  const fitsPick = (x) => !x.categories.length || x.categories.includes(String(pick || '').toUpperCase());
  const youngInsurance = () => {
    const young = isYoung();
    const best = bestInsurance(cfg.extras.filter((x) => x.kind === 'seguro' && fitsPick(x)));
    $$('[data-extra][data-kind=seguro]', form).forEach((x) => {
      if (young && best) x.checked = x.value === best.code;
      x.disabled = Boolean(young && best);
    });
  };
  // Cada adicional se ofrece sólo para las categorías que le cargó la agencia: los de otro auto se ocultan y se destildan.
  // Devuelve si cambió lo elegido (hay que volver a pedir los precios).
  const fitExtras = () => {
    const before = [...picked].sort().join();
    $$('.quoter-extra', form).forEach((l) => {
      l.hidden = Boolean(l.dataset.cats) && !l.dataset.cats.split(',').includes(String(pick || '').toUpperCase());
      if (l.hidden) $('input', l).checked = false;
    });
    youngInsurance();
    const note = $('#bk-extras-note', form);
    if (note) note.hidden = Boolean(pick) || !$('.quoter-extra[hidden]', form);
    const drv = $('#bk-driver', form);
    if (drv) drv.hidden = !$('[data-driver]:checked', form);
    picked.clear();
    $$('[data-extra]:checked', form).forEach((x) => picked.add(x.value));
    return [...picked].sort().join() !== before;
  };
  const summary = () => {
    const o = options.find((x) => x.code === pick);
    const fee = o && isYoung() ? o.young_driver_fee || 0 : 0;
    const youngNote = !o || !isYoung() ? '' : fee ? ` · ${L(`incluye ${money(fee)} por conductor menor de ${cfg.young_driver.age} años`, `includes ${money(fee)} for a driver under ${cfg.young_driver.age}`)}` : ` · ${L(`tarifa para menores de ${cfg.young_driver.age} años`, `rate for drivers under ${cfg.young_driver.age}`)}`;
    const late =
      (o && o.after_hours_fee ? ` · ${L(`incluye ${money(o.after_hours_fee)} por fuera de hora`, `includes ${money(o.after_hours_fee)} after-hours surcharge`)}` : '') +
      (o && o.branch_fee ? ` · ${L(`incluye ${money(o.branch_fee)} por el lugar de entrega`, `includes ${money(o.branch_fee)} location surcharge`)}` : '') +
      (o && o.extra_hours_fee ? ` · ${L(`incluye ${money(o.extra_hours_fee)} por horas adicionales`, `includes ${money(o.extra_hours_fee)} for extra hours`)}` : '');
    $('#bk-what', form).textContent = o ? `${o.name} · ${o.days} ${dayWord(o.days)}${youngNote}${late}` : L('Elegí un auto', 'Choose a car');
    $('#bk-sum', form).textContent = o ? money(o.total) : '';
  };
  const licenseOk = () => {
    form.querySelector('[data-for=license_expiry]')?.remove();
    const v = form.license_expiry.value;
    if (!v || v >= localISO(to).slice(0, 10)) return true;
    const msg = v < localISO(new Date()).slice(0, 10) ? L('Tu licencia está vencida. Para reservar necesitás una licencia vigente.', 'Your license has expired. You need a valid license to book.') : L('Tu licencia vence antes de la devolución. Tiene que estar vigente todo el alquiler.', 'Your license expires before the return date. It must be valid for the whole rental.');
    form.license_expiry.closest('label').insertAdjacentHTML('afterend', `<p class="field-error box" data-for="license_expiry" role="alert">${msg}</p>`);
    return false;
  };
  form.license_expiry.addEventListener('change', licenseOk);
  form.birth_date.addEventListener('change', () => {
    youngInsurance();
    if (isYoung()) {
      const ins = bestInsurance(cfg.extras.filter((x) => x.kind === 'seguro' && fitsPick(x)));
      const y = cfg.young_driver;
      openModal(
        L(`Conductor menor de ${y.age} años`, `Driver under ${y.age}`),
        `<p>${L(`Como tenés menos de ${y.age} años:`, `Because you are under ${y.age}:`)}</p>
         <ul><li>${y.fee ? L(`Se suma un recargo de ${money(y.fee)}.`, `A ${money(y.fee)} surcharge applies.`) : L('El alquiler tiene una tarifa propia: vas a ver el precio actualizado en cada auto.', 'The rental has its own rate: you will see the updated price on each car.')}</li>${ins ? `<li>${L(`Es obligatorio llevar el seguro ${esc(ins.name)}.`, `The ${esc(ins.name)} insurance is mandatory.`)}</li>` : ''}<li>${L('El alquiler mínimo es de 2 días.', 'Minimum rental is 2 days.')}</li></ul>
         <div class="actions"><button class="btn primary" type="button" id="young-ok">${L('Entendido', 'Got it')}</button></div>`,
      );
      $('#young-ok').addEventListener('click', closeModal);
    }
    picked.clear();
    $$('[data-extra]:checked', form).forEach((x) => picked.add(x.value));
    load(); // el precio cambia con el seguro; el resumen suma el recargo
  });
  const paint = () => {
    if (!options.some((o) => o.code === pick)) pick = null;
    fitExtras();
    $('#bk-cars', form).innerHTML = options.length
      ? options
          .map((o) => {
            const info = [o.description, o.seats ? `${o.seats} ${L('asientos', 'seats')}` : ''].filter(Boolean).join(' · ');
            const photo = o.photo ? `<img class="car-photo" alt="" loading="lazy" src="/api/public/chat/photo/${encodeURIComponent(o.code)}?v=${encodeURIComponent(o.photo)}${empresa ? `&empresa=${encodeURIComponent(empresa)}` : ''}">` : '';
            // Auto "de consulta": no se elige ni se paga acá, se conversa con la agencia.
            if (o.inquiry_only) {
              if (!cfg.whatsapp) return '';
              const ask = L(`Hola, quiero consultar por ${o.name} del ${fmtDT(localISO(from))} al ${fmtDT(localISO(to))}.`, `Hi, I'd like to ask about ${o.name} from ${fmtDT(localISO(from))} to ${fmtDT(localISO(to))}.`);
              return `<a class="car" style="text-decoration:none" href="https://wa.me/${esc(cfg.whatsapp)}?text=${encodeURIComponent(ask)}" target="_blank" rel="noopener">
                ${photo}<span class="car-info"><b>${esc(o.name)}</b>${info ? `<small>${esc(info)}</small>` : ''}</span>
                <span class="price" style="display:flex;align-items:center;gap:6px;font-size:14px">${WA_ICON}${L('Consultar por WhatsApp', 'Ask on WhatsApp')}</span>
              </a>`;
            }
            return `<button type="button" class="car${o.code === pick ? ' on' : ''}" data-cat="${esc(o.code)}" aria-pressed="${o.code === pick}">
              ${photo}<span class="car-info"><b>${esc(o.name)}</b>${info ? `<small>${esc(info)}</small>` : ''}${
                o.promo || o.high_demand || o.few_left
                  ? `<span class="car-tags">${o.promo ? `<i class="tag-promo">${esc(o.promo.name)}</i>` : ''}${o.high_demand ? `<i class="tag-demand">${L('Alta demanda', 'High demand')}</i>` : ''}${o.few_left ? `<i class="tag-few">${L('Último disponible', 'Last one left')}</i>` : ''}</span>`
                  : ''
              }</span>
              <span class="price">${o.promo ? `<s class="price-before">${money(o.promo.before_total)}</s>` : ''}${money(o.total)}<small class="muted">${money(o.total / o.days)} ${L('por día', 'per day')}</small></span>
            </button>`;
          })
          .join('')
      : '<p class="hoy-empty">No quedan autos libres en esas fechas. Probá con otras.</p>';
    summary();
  };
  // Disponibilidad y precio de cada categoría (al público nunca se le dice cuántos autos quedan).
  let lastLoad = 0;
  const load = async () => {
    // Si el cliente cambia algo mientras carga, vale la última consulta: una respuesta vieja no pisa el precio.
    const mine = ++lastLoad;
    $('#bk-cars', form).classList.add('loading');
    try {
      const found = (await call('POST', '/quote', { pickup_at: localISO(from), return_at: localISO(to), ...places(), hotel: anyHotel() ? { deliver: inHotel(), zone: form.h_zone ? form.h_zone.value : '' } : undefined, extras: [...picked], birth_date: form.birth_date.value })).options;
      if (mine !== lastLoad) return;
      options = found;
      $('#bk-cars', form).classList.remove('loading');
      paint();
    } catch (e) {
      if (mine !== lastLoad) return;
      $('#bk-cars', form).classList.remove('loading');
      options = [];
      summary();
      // El mensaje del tope nocturno ("…del día siguiente") viene del servidor: ahí se ofrece la reserva express por WhatsApp.
      const express = cfg.whatsapp && /del día siguiente/.test(e.message);
      const ask = L(`Hola, quiero hacer una reserva express: retiro el ${fmtDT(localISO(from))} y devuelvo el ${fmtDT(localISO(to))}.`, `Hi, I'd like an express booking: pick-up ${fmtDT(localISO(from))}, return ${fmtDT(localISO(to))}.`);
      $('#bk-cars', form).innerHTML = `<p class="error">${esc(e.message)}</p>${express ? `<a class="btn wa big" style="margin-top:10px" href="https://wa.me/${esc(cfg.whatsapp)}?text=${encodeURIComponent(ask)}" target="_blank" rel="noopener">${WA_ICON}${L('Reserva express por WhatsApp', 'Express booking on WhatsApp')}</a>` : ''}`;
    }
  };
  form.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-days]');
    if (chip) {
      to = addDays(from, Number(chip.dataset.days));
      set();
      load();
    }
    const c = e.target.closest('[data-cat]');
    if (c) {
      pick = c.dataset.cat;
      paintFee();
      if (fitExtras()) load();
      else paint();
    }
  });
  form.addEventListener('change', (e) => {
    if (e.target.name === 'branch' && form.return_branch && (home || !inHotel())) form.return_branch.value = form.branch.value; // lo normal: devuelve donde retira
    if (e.target.name === 'branch' || e.target.name === 'return_branch') {
      set();
      if (e.target.value === '__hotel') form.h_name.focus();
      return load();
    }
    if (e.target.name === 'h_zone') {
      paintFee();
      return load();
    }
    if (e.target.matches('[data-extra]')) {
      // Un solo seguro por reserva.
      if (e.target.checked && e.target.dataset.kind === 'seguro') $$('[data-extra][data-kind=seguro]', form).forEach((x) => (x.checked = x === e.target));
      picked.clear();
      $$('[data-extra]:checked', form).forEach((x) => picked.add(x.value));
      const drv = $('#bk-driver', form);
      if (drv) drv.hidden = !$('[data-driver]:checked', form);
      return load();
    }
    if (e.target.name !== 'from' && e.target.name !== 'to') return;
    const f = new Date(form.from.value);
    const tt = new Date(form.to.value);
    if (Number.isNaN(f.getTime()) || Number.isNaN(tt.getTime())) return;
    // Si cambia el retiro, la devolución se corre igual: se mantienen los días elegidos.
    if (e.target.name === 'from') to = addDays(f, days());
    else to = tt;
    from = f;
    set();
    load();
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const o = options.find((x) => x.code === pick);
    const name = form.name.value.trim();
    const phone = form.phone.value.trim();
    if (!o) return toast(L('Elegí un auto', 'Choose a car'), true);
    if (name.length < 3) return toast(L('Escribí tu nombre y apellido', 'Write your full name'), true);
    if (phone.replace(/\D/g, '').length < 6) return toast(L('Escribí tu WhatsApp con el código de país', 'Write your WhatsApp number with the country code'), true);
    if (anyHotel() && !(form.h_name.value.trim() && form.h_address.value.trim())) {
      form.h_name.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return toast(home ? L('Completá el lugar y la dirección de la entrega a domicilio', 'Fill in the place and address for home delivery') : L('Completá el nombre y la dirección del hotel', 'Fill in the hotel name and address'), true);
    }
    if (!licenseOk()) return form.license_expiry.scrollIntoView({ block: 'center', behavior: 'smooth' });
    if (isYoung() && o.days < 2) return toast(L(`Si tenés menos de ${cfg.young_driver.age} años el alquiler mínimo es de 2 días`, `Drivers under ${cfg.young_driver.age} must rent for at least 2 days`), true);
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    try {
      const r = await call('POST', '/book', {
        pickup_at: localISO(from),
        return_at: localISO(to),
        ...places(),
        hotel: anyHotel() ? { ...hotelFrom(form), zone: form.h_zone ? form.h_zone.value : '', deliver: inHotel(), return: backHotel() } : undefined,
        extras: [...picked],
        category: o.code,
        name,
        phone,
        email: form.email ? form.email.value.trim() : '',
        doc_number: form.doc_number.value.trim(),
        birth_date: form.birth_date.value,
        address: form.address.value.trim(),
        license_number: form.license_number.value.trim(),
        license_expiry: form.license_expiry.value,
        _gotcha: form._gotcha.value,
        notes: L('', 'El cliente eligió inglés'),
        pay: wantCard() ? 'tarjeta' : undefined,
      });
      // Con tarjeta sigue en la página del banco: la reserva se confirma cuando el pago entra, no antes.
      // En express se queda acá: además de pagar tiene que subir sus datos.
      if (r.pay_url && !r.express) return void (location.href = r.pay_url);
      const when = `${dayName(localISO(from))} ${fmtDT(localISO(from)).slice(11)} → ${dayName(localISO(to))} ${fmtDT(localISO(to)).slice(11)}`;
      // Lo que la agencia necesita de un vistazo: quién, qué reserva, qué auto y si ya pagó.
      // shortcut: "ya aboné" sale de que tocó el botón de pagar, no de un pago confirmado; cuando el medio de pago avise el cobro, tomarlo de ahí.
      const text = (paid) =>
        [
          L(`Hola, soy ${name}.`, `Hi, I'm ${name}.`),
          cfg.confirm_wa ? L(`Confirmo mi reserva${r.code ? ` ${r.code}` : ''}.`, `I confirm my booking${r.code ? ` ${r.code}` : ''}.`) : r.code ? L(`Reserva: ${r.code}`, `Booking: ${r.code}`) : '',
          L(`Auto: ${o.name}`, `Car: ${o.name}`),
          L(`Fechas: ${when}`, `Dates: ${when}`),
          cfg.confirm_wa && !paid ? '' : paid ? L('Pago: ya aboné por el link de pago', 'Payment: I already paid with the payment link') : L('Pago: todavía no aboné', 'Payment: not paid yet'),
        ]
          .filter(Boolean)
          .join('\n');
      const waHref = (paid) => `https://wa.me/${cfg.whatsapp}?text=${encodeURIComponent(text(paid))}`;
      form.remove();
      $('.pub-faq', page)?.remove();
      $('.pub-head', page).insertAdjacentHTML(
        'afterend',
        `<div class="card pub-done">
          <div class="pub-ok" aria-hidden="true">✓</div>
          <h1>${r.express ? L('Reserva express: te faltan dos pasos', 'Express booking: two steps left') : cfg.confirm_wa && cfg.whatsapp ? L('¡Listo! Confirmá tu reserva por WhatsApp', 'Done! Confirm your booking on WhatsApp') : '¡Listo! Te confirmamos por WhatsApp'}</h1>
          <p>${esc(o.name)} · ${when} · <b>${money(o.total)}</b></p>
          <p class="muted">${
            r.pay_url
              ? L('Pagala ahora con tarjeta para confirmarla.', 'Pay now by card to confirm it.')
              : wantCard()
                ? L(`No pudimos abrir el pago con tarjeta. Tu pedido quedó guardado: ${esc(cfg.company)} te escribe para coordinar el pago.`, `We could not open the card payment. Your request is saved: ${esc(cfg.company)} will message you to arrange payment.`)
                : cfg.confirm_wa && cfg.whatsapp
                  ? L(`Tocá el botón y mandale el mensaje a ${esc(cfg.company)} para confirmarla.`, `Tap the button and send the message to ${esc(cfg.company)} to confirm it.`)
                  : L(`${esc(cfg.company)} te va a escribir para confirmar la reserva.`, `${esc(cfg.company)} will message you to confirm the booking.`)
          }</p>
          ${r.express ? `<p class="field-warn">${ICON.alert}${L('Como retirás en menos de 24 hs y no es en la oficina, para confirmarla tenés que pagar el total y subir tus datos y la foto de tu licencia.', 'Because pick-up is in less than 24 hours and not at the office, to confirm it you must pay the total and upload your details and a photo of your license.')}</p>` : ''}
          ${r.docs_url ? `<a class="btn primary big" href="${esc(r.docs_url)}" rel="noopener">${L('Subir mis datos y fotos', 'Upload my details and photos')}</a>` : ''}
          ${(r.pay_url || cfg.payment_link) && r.code ? `<a class="btn primary big" id="done-pay" href="${esc(r.pay_url || cfg.payment_link)}" target="_blank" rel="noopener">${ICON.money}${L('Pagar la reserva', 'Pay for the booking')}</a>` : ''}
          ${r.card_url ? `<a class="btn primary big" href="${esc(r.card_url)}" rel="noopener">${ICON.money}${L('Dejar mi tarjeta', 'Leave my card')}</a>` : ''}
          ${cfg.whatsapp ? `<a class="btn ok big" id="done-wa" href="${esc(waHref(false))}" target="_blank" rel="noopener">${WA_ICON}${cfg.confirm_wa ? L('Confirmar por WhatsApp', 'Confirm on WhatsApp') : 'Escribirle a la agencia'}</a>` : ''}
        </div>`,
      );
      $('#done-pay', page)?.addEventListener('click', () => $('#done-wa', page)?.setAttribute('href', waHref(true)));
      window.scrollTo(0, 0);
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  });
  set();
  load();
}

/** /como-funciona: una hoja para mostrar o imprimir cuando se le explica Floty a una agencia. */
function howItWorksPage() {
  document.title = L('Cómo funciona Floty', 'How Floty works');
  // En la demo el logo va dentro de la página (no hay archivos aparte): se toma el de la pantalla de ingreso.
  const logo = $('.login-brand img')?.getAttribute('src') || '/floty.svg';
  const page = publicPage(`<article class="card sheet">
    <div class="login-brand"><img src="${esc(logo)}" alt="" width="44" height="44"><div><h1>Floty</h1><p class="muted">Gestión simple para tu rent a car</p></div></div>
    <h2>Qué es</h2>
    <p>Un sistema para llevar las reservas, los autos y los clientes de un rent a car. Se usa desde la compu o desde el celular, y cada persona del equipo entra con su usuario.</p>
    <h2>Qué hace</h2>
    <ol class="sheet-list">
      <li><b>Hoy</b><span>Al abrirlo ves quién retira y quién devuelve un auto, cuánto debe cada cliente y los pedidos para confirmar.</span></li>
      <li><b>Reservas en un minuto</b><span>Fechas, auto y cliente. El voucher y el contrato salen solos y se mandan por WhatsApp.</span></li>
      <li><b>Calendario y autos</b><span>Qué auto está ocupado cada día, cuáles están en el taller y qué seguro o inspección técnica está por vencer.</span></li>
      <li><b>Pedidos de internet</b><span>Los pedidos de tu página web entran solos y los confirmás con un toque. Si no tenés reservas por internet, podés activar un link para Instagram y WhatsApp.</span></li>
    </ol>
    <h2>Qué hace falta para arrancar</h2>
    <ul>
      <li>Una compu o un celular con internet.</li>
      <li>Los datos de la agencia y los lugares de entrega (aeropuerto, oficina, hoteles).</li>
      <li>Las categorías de autos con su tarifa diaria.</li>
      <li>Los autos: uno por uno o desde una planilla de Excel.</li>
      <li>Un usuario para cada persona del equipo.</li>
    </ul>
    <h2>Probalo</h2>
    <p>Demo con datos de ejemplo: <a href="https://pruebarent.netlify.app" data-notr>pruebarent.netlify.app</a></p>
    <p class="muted">Usuario y clave: <span data-notr>admin@rentacar.local</span> / <span data-notr>admin123</span></p>
    <div class="actions no-print"><button class="btn primary" type="button" id="print">Imprimir</button><a class="btn" href="/">Entrar a Floty</a></div>
  </article>`);
  $('#print', page).addEventListener('click', () => window.print());
}

/* ============================================================
   Inicio
   ============================================================ */
// Limpia el token que guardaban las versiones anteriores (ahora la sesión es una cookie protegida).
try {
  localStorage.removeItem('token');
} catch {}
// El link de reservas y la hoja "Cómo funciona" son públicos: no piden usuario.
/** /hotel/<código>[?empresa=slug]: el cliente completa los datos del hotel donde le llevamos el auto. */
async function hotelPage() {
  const token = location.pathname.split('/')[2] || '';
  const empresa = new URLSearchParams(location.search).get('empresa');
  const url = `/api/public/hotel/${encodeURIComponent(token)}${empresa ? `?empresa=${encodeURIComponent(empresa)}` : ''}`;
  let d;
  try {
    const res = await fetch(url);
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    publicPage(`<div class="card pub-done"><h1>${L('Datos del hotel', 'Hotel details')}</h1><p class="muted">${L('Este link ya no está disponible. Escribile a la agencia.', 'This link is no longer available. Please contact the agency.')}</p></div>`);
    return;
  }
  document.title = `${d.company} · ${L('Datos del hotel', 'Hotel details')}`;
  const what = [d.hotel.deliver && L('te llevamos el auto', 'we bring you the car'), d.hotel.return && L('lo retiramos', 'we pick it up')].filter(Boolean).join(L(' y ', ' and '));
  const page = publicPage(`<div class="pub-head"><h1>${L('Hola', 'Hi')} ${esc(d.first_name)}</h1>
      <p>${esc(d.company)} · ${L('Reserva', 'Booking')} ${esc(d.code)}</p></div>
    <form class="card qr" id="hotel-form">
      <p style="margin:0">${L(`Para el ${fmtDT(d.pickup_at)} ${what} en tu hotel. Completá estos datos:`, `On ${fmtDT(d.pickup_at)} ${what} at your hotel. Please fill in:`)}</p>
      ${d.fee ? `<p class="hotel-fee">${ICON.money}<span>${L(`La entrega en hotel tiene un costo de <b>${money(d.fee)}</b>, ya incluido en tu reserva.`, `Hotel delivery costs <b>${money(d.fee)}</b>, already included in your booking.`)}</span></p>` : ''}
      <div class="qr-hotel-grid">${hotelInputs(d.hotel)}</div>
      <button class="btn primary big" type="submit">${L('Enviar los datos', 'Send details')}</button>
      <p class="error" id="hotel-err"></p>
    </form>`);
  const form = $('#hotel-form', page);
  form.h_name.required = true;
  form.h_address.required = true;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    $('#hotel-err', page).textContent = '';
    const btn = $('[type=submit]', form);
    btn.disabled = true;
    try {
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(hotelFrom(form)) });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || `Error ${res.status}`);
      form.outerHTML = `<div class="card pub-done"><div class="pub-ok">✓</div><h1>${L('¡Listo, gracias!', 'Done, thank you!')}</h1><p>${L('La agencia ya tiene los datos de tu hotel.', 'The agency has your hotel details.')}</p></div>`;
    } catch (err) {
      $('#hotel-err', page).textContent = err.message;
      btn.disabled = false;
    }
  });
}

const empresaQuery = () => {
  const empresa = new URLSearchParams(location.search).get('empresa');
  return empresa ? `?empresa=${encodeURIComponent(empresa)}` : '';
};
const linkGone = (title) =>
  publicPage(`<div class="card pub-done"><h1>${title}</h1><p class="muted">${L('Este link ya no está disponible. Escribile a la agencia.', 'This link is no longer available. Please contact the agency.')}</p></div>`);

/** Dibujar la firma con el dedo o el mouse. Devuelve cómo saber si firmó y cómo limpiarla. */
function signaturePad(canvas) {
  const ratio = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * ratio;
  canvas.height = canvas.clientHeight * ratio;
  const ctx = canvas.getContext('2d');
  ctx.scale(ratio, ratio);
  ctx.lineWidth = 2.2;
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#111';
  let drawing = false;
  let length = 0;
  let last = null;
  const at = (e) => {
    const b = canvas.getBoundingClientRect();
    return [e.clientX - b.left, e.clientY - b.top];
  };
  canvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    last = at(e);
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const p = at(e);
    ctx.beginPath();
    ctx.moveTo(...last);
    ctx.lineTo(...p);
    ctx.stroke();
    length += Math.hypot(p[0] - last[0], p[1] - last[1]);
    last = p;
  });
  const stop = () => (drawing = false);
  canvas.addEventListener('pointerup', stop);
  canvas.addEventListener('pointercancel', stop);
  return {
    signed: () => length > 40, // un punto o una rayita no es una firma
    clear: () => {
      ctx.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
      length = 0;
    },
  };
}

/** Sólo en la demo: pide la firma de una reserva abierta de los datos de ejemplo y devuelve su link. */
async function demoSignToken() {
  await POST('/auth/login', { email: 'admin@rentacar.local', password: 'admin123' }); // el mismo ingreso automático de la demo
  state.settings = await GET('/settings');
  const list = await GET('/reservations');
  const open = list.find((r) => r.vehicle_plate && ['confirmada', 'pendiente', 'en_curso'].includes(r.status)) || list.find((r) => ['confirmada', 'pendiente', 'en_curso'].includes(r.status));
  if (!open) return null;
  const r = await GET(`/reservations/${open.id}`);
  const s = await POST(`/reservations/${r.id}/signature`, signTerms(r));
  history.replaceState(null, '', `/firmar/${s.token}${location.search}`); // si recarga, abre este mismo
  return s.token;
}

/** /firmar/<código>: el cliente lee el contrato y lo firma desde el celular. */
async function signPage() {
  const contractUrl = (token) => `/api/public/entrega/contrato/${encodeURIComponent(token)}${empresaQuery()}`;
  const load = async (u) => {
    const res = await fetch(u);
    const j = await res.json();
    if (!res.ok) throw new Error(j.error);
    return j;
  };
  let url = contractUrl(location.pathname.split('/')[2] || '');
  let d;
  try {
    d = await load(url);
  } catch {
    // En la demo los datos viven en el navegador que pidió la firma: abierto en otro celular, el link no existe ahí.
    // Se firma igual un contrato de ejemplo con los datos de demo de este navegador.
    const token = window.__demo && (await demoSignToken().catch(() => null));
    if (!token) return linkGone(L('Contrato', 'Agreement'));
    url = contractUrl(token);
    d = await load(url);
  }
  state.settings = { ...state.settings, currency: d.currency, locale: d.locale };
  document.title = `${d.company} · ${L('Contrato', 'Agreement')} ${d.code}`;
  const row = (l, v) => (v ? `<dt>${esc(l)}</dt><dd>${v}</dd>` : '');
  const summary = `<dl class="info">
      ${row(L('Cliente', 'Customer'), `${esc(d.customer_name)}${d.customer_doc ? ` · ${esc(d.customer_doc)}` : ''}`)}
      ${row(L('Auto', 'Car'), d.plate ? `${esc(d.vehicle)} · ${esc(d.plate)}` : esc(d.category_name))}
      ${row(L('Retiro', 'Pick-up'), `${fmtDT(d.pickup_at)}${d.pickup_place ? ` · ${esc(d.pickup_place)}` : ''}`)}
      ${row(L('Devolución', 'Return'), `${fmtDT(d.return_at)}${d.return_place ? ` · ${esc(d.return_place)}` : ''}`)}
      ${row(L('Total', 'Total'), `<b>${money(d.total)}</b>`)}
      ${row(L('Garantía', 'Deposit'), money(d.deposit))}
    </dl>`;
  // Si la agencia mandó también la versión en inglés y el cliente eligió English, lee esa.
  const terms = `<div class="sign-terms">${(LANG === 'en' && d.terms_en && d.terms_en.length ? d.terms_en : d.terms).map((t) => `<p>${t.title ? `<b>${esc(t.title)}</b> ` : ''}${esc(t.body)}</p>`).join('')}</div>`;
  const photosUrl = `${location.origin}/fotos/${encodeURIComponent(d.photos_token)}${empresaQuery()}`;
  const signedHtml = (s, place) => {
    const text = `${L('Mi contrato firmado', 'My signed agreement')} · ${d.company} · ${d.code}: ${location.href}\n${L('Fotos del auto', 'Car photos')}: ${photosUrl}${place ? `\n${L('El auto está en', 'The car is at')}: ${place}` : ''}`;
    return `<div class="card stack"><div class="pub-ok" aria-hidden="true">✓</div><h2>${L('Contrato firmado', 'Agreement signed')}</h2>
      ${place ? `<dl class="info"><dt>${L('Dónde está el auto', 'Where the car is')}</dt><dd><b>${esc(place)}</b></dd></dl>` : ''}
      <img class="sign-image" src="${esc(s.image)}" alt=""/>
      <p>${esc(s.name)} · ${esc(s.doc)}<br><small class="muted">${fmtDT(stampLocal(s.at))} · ${L('Huella', 'Fingerprint')} ${esc(String(s.hash).slice(0, 16))}</small></p>
      <div class="actions no-print"><a class="btn ok" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener">${WA_ICON}${L('Guardar contrato y fotos en WhatsApp', 'Save agreement and photos to WhatsApp')}</a>
      <button class="btn" type="button" id="sign-print">${L('Imprimir o guardar', 'Print or save')}</button></div></div>`;
  };
  const head = `<div class="pub-head">${pubLogo(d)}<h1>${L('Contrato de alquiler', 'Rental agreement')}</h1><p>${esc(d.company)} · ${pubCode(d)}</p></div>
    <div class="card stack">${summary}${terms}</div>
    ${d.photos.length || d.condition ? `<div class="card stack"><h2>${L('Fotos y estado del auto', 'Car photos and condition')}</h2>${carConditionHtml({ condition: d.condition, photos: d.photos }, encodeURIComponent(d.photos_token))}</div>` : ''}`;
  const seen = d.photos.length ? L(', y vi las fotos y el estado del auto', ', and I have seen the photos and condition of the car') : '';
  const bindPrint = (page) => $('#sign-print', page)?.addEventListener('click', () => window.print());
  if (!d.can_sign) {
    const page = publicPage(`${head}${d.signed ? signedHtml(d.signed, d.left_place) : `<div class="card"><p class="notice warn">${L('Este contrato cambió o ya no se puede firmar. Pedile a la agencia un link nuevo.', 'This agreement has changed or can no longer be signed. Ask the agency for a new link.')}</p></div>`}`);
    bindPrint(page);
    return;
  }
  // En la demo la firma es una simulación (scripts/demo/runtime.js).
  // Quien firma: con lock_signer (funciones en prueba) el nombre y el documento vienen de la reserva y no se cambian.
  const signer = d.driver || { name: d.customer_name, doc: d.customer_doc };
  const demoNote = window.__demo ?`<p class="notice warn">${L('Esto es una demostración: la firma no se guarda ni se envía a ningún lado.', 'This is a demo: the signature is not saved or sent anywhere.')}</p>` : '';
  const page = publicPage(`${head}
    <form class="card qr" id="sign-form">
      ${demoNote}
      ${d.driver ? `<p class="notice">${L('Firmás como conductor adicional de esta reserva.', 'You are signing as an additional driver on this booking.')}</p>` : ''}
      <label>${L('Nombre y apellido', 'Full name')}<input name="name" required maxlength="120" value="${esc(signer.name || '')}"${d.lock_signer && signer.name ? ' readonly' : ''}/></label>
      <label>${L('Documento', 'ID or passport')}<input name="doc" required maxlength="40" value="${esc(signer.doc || '')}"${d.lock_signer && signer.doc ? ' readonly' : ''}/></label>
      <label class="check"><input type="checkbox" name="accepted" required/> ${L('Leí y acepto este contrato y sus condiciones', 'I have read and accept this agreement and its terms')}${seen}</label>
      <div><b>${L('Firmá acá con el dedo', 'Sign here with your finger')}</b><canvas class="sign-pad" id="sign-pad" aria-label="${L('Espacio para firmar', 'Signature area')}"></canvas>
      <button class="btn small link" type="button" id="sign-clear">${L('Borrar y volver a firmar', 'Clear and sign again')}</button></div>
      <button class="btn primary big" type="submit">${L('Firmar el contrato', 'Sign the agreement')}</button>
      <p class="error" id="sign-err"></p>
    </form>`);
  const form = $('#sign-form', page);
  const canvas = $('#sign-pad', page);
  const pad = signaturePad(canvas);
  $('#sign-clear', page).addEventListener('click', pad.clear);
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#sign-err', page);
    err.textContent = '';
    if (!pad.signed()) {
      err.textContent = L('Dibujá tu firma en el recuadro', 'Draw your signature in the box');
      return;
    }
    const btn = $('[type=submit]', form);
    btn.disabled = true;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: form.name.value, doc: form.doc.value, accepted: form.accepted.checked, image: canvas.toDataURL('image/png') }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || `Error ${res.status}`);
      form.insertAdjacentHTML('afterend', '<div id="sign-done"></div>');
      $('#sign-done', page).innerHTML = demoNote + signedHtml({ at: r.at, hash: r.hash, name: form.name.value, doc: form.doc.value, image: canvas.toDataURL('image/png') }, r.left_place);
      form.remove();
      bindPrint(page);
      $('#sign-done', page).scrollIntoView(); // arriba está el contrato: el lugar del auto queda a la vista
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  });
}

/** /fotos/<código>: las fotos del auto al entregarlo, para que el cliente las tenga. */
async function photosPage() {
  const token = encodeURIComponent(location.pathname.split('/')[2] || '');
  let d;
  try {
    const res = await fetch(`/api/public/entrega/fotos/${token}${empresaQuery()}`);
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    linkGone(L('Fotos del auto', 'Car photos'));
    return;
  }
  document.title = `${d.company} · ${L('Fotos del auto', 'Car photos')}`;
  publicPage(`<div class="pub-head"><h1>${L('Fotos del auto', 'Car photos')}</h1><p>${esc(d.company)} · ${esc(d.code)}</p></div>
    <div class="card stack">${carConditionHtml(d, token)}</div>`);
}

/** Lugar (si ya se puede ver), km, combustible, estado y fotos de la entrega. Lo mismo en la firma y en el link de fotos. */
function carConditionHtml(d, token) {
  const c = d.condition;
  const details = [
    d.left_place && [L('Dónde está el auto', 'Where the car is'), d.left_place],
    c && [L('Kilómetros', 'Mileage'), c.out_km],
    c && [L('Combustible', 'Fuel'), fuel(c.out_fuel)],
    c && c.out_notes && [L('Estado del auto', 'Car condition'), c.out_notes],
  ].filter(Boolean);
  const src = (p) => `/api/public/entrega/fotos/${token}/${p.id}${empresaQuery()}`;
  return `${details.length ? `<dl class="info">${details.map(([l, v]) => `<dt>${esc(l)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl>` : ''}
    <p class="muted">${L('Así estaba el auto al momento de la entrega.', 'This is how the car was at delivery.')}</p>
    ${d.photos.length ? `<div class="pub-photos">${d.photos.map((p) => `<a href="${src(p)}" target="_blank" rel="noopener"><img loading="lazy" alt="${esc(p.name || '')}" src="${src(p)}"/></a>`).join('')}</div>` : `<p>${L('Todavía no hay fotos. La agencia las va a subir enseguida.', 'There are no photos yet. The agency will upload them soon.')}</p>`}`;
}

/** /datos/<código>: antes de retirar, el cliente completa lo que falta de su ficha y sube las fotos de su licencia y documento. */
async function docsPage() {
  const url = `/api/public/entrega/datos/${encodeURIComponent(location.pathname.split('/')[2] || '')}`;
  const title = L('Tus datos para retirar el auto', 'Your details to pick up the car');
  let d;
  try {
    const res = await fetch(url + empresaQuery());
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    linkGone(title);
    return;
  }
  document.title = `${d.company} · ${title}`;
  const FIELDS = {
    doc_number: [L('Documento o pasaporte N°', 'ID or passport number'), 'text'],
    birth_date: [L('Fecha de nacimiento', 'Date of birth'), 'date'],
    address: [L('Domicilio', 'Home address'), 'text'],
    license_number: [L('Licencia de conducir N°', 'Driver license number'), 'text'],
    license_expiry: [L('Vencimiento de la licencia', 'License expiry date'), 'date'],
  };
  const PHOTOS = { ...(d.no_drive ? {} : { carnet_frente: L('Licencia de conducir: frente', 'Driver license: front'), carnet_dorso: L('Licencia de conducir: dorso', 'Driver license: back') }), dni_frente: L('Cédula o documento', 'ID card'), pasaporte: L('Pasaporte', 'Passport') };
  const done = new Set(d.photos);
  const page = publicPage(`<div class="pub-head"><h1>${title}</h1><p>${esc(d.company)} · ${esc(d.code)}</p></div>
    <form class="card stack" id="docs" novalidate>
      <p>${L(`Hola ${esc(d.name)}. Para entregarte el auto necesitamos estos datos y ${d.no_drive ? 'la foto' : 'las fotos de tu licencia y'} ${d.no_drive ? 'de tu documento' : 'tu documento'}.`, `Hi ${esc(d.name)}. To hand over the car we need these details and ${d.no_drive ? 'a photo of your ID' : 'photos of your license and ID'}.`)}</p>
      ${d.missing.map((f) => `<label class="qr-field">${FIELDS[f][0]}<input name="${f}" type="${FIELDS[f][1]}" maxlength="200" ${f === 'license_number' ? '' : 'required'}></label>`).join('')}
      <h2 style="margin:8px 0 0">${L('Fotos', 'Photos')}</h2>
      ${Object.entries(PHOTOS)
        .map(([k, label]) => `<div class="stack"><input type="file" accept="image/*" data-photo="${k}" hidden/><button class="btn${done.has(k) ? ' ok' : ''}" type="button" data-pick="${k}">${done.has(k) ? '✓ ' : ''}${label}${k.startsWith('carnet') ? ' *' : ''}</button></div>`)
        .join('')}
      <p class="muted" style="margin:0;font-size:13px">${d.no_drive ? L('* Obligatoria: la cédula o el pasaporte.', '* Required: your ID card or passport.') : L('* Obligatorias: la licencia de los dos lados y la cédula o el pasaporte.', '* Required: both sides of your license, and your ID card or passport.')}</p>
      <p id="docs-status" class="muted" role="status"></p>
      <button class="btn primary big" type="submit">${L('Enviar mis datos', 'Send my details')}</button>
      ${d.amex_phone ? `<p class="muted" style="margin:0">${L('¿Pagás con American Express? Escribinos al', 'Paying with American Express? Message us at')} <a href="https://wa.me/${esc(d.amex_phone.replace(/\D/g, ''))}">${esc(d.amex_phone)}</a>.</p>` : ''}
    </form>`);
  const form = $('#docs', page);
  const status = $('#docs-status', form);
  form.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pick]');
    if (b) $(`[data-photo="${b.dataset.pick}"]`, form).click();
  });
  form.addEventListener('change', async (e) => {
    const kind = e.target.dataset.photo;
    const f = kind && e.target.files[0];
    if (!f) return;
    const b = $(`[data-pick="${kind}"]`, form);
    b.disabled = true;
    status.textContent = L('Subiendo la foto…', 'Uploading the photo…');
    try {
      const blob = await shrinkImage(f);
      const q = `${empresaQuery() ? `${empresaQuery()}&` : '?'}kind=${kind}`;
      const res = await fetch(`${url}/foto${q}`, { method: 'POST', headers: { 'Content-Type': blob.type || f.type || 'application/octet-stream' }, body: blob });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || L('No se pudo subir la foto. Probá de nuevo.', 'The photo could not be uploaded. Please try again.'));
      done.add(kind);
      b.classList.add('ok');
      b.textContent = `✓ ${PHOTOS[kind]}`;
      status.textContent = L('Foto recibida.', 'Photo received.');
    } catch (err) {
      status.textContent = err.message;
    }
    b.disabled = false;
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const empty = d.missing.find((f) => f !== 'license_number' && !form[f].value.trim());
    if (empty) {
      status.textContent = L('Completá todos los datos.', 'Please fill in all the details.');
      return form[empty].focus();
    }
    if (!d.no_drive && !done.has('carnet_frente')) return void (status.textContent = L('Falta la foto del frente de tu licencia de conducir.', 'The photo of the front of your driver license is missing.'));
    if (!d.no_drive && !done.has('carnet_dorso')) return void (status.textContent = L('Falta la foto del dorso de tu licencia de conducir.', 'The photo of the back of your driver license is missing.'));
    if (!done.has('dni_frente') && !done.has('pasaporte')) return void (status.textContent = L('Falta la foto de tu cédula o de tu pasaporte.', 'The photo of your ID card or passport is missing.'));
    const body = Object.fromEntries(d.missing.map((f) => [f, form[f].value.trim()]));
    const failed = L('No se pudo guardar. Probá de nuevo.', 'Could not save. Please try again.');
    // Sin conexión, fetch falla sin respuesta: también hay que avisarle.
    const res = await fetch(url + empresaQuery(), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
    if (!res || !res.ok) return void (status.textContent = (res && (await res.json().catch(() => ({}))).error) || failed);
    form.outerHTML = `<div class="card pub-done"><div class="pub-ok" aria-hidden="true">✓</div><h1>${L('¡Listo! Recibimos tus datos', 'Done! We received your details')}</h1><p class="muted">${L(`${esc(d.company)} ya tiene todo para entregarte el auto.`, `${esc(d.company)} has everything needed to hand over the car.`)}</p></div>`;
  });
}

/** /devolucion/<código>: el cliente saca las fotos del auto al dejarlo y le llegan a la agencia. */
async function returnPage() {
  const url = `/api/public/entrega/devolucion/${encodeURIComponent(location.pathname.split('/')[2] || '')}`;
  const title = L('Devolución del auto', 'Car return');
  let d;
  try {
    const res = await fetch(url + empresaQuery());
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    linkGone(title);
    return;
  }
  document.title = `${d.company} · ${title}`;
  if (!d.can_upload) {
    publicPage(`<div class="card pub-done"><h1>${title}</h1><p class="muted">${L('Este alquiler ya está cerrado. Si necesitás algo, escribile a la agencia.', 'This rental is already closed. If you need anything, please contact the agency.')}</p></div>`);
    return;
  }
  const page = publicPage(`<div class="pub-head"><h1>${title}</h1><p>${esc(d.company)} · ${esc(d.code)}</p></div>
    <div class="card stack"><p>${L('Sacale fotos al auto donde lo dejaste: frente, laterales, cola, interior y tablero con km y combustible.', 'Take photos of the car where you left it: front, sides, rear, interior and dashboard showing mileage and fuel.')}</p>
    <input id="ret-files" type="file" accept="image/*" multiple hidden/>
    <button class="btn primary" type="button" id="ret-add">${L('Sacar o elegir fotos', 'Take or choose photos')}</button>
    <p id="ret-status" class="muted" role="status"></p>
    <div class="pub-photos" id="ret-thumbs"></div></div>`);
  const input = $('#ret-files', page);
  const add = $('#ret-add', page);
  const status = $('#ret-status', page);
  let sent = 0;
  add.addEventListener('click', () => input.click());
  input.addEventListener('change', async () => {
    const files = [...input.files];
    add.disabled = true;
    try {
      for (const [i, f] of files.entries()) {
        status.textContent = L(`Subiendo ${i + 1} de ${files.length}…`, `Uploading ${i + 1} of ${files.length}…`);
        const blob = await shrinkImage(f);
        const q = `${empresaQuery() ? `${empresaQuery()}&` : '?'}name=${encodeURIComponent(f.name)}`;
        const res = await fetch(url + q, { method: 'POST', headers: { 'Content-Type': blob.type || f.type || 'application/octet-stream' }, body: blob });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || L('No se pudo subir la foto. Probá de nuevo.', 'The photo could not be uploaded. Please try again.'));
        sent += 1;
        const img = new Image();
        img.alt = f.name;
        img.src = URL.createObjectURL(blob);
        $('#ret-thumbs', page).appendChild(img);
      }
      status.textContent = L(`Listo: la agencia ya tiene ${sent} foto${sent === 1 ? '' : 's'}. Podés agregar más.`, `Done: the agency has ${sent} photo${sent === 1 ? '' : 's'}. You can add more.`);
    } catch (e) {
      status.textContent = e.message;
    }
    add.disabled = false;
    input.value = '';
  });
}

/** ¿El número de tarjeta está bien escrito? (dígito verificador) */
function cardNumberOk(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  [...digits].reverse().forEach((c, i) => {
    const n = Number(c) * (i % 2 ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  });
  return sum % 10 === 0;
}
const cardBrand = (digits) => (/^4/.test(digits) ? 'Visa' : /^(5[1-5]|2[2-7])/.test(digits) ? 'Mastercard' : /^3[47]/.test(digits) ? 'American Express' : 'Otra');

/**
 * /tarjeta/<código>: el cliente deja su tarjeta. El número se comprueba acá y no sale del navegador:
 * al servidor van la marca y los últimos 4 dígitos. El campo no lleva name para que ningún envío lo incluya.
 */
async function cardPage() {
  const url = `/api/public/entrega/tarjeta/${encodeURIComponent(location.pathname.split('/')[2] || '')}${empresaQuery()}`;
  let d;
  try {
    const res = await fetch(url);
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    linkGone(L('Tu tarjeta', 'Your card'));
    return;
  }
  state.settings = { ...state.settings, currency: d.currency, locale: d.locale };
  document.title = `${d.company} · ${L('Tu tarjeta', 'Your card')}`;
  const done = (c) => `<div class="card pub-done"><div class="pub-ok" aria-hidden="true">✓</div><h1>${L('¡Listo, gracias!', 'Done, thank you!')}</h1>
    <p><b>${esc(c.brand)} ${L('terminada en', 'ending in')} ${esc(c.last4)}</b> · ${L('vence', 'expires')} ${esc(c.exp)}</p>
    <p class="muted">${L('Traé esta tarjeta cuando retires el auto. No se realizó ningún cobro.', 'Bring this card when you pick up the car. No charge was made.')}</p></div>`;
  const page = publicPage(`<div class="pub-head">${pubLogo(d)}<h1>${L('Hola', 'Hi')} ${esc(d.first_name)}</h1><p>${esc(d.company)} · ${d.branded ? pubCode(d) : `${L('Reserva', 'Booking')} ${esc(d.code)}`}</p></div>
    <form class="card qr" id="card-form" autocomplete="on">
      <p style="margin:0">${L('Dejá los datos de la tarjeta con la que vas a retirar el auto. <b>No se te cobra nada.</b>', 'Leave the details of the card you will use to pick up the car. <b>You will not be charged.</b>')}${d.deposit ? ` ${L(`La garantía de ${money(d.deposit)} se toma al retirar.`, `The ${money(d.deposit)} deposit is taken at pick-up.`)}` : ''}</p>
      ${d.card ? `<p class="notice">${L('Ya dejaste', 'You already left')} ${esc(d.card.brand)} ${L('terminada en', 'ending in')} ${esc(d.card.last4)}. ${L('Si cargás otra, reemplaza a esa.', 'A new one replaces it.')}</p>` : ''}
      <label>${L('Titular, como figura en la tarjeta', 'Cardholder, as shown on the card')}<input name="holder" required maxlength="80" autocomplete="cc-name"/></label>
      <label>${L('Número de tarjeta', 'Card number')}<input id="card-number" required inputmode="numeric" maxlength="23" autocomplete="cc-number" placeholder="0000 0000 0000 0000" data-notr/></label>
      <label>${L('Vencimiento (MM/AA)', 'Expiry (MM/YY)')}<input name="exp" required maxlength="5" inputmode="numeric" autocomplete="cc-exp" placeholder="MM/AA" data-notr/></label>
      <label class="check"><input type="checkbox" name="accepted" required/> ${L('Es mi tarjeta y la voy a presentar al retirar el auto', 'This is my card and I will present it at pick-up')}</label>
      <button class="btn primary big" type="submit">${L('Guardar', 'Save')}</button>
      <small class="muted">${L('Por seguridad guardamos solo el titular, la marca, los últimos 4 dígitos y el vencimiento. El número completo no se guarda y no te pedimos el código de seguridad.', 'For security we only keep the cardholder, the brand, the last 4 digits and the expiry. The full number is not stored and we do not ask for the security code.')}</small>
      <p class="error" id="card-err"></p>
    </form>`);
  const form = $('#card-form', page);
  const number = $('#card-number', page);
  number.addEventListener('input', () => (number.value = number.value.replace(/\D/g, '').replace(/(\d{4})(?=\d)/g, '$1 ')));
  form.exp.addEventListener('input', () => (form.exp.value = form.exp.value.replace(/\D/g, '').replace(/^(\d{2})(\d)/, '$1/$2')));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#card-err', page);
    err.textContent = '';
    const digits = number.value.replace(/\D/g, '');
    if (!cardNumberOk(digits)) {
      err.textContent = L('Revisá el número de la tarjeta', 'Check the card number');
      return;
    }
    const btn = $('[type=submit]', form);
    btn.disabled = true;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ holder: form.holder.value, exp: form.exp.value, accepted: form.accepted.checked, brand: cardBrand(digits), last4: digits.slice(-4) }),
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || `Error ${res.status}`);
      form.outerHTML = done(r.card);
      window.scrollTo(0, 0);
    } catch (ex) {
      err.textContent = ex.message;
      btn.disabled = false;
    }
  });
}

/** /pagos/<código>: el chofer ve lo que le toca pagar y sube el comprobante. Cuenta cuando la agencia lo confirma. */
async function payProofsPage() {
  const url = `/api/public/entrega/pagos/${encodeURIComponent(location.pathname.split('/')[2] || '')}`;
  let d;
  try {
    const res = await fetch(url + empresaQuery());
    d = await res.json();
    if (!res.ok) throw new Error(d.error);
  } catch {
    linkGone('Tus pagos');
    return;
  }
  state.settings = { ...state.settings, currency: d.currency, locale: d.locale };
  document.title = `${d.company} · Tus pagos`;
  const word = { dia: 'por día', semana: 'por semana', mes: 'por mes', '12h': 'por turno' }[d.period] || '';
  const STATUS = { pendiente: ['En revisión', 'muted'], confirmado: ['Confirmado ✓', 'ok'], rechazado: ['Rechazado', 'error'] };
  const render = () => {
    const waiting = d.proofs.filter((p) => p.status === 'pendiente').reduce((a, p) => a + p.amount, 0);
    const detail = (d.breakdown || []).some((g) => g.key !== 'alquiler') ? `<div>${d.breakdown.map((g) => `<small>• ${esc(g.label)}${g.km ? ` (${num(g.km)} km)` : ''}: <b>${money(g.amount)}</b></small>`).join('<br>')}</div>` : '';
    const balance =
      d.pending > 0.005
        ? d.due_today < d.pending - 0.005
          ? `<p class="pub-big ${d.due_today > 0.005 ? 'error' : 'ok'}">${d.due_today > 0.005 ? `Debés hasta hoy ${money(d.due_today)}` : 'Hasta hoy estás al día'}</p>${detail}<small>Con lo que falta de la semana: <b>${money(d.pending)}</b></small>`
          : `<p class="pub-big error">Te toca pagar ${money(d.pending)}</p>${detail}`
        : `<p class="pub-big ok">${d.paid_until ? `Tenés pagado hasta el ${fmtDT(d.paid_until)}` : 'Estás al día'}</p>${d.pending < -0.005 ? `<small class="muted">Saldo a favor: ${money(-d.pending)}</small>` : ''}`;
    return `<div class="pub-head"><h1>Hola ${esc(d.first_name)}</h1><p>${esc(d.company)} · ${esc(d.plate || d.code)}</p></div>
      <div class="card stack">${balance}
        ${(d.plans || []).map((p) => `<small>Plan de pagos (${esc(p.description)}): vas <b>${p.charged} de ${p.installments}</b> cuotas de ${money(p.each)}.</small>`).join('')}
        ${d.rate ? `<small class="muted">Tu alquiler: ${money(d.rate)} ${word}.</small>` : ''}
        ${d.week ? `<small>Pagando la semana adelantada desde el ${fmtD(d.week.from)}: ${money(d.week.net)} (${d.week.pct}% menos).</small>` : ''}
        ${waiting ? `<small class="muted">Tenés ${money(waiting)} en revisión: cuando la agencia lo confirme, se descuenta de lo que debés.</small>` : ''}
      </div>
      <form class="card qr" id="pp-form">
        <h2>Subir comprobante</h2>
        <label>Importe que transferiste<input name="amount" type="number" min="1" step="0.01" required inputmode="decimal"/></label>
        <label>¿A qué cuenta?<select name="method" required>${d.methods.length > 1 ? '<option value=""></option>' : ''}${d.methods.map((m) => `<option>${esc(m)}</option>`).join('')}</select></label>
        <label>Foto o PDF del comprobante<input name="file" type="file" accept="image/*,application/pdf" required/><button class="btn" type="button" data-camera style="margin-top:6px">📷 Sacar foto</button></label>
        <button class="btn primary big" type="submit">Enviar</button>
        <p class="error" id="pp-err" role="status"></p>
      </form>
      ${
        d.proofs.length
          ? `<div class="card"><h2>Lo que subiste</h2>${d.proofs
              .map((p) => `<p>${fmtDT(p.created_at)} · ${esc(p.method)} · <b>${money(p.amount)}</b> · <span class="${STATUS[p.status][1]}">${STATUS[p.status][0]}</span>${p.reason ? ` <small class="muted">(${esc(p.reason)})</small>` : ''}</p>`)
              .join('')}</div>`
          : ''
      }`;
  };
  const page = publicPage(render());
  const bind = () => {
    const form = $('#pp-form', page);
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#pp-err', page);
      const btn = $('[type=submit]', form);
      const f = form.file.files[0];
      err.textContent = '';
      btn.disabled = true;
      btn.textContent = 'Enviando…';
      try {
        const blob = f.type === 'application/pdf' ? f : await shrinkImage(f);
        const q = `${empresaQuery() ? `${empresaQuery()}&` : '?'}amount=${encodeURIComponent(form.amount.value)}&method=${encodeURIComponent(form.method.value)}`;
        const res = await fetch(url + q, { method: 'POST', headers: { 'Content-Type': blob.type || f.type || 'application/octet-stream' }, body: blob });
        const r = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(r.error || 'No se pudo enviar. Probá de nuevo.');
        d = r;
        page.innerHTML = render();
        page.appendChild(languageSwitch());
        page.insertAdjacentHTML('afterbegin', '<p class="notice ok">Recibimos tu comprobante. Cuando la agencia lo confirme, se descuenta de lo que debés.</p>');
        window.scrollTo(0, 0);
        bind();
      } catch (ex) {
        err.textContent = ex.message;
        btn.disabled = false;
        btn.textContent = 'Enviar';
      }
    });
  };
  bind();
}

const PUBLIC_PAGES = { '/reservar': bookingPage, '/como-funciona': howItWorksPage };
const TOKEN_PAGES = [[/^\/hotel\/[\w-]+$/, hotelPage], [/^\/firmar\/[\w-]+$/, signPage], [/^\/fotos\/[\w-]+$/, photosPage], [/^\/devolucion\/[\w-]+$/, returnPage], [/^\/datos\/[\w-]+$/, docsPage],[/^\/tarjeta\/[\w-]+$/, cardPage], [/^\/pagos\/[\w-]+$/, payProofsPage]];
const publicPath = location.pathname.replace(/\/+$/, '');
(PUBLIC_PAGES[publicPath] || (TOKEN_PAGES.find(([re]) => re.test(publicPath)) || [])[1] || startSession)();
