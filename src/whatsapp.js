'use strict';

const { getSettings } = require('./db');
const { fail } = require('./util');
const { neutro } = require('../public/neutro');

/** ¿La agencia conectó su WhatsApp? Por Callbell (con su clave) o por la Cloud API de Meta. Sin esto, los mensajes salen con el link wa.me de siempre. */
const configured = (s) => Boolean(s.callbell_token || (s.wa_phone_id && s.wa_token && s.wa_template));

/**
 * Manda un mensaje con la plantilla aprobada de la agencia, que tiene una sola variable ({{1}}) con el texto.
 * Meta no deja mandar texto libre a quien no escribió en las últimas 24 h: por eso va siempre por plantilla.
 * Con Callbell sale por la cuenta de la agencia: con plantilla si la tiene cargada; sin plantilla va el texto tal cual
 * (sirve para canales por QR o dentro de las 24 h).
 * `cobro` = [nombre, estado de cuenta]: si la agencia cargó la plantilla de cobro (wa_template_cobro), sale por esa,
 * que tiene el texto fijo y las dos variables (Meta la acepta como de utilidad; una sola variable libre la pasa a marketing).
 */
async function send(db, phone, text, cobro) {
  const s = getSettings(db);
  if (s.neutral_spanish === '1') text = neutro(text || '');
  if (!configured(s)) fail(400, 'WhatsApp no está conectado');
  const to = String(phone || '').replace(/\D/g, '');
  if (to.length < 8) fail(400, 'El cliente no tiene un WhatsApp válido');
  const callbell = Boolean(s.callbell_token);
  // Meta rechaza variables de plantilla con saltos de línea o tabulaciones.
  const flat = (t) => String(t || '').replace(/\s*\n\s*/g, ' · ').replace(/\s+/g, ' ').trim().slice(0, 900);
  const vars = !callbell && s.wa_template_cobro && cobro ? cobro.map(flat) : null;
  const body = callbell && !s.callbell_template ? String(text || '').trim().slice(0, 4000) : flat(text);
  if (!body) fail(400, 'Falta el mensaje');
  const url = callbell ? 'https://api.callbell.eu/v1/messages/send' : `https://graph.facebook.com/v21.0/${encodeURIComponent(s.wa_phone_id)}/messages`;
  const payload = callbell
    ? {
        to: `+${to}`,
        from: 'whatsapp',
        type: 'text',
        content: { text: body },
        ...(s.callbell_channel && { channel_uuid: s.callbell_channel }),
        // optin_contact: el cliente dejó su WhatsApp al reservar. Callbell lo exige para mandar plantillas.
        ...(s.callbell_template && { template_uuid: s.callbell_template, optin_contact: true }),
      }
    : {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: vars ? s.wa_template_cobro : s.wa_template,
          language: { code: s.wa_template_lang || 'es' },
          components: [{ type: 'body', parameters: (vars || [body]).map((t) => ({ type: 'text', text: t || '-' })) }],
        },
      };
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${callbell ? s.callbell_token : s.wa_token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    fail(502, 'No se pudo conectar con WhatsApp. Probá de nuevo o mandalo con el botón de siempre.');
  }
  const data = await res.json().catch(() => ({}));
  // Callbell devuelve el error como texto; Meta, como objeto.
  const why = typeof data.error === 'string' ? data.error : data.error && (data.error.error_data?.details || data.error.message);
  if (!res.ok) fail(502, `WhatsApp no lo mandó: ${why || res.status}`);
  return { id: callbell ? data.message && data.message.uuid : data.messages && data.messages[0] && data.messages[0].id };
}

/**
 * Link a la conversación del cliente en el panel de Callbell. Si el cliente todavía no está ahí, lo agrega como contacto.
 * null = no hay Callbell o no contestó: quien llama abre WhatsApp como siempre.
 */
async function chatUrl(db, phone, name) {
  const s = getSettings(db);
  const number = String(phone || '').replace(/\D/g, '');
  if (!s.callbell_token || number.length < 8) return null;
  const call = async (path, body) => {
    const res = await fetch(`https://api.callbell.eu/v1${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${s.callbell_token}`, 'Content-Type': 'application/json' },
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(8000),
    });
    const data = await res.json().catch(() => ({}));
    const contact = [].concat((data && data.contact) || [])[0] || {};
    const url = [contact.conversationHref, contact.href].find((u) => /^https:\/\/dash\.callbell\.eu\//.test(u || ''));
    return { url: res.ok ? url : undefined, status: res.status };
  };
  try {
    const found = await call(`/contacts/phone/${number}${s.callbell_channel ? `?channel_uuid=${encodeURIComponent(s.callbell_channel)}` : ''}`);
    if (found.url) return found.url;
    // Clave vencida, límite de pedidos o Callbell caído: no es que falte el contacto.
    if ([401, 403, 429].includes(found.status) || found.status >= 500) return null;
    const made = await call('/contacts', { source: 'whatsapp', identifier: number, name: String(name || '').trim() || number, ...(s.callbell_channel && { channel_uuid: s.callbell_channel }) });
    return made.url || null;
  } catch {
    return null;
  }
}

module.exports = { configured, send, chatUrl };
