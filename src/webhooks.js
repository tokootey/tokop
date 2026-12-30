'use strict';

const crypto = require('node:crypto');
const { getSetting } = require('./db');

/**
 * Notifica eventos de reservas al cotizador (u otro sistema) vía webhook saliente.
 * El cuerpo se firma con HMAC-SHA256 en el header X-Signature usando webhook_secret.
 * Es "fire and forget": nunca bloquea ni hace fallar la operación que lo dispara.
 */
/**
 * ¿La dirección apunta hacia adentro (el propio servidor o su red)? Una agencia podría leer por ahí lo que no le corresponde.
 * Mira todas las direcciones a las que resuelve el nombre.
 * shortcut: el nombre se resuelve acá y fetch lo vuelve a resolver; un DNS que cambie entre las dos veces lo saltea. Fijar la IP si hace falta.
 */
async function internal(url) {
  let dns, net;
  try {
    dns = require('node:dns').promises;
    net = require('node:net');
  } catch {
    return false; // demo del navegador: no hay servidor ni red interna que cuidar
  }
  const block = new net.BlockList();
  for (const [a, n] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16]]) block.addSubnet(a, n, 'ipv4');
  for (const [a, n] of [['::', 127], ['fc00::', 7], ['fe80::', 10]]) block.addSubnet(a, n, 'ipv6');
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const found = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  return found.some(({ address }) => {
    const v4 = address.replace(/^::ffff:/i, ''); // IPv4 escrita como IPv6
    return net.isIPv4(v4) ? block.check(v4, 'ipv4') : block.check(address, 'ipv6');
  });
}

function emit(db, event, data) {
  const url = getSetting(db, 'webhook_url');
  if (!url) return Promise.resolve(null);
  const body = JSON.stringify({ event, sent_at: new Date().toISOString(), data });
  const signature = crypto.createHmac('sha256', getSetting(db, 'webhook_secret') || '').update(body).digest('hex');
  const log = db.prepare('INSERT INTO webhook_log (event, url, status, response) VALUES (?, ?, ?, ?)');

  return internal(url)
    .then((bad) => {
      if (bad) throw new Error('No se manda: la dirección apunta hacia adentro del servidor');
      // redirect manual: una dirección de afuera no puede reenviar el aviso hacia adentro.
      return fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Event': event, 'X-Signature': signature },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
    })
    .then(async (res) => {
      const text = (await res.text()).slice(0, 500);
      log.run(event, url, res.status, text);
      return res.status;
    })
    .catch((err) => {
      try {
        log.run(event, url, 0, String(err.message || err).slice(0, 500));
      } catch {
        /* la base pudo cerrarse (tests) */
      }
      return 0;
    });
}

module.exports = { emit, internal };
