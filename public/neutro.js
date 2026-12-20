'use strict';

/*
 * Español de Panamá: la app está escrita con "tenés" y "elegí"; con el ajuste neutral_spanish sale "tienes" y "elige".
 * Lo usan las pantallas (i18n.js) y los mensajes que salen del servidor (src/whatsapp.js).
 * Es una lista de palabras y no una regla para no tocar nombres ni textos ajenos ("Andrés", "está", "recibí").
 * test/neutro.test.js avisa si aparece en la app una palabra que falta acá.
 */
const NEUTRO = Object.fromEntries(
  `abrí abre|achicá achica|activá activa|activalo actívalo|adjuntalo adjúntalo|agregá agrega|agregala agrégala|agregalas agrégalas|agregalo agrégalo
  andá ve|anulá anula|anotá anota|anotás anotas|apretá aprieta|arrastrá arrastra|asigná asigna|avisá avisa|avisale avísale|avisanos avísanos|borrá borra|buscá busca|buscalo búscalo
  cambiá cambia|cancelá cancela|cargá carga|cargalas cárgalas|cargalo cárgalo|cargalos cárgalos|cargás cargas|cerrá cierra|cobrale cóbrale|cobralo cóbralo
  completá completa|completalos complétalos|comunicate comunícate|conectá conecta|conectás conectas|configurá configura|confirmá confirma|confirmalo confírmalo|confirmás confirmas
  consultá consulta|contanos cuéntanos|copiá copia|copiala cópiala|copialo cópialo|corregí corrige|corregilas corrígelas|corregilo corrígelo|creala créala|creá crea
  debés debes|decí di|decinos dinos|dejá deja|dejalo déjalo|dejalos déjalos|dejanos déjanos|dejás dejas|descargá descarga|descargalo descárgalo|desmarcá desmarca
  destildá desmarca|destildás desmarcas|devolvé devuelve|devolvés devuelves|dibujá dibuja|dividilo divídelo|elegí elige|elegís eliges|elegilo elígelo|entrá entra|entregá entrega
  escribí escribe|escribile escríbele|escribinos escríbenos|esperá espera|evitá evita|fijate fíjate|filtrá filtra|firmá firma|firmalo fírmalo|firmás firmas
  grabalo grábalo|guardá guarda|guardalo guárdalo|guardás guardas|hacé haz|importá importa|indicá indica|ingresá ingresa|intentá intenta|leelo léelo
  mandá manda|mandala mándala|mandale mándale|mandalo mándalo|mandáselo mándaselo|mandanos mándanos|mandás mandas|marcá marca|mirá mira|mirás miras|necesitás necesitas|ofrecés ofreces
  pagá paga|pagala págala|pagalo págalo|pagás pagas|pasá pasa|pasale pásale|pasalos pásalos|pedí pide|pedile pídele|pedíselos pídeselos|pegá pega|pegala pégala|pegalas pégalas
  permití permite|podés puedes|poné pon|ponele ponle|ponelo ponlo|ponés pones|presentá presenta|probá prueba|probalo pruébalo|querés quieres|recargá recarga
  registrá registra|registralo regístralo|reservá reserva|respondé responde|retirás retiras|revisá revisa|revisalos revísalos|revisás revisas
  sabés sabes|sacá saca|sacale sácale|seleccioná selecciona|soltala suéltala|sos eres|subí sube|subila súbela|subilas súbelas|subís subes|sumá suma|sumalo súmalo
  tenés tienes|tocá toca|tocás tocas|traé trae|usá usa|usalo úsalo|usás usas|volvé vuelve|vos tú`
    .split(/[|\n]/)
    .map((p) => p.trim().split(' ')),
);
const NEUTRO_RE = new RegExp(`(?<![\\p{L}\\d])(con vos|(?:para|a|de|por) vos|${Object.keys(NEUTRO).join('|')})(?![\\p{L}\\d])`, 'giu');

function neutro(text) {
  return String(text)
    .replace(/Licencia de conducir N°/g, 'Licencia de conducir / cédula') // en Panamá la licencia lleva el número de la cédula
    .replace(NEUTRO_RE, (w) => {
      const l = w.toLowerCase();
      const t = l === 'con vos' ? 'contigo' : l.endsWith(' vos') ? l.replace('vos', 'ti') : NEUTRO[l];
      if (w.length > 1 && w === w.toUpperCase()) return t.toUpperCase();
      return w[0] === l[0] ? t : t[0].toUpperCase() + t.slice(1);
    });
}

if (typeof module !== 'undefined') module.exports = { neutro, NEUTRO };
