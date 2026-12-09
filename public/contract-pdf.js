'use strict';

/*
 * Contrato de alquiler en PDF (A4), generado en el navegador con jsPDF + jsPDF-AutoTable.
 * Tiene los mismos datos que el contrato impreso: sirve antes de entregar el auto (pre-contrato)
 * y después, con los km, el combustible y los cargos reales.
 * Usa de app.js: state, money(), num(), locale(), taxName(), taxIdLabel(), contractTermsList(), choferesMode(), baseLabel(), looseCharges(), deductibleText(), companySigns(), signedDrivers() e invoiced().
 */
/** Con la app en inglés, todo lo que se escribe en el PDF pasa por tr() (i18n.js); en español no cambia nada. */
function localizePdf(doc) {
  if (LANG !== 'en') return doc;
  const text = doc.text.bind(doc);
  const split = doc.splitTextToSize.bind(doc);
  doc.text = (t, ...rest) => text(Array.isArray(t) ? t.map(trDoc) : trDoc(t), ...rest);
  doc.splitTextToSize = (t, ...rest) => split(trDoc(t), ...rest);
  return doc;
}
function localizeTable(opts) {
  if (LANG !== 'en') return opts;
  const cell = (c) => (c && typeof c === 'object' && 'content' in c ? { ...c, content: trDoc(c.content) } : trDoc(c));
  const out = { ...opts };
  for (const k of ['head', 'body']) if (opts[k]) out[k] = opts[k].map((row) => row.map(cell));
  return out;
}

function buildContractPdf(r, photos = []) {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const s = state.settings;
  const c = r.contract;
  const delivered = Boolean(c);
  const M = 12;
  const W = 210;
  const H = 297;
  const company = s.company_name || 'la Empresa';
  const ref = invoiced(r) ? `Factura N° ${c.number}` : delivered ? `Contrato N° ${c.number}` : `Reserva ${r.code}`;

  // Texto plano para el PDF (las funciones de la pantalla devuelven HTML).
  const txt = (v) => (v === null || v === undefined ? '' : String(v));
  const d = (v) => (v ? `${String(v).slice(8, 10)}/${String(v).slice(5, 7)}/${String(v).slice(0, 4)}` : '');
  const dt = (v) => (v ? `${d(v)} ${String(v).slice(11, 16)}` : '');
  const km = (v) => (v === null || v === undefined || v === '' ? '' : `${num(v)} km`);
  const fuel = (v) => (v === null || v === undefined || v === '' ? '___ /8' : `${v}/8`);
  const lastY = () => (doc.lastAutoTable ? doc.lastAutoTable.finalY : 0);

  const base = {
    theme: 'grid',
    styles: { fontSize: 8.5, cellPadding: 1.4, lineColor: [150, 150, 150], lineWidth: 0.2, textColor: [17, 17, 17], minCellHeight: 6 },
    margin: { left: M, right: M },
  };
  const kv = (y, rows) =>
    table({
      ...base,
      startY: y,
      body: rows,
      columnStyles: {
        0: { fontStyle: 'bold', fillColor: [240, 240, 240], cellWidth: 32 },
        2: { fontStyle: 'bold', fillColor: [240, 240, 240], cellWidth: 32 },
      },
    });
  const section = (title, y) => {
    doc.setFont('helvetica', 'bold').setFontSize(9).setTextColor(17);
    doc.text(title.toUpperCase(), M, y);
    doc.setDrawColor(17).setLineWidth(0.3).line(M, y + 1.2, W - M, y + 1.2);
    return y + 3;
  };
  const ensure = (y, need) => {
    if (y + need <= H - 16) return y;
    doc.addPage();
    return 16;
  };

  /* ---------- Hoja 1: datos ---------- */
  // Logo de la agencia (Configuración), a la izquierda del nombre: 16 mm de alto como mucho.
  let hx = M;
  if (/^data:image\/(png|jpeg)/.test(s.company_logo || '')) {
    const p = doc.getImageProperties(s.company_logo);
    const lh = 16;
    const lw = Math.min(40, (p.width / p.height) * lh);
    doc.addImage(s.company_logo, p.fileType, M, 8, lw, (p.height / p.width) * lw);
    hx = M + lw + 3;
  }
  doc.setFont('helvetica', 'bold').setFontSize(15).text(company, hx, 14);
  doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(60);
  const infoW = W - M - 62 - hx; // deja libre la columna del título, a la derecha
  const info = [txt(s.company_address), [txt(s.company_phone), s.company_tax_id ? `${taxIdLabel()} ${s.company_tax_id}` : ''].filter(Boolean).join(' · ')]
    .filter(Boolean)
    .flatMap((l) => doc.splitTextToSize(l, infoW))
    .slice(0, 7);
  doc.text(info, hx, 18.5);
  // Con dirección y teléfonos largos, la cabecera crece y lo de abajo se corre (con dos renglones queda como siempre).
  const headEnd = Math.max(28, 17 + info.length * 3.3);
  doc.setTextColor(17).setFont('helvetica', 'bold').setFontSize(10);
  // Ajuste invoice_naming: con el auto ya devuelto, el documento pasa a llamarse Factura.
  doc.text(invoiced(r) ? 'FACTURA' : delivered ? 'CONTRATO DE ALQUILER DE VEHÍCULO' : 'CONTRATO DE ALQUILER DE VEHÍCULO (PRE-CONTRATO)', W - M, 15, { align: 'right' });
  doc.setFont('helvetica', 'normal').setFontSize(8.5);
  doc.text(
    [delivered ? `N° ${c.number}` : 'Vehículo sin entregar todavía', `Reserva ${r.code} · Emitido ${new Date().toLocaleDateString(locale())}`],
    W - M,
    20,
    { align: 'right' },
  );
  doc.setLineWidth(0.6).line(M, headEnd, W - M, headEnd);

  // Avisos de la agencia (Configuración): recuadrados arriba de todo, así salen siempre en la primera hoja.

  const notes = String(s.contract_front_notes || '').trim();
  const gap = 4; // separación entre secciones
  let bodyTop = headEnd;
  if (notes) {
    doc.setFont('helvetica', 'bold').setFontSize(8);
    const lines = doc.splitTextToSize(notes, W - 2 * M - 5);
    const bh = lines.length * 3.5 + 3;
    doc.setDrawColor(17).setLineWidth(0.5).rect(M, headEnd + 2, W - 2 * M, bh);
    doc.setTextColor(17).text(lines, M + 2.5, headEnd + 5.8);
    bodyTop = headEnd + 2 + bh - 1;
  }

  let y = section(r.customer_no_drive ? 'Cliente (titular, no conduce)' : 'Cliente / conductor principal', bodyTop + 6);
  kv(y, [
    ['Nombre y apellido', txt(r.customer_name), 'Documento', r.customer_doc ? `${txt(docTypeOf(r.customer_doc_type))} ${r.customer_doc}` : ''],
    ['Domicilio', txt(r.customer_address), 'Teléfono', txt(r.customer_phone)],
    // Agencias con el contrato nuevo: sin email ni número de licencia.
    ...(partiesOn()
      ? [['Fecha de nac.', d(r.customer_birth_date), 'Licencia vence', d(r.customer_license_expiry)]]
      : [
          ['Email', txt(r.customer_email), 'Fecha de nac.', d(r.customer_birth_date)],
          ['Licencia N°', txt(r.customer_license), 'Vence', d(r.customer_license_expiry)],
        ]),
    ...(r.customer_workplace || r.customer_alt_contact ? [['Lugar de trabajo', txt(r.customer_workplace), 'Contacto alt.', txt(r.customer_alt_contact)]] : []),
    ...(r.customer_notes ? [['Notas del cliente', { content: txt(r.customer_notes), colSpan: 3 }]] : []),
  ]);
  if (r.holder) {
    y = section('Titular del contrato', lastY() + gap);
    kv(y, [
      ['Nombre', txt(r.holder.full_name), 'Documento', [r.holder.doc_type, r.holder.doc_number].filter(Boolean).join(' ')],
      ['Domicilio', txt(r.holder.address), 'Teléfono', txt(r.holder.phone)],
    ]);
  }

  if (choferesMode()) {
    y = section('Licencia profesional y garante', lastY() + gap);
    kv(y, [
      ['Clase de licencia', txt(r.customer_license_class), 'Trabaja con', txt(r.customer_work_apps)],
      ['Garante', txt(r.guarantor_name), 'Documento', txt(r.guarantor_doc)],
      ['Domicilio', txt(r.guarantor_address), 'Teléfono', txt(r.guarantor_phone)],
    ]);
  } else {
    // Los conductores cargados en la reserva; si no hay, queda el renglón en blanco para completar a mano.
    const drivers = (r.drivers || []).length ? r.drivers : [{}];
    y = section(r.customer_no_drive ? (drivers.length > 1 ? 'Conductores' : 'Conductor') : drivers.length > 1 ? 'Conductores adicionales' : 'Conductor adicional', lastY() + gap);
    kv(
      y,
      drivers.flatMap((x) => [
        ['Nombre y apellido', txt(x.full_name), 'Documento', [x.doc_type, x.doc_number].filter(Boolean).join(' ')],
        ['Licencia N°', txt(x.license_number), 'Vence', x.license_expiry ? d(x.license_expiry) : ''],
        ...(x.birth_date ? [['Fecha de nac.', d(x.birth_date), '', '']] : []),
      ]),
    );
  }

  const category = `${r.category_code} · ${r.category_name}`;
  // Funciones en prueba: al lado de la cuenta va el saldo con el que salió el auto.
  const outPanapass = proOn() && c && c.out_panapass !== null && c.out_panapass !== undefined ? ` · saldo ${money(c.out_panapass)}` : '';
  const panapass = panapassOn() && r.vehicle_panapass_number ? `${txt(r.vehicle_panapass_number)}${outPanapass}` : '';
  y = section('Vehículo y período', lastY() + gap);
  kv(y, [
    ['Marca y modelo', r.vehicle_plate ? `${txt(r.vehicle_brand)} ${txt(r.vehicle_model)}` : '', 'Placa', txt(r.vehicle_plate)],
    // Panamá: el cliente necesita la cuenta del Panapass para recargarla (sale del auto; si cambia, se edita el auto).
    // Va en el lugar de la categoría, que pasa al renglón de los días: así no suma un renglón.
    ['Color / año', r.vehicle_plate ? [r.vehicle_color, r.vehicle_year].filter(Boolean).join(' · ') : '', ...(panapass ? ['Cuenta Panapass', panapass] : ['Categoría', category])],
    ['Retiro', `${dt(r.pickup_at)} · ${txt(r.pickup_branch_name)}`, 'Devolución pactada', `${dt(r.return_at)} · ${txt(r.return_branch_name)}`],
    ['Días', panapass ? `${txt(r.days)} · Cat. ${category}` : txt(r.days), 'Vuelo / referencia', txt(r.flight)],
  ]);

  // Ajuste precontract_short: antes de entregar no se sabe qué auto sale; estos dos bloques van recién en el contrato.
  const shortPre = !delivered && String(state.settings.precontract_short) === '1';
  const back = c && c.in_at;
  y = lastY() + gap - 2;
  if (!shortPre) {
  y = section('Entrega y devolución del vehículo', lastY() + gap);
  table({
    ...base,
    startY: y,
    head: [['', 'Entrega', 'Devolución']],
    headStyles: { fillColor: [230, 230, 230], textColor: [17, 17, 17], fontStyle: 'bold' },
    body: [
      ['Fecha y hora', delivered ? dt(c.out_at) : '', back ? dt(c.in_at) : ''],
      ['Kilómetros', delivered ? km(c.out_km) : r.vehicle_km !== null && r.vehicle_km !== undefined ? `${km(r.vehicle_km)} (según flota, verificar)` : '', back ? km(c.in_km) : ''],
      ['Combustible', fuel(delivered ? c.out_fuel : r.vehicle_fuel), fuel(back ? c.in_fuel : null)],
    ],
    columnStyles: {
      0: { fontStyle: 'bold', fillColor: [240, 240, 240], cellWidth: 32 },
      1: { cellWidth: (W - 2 * M - 32) / 2 },
      2: { cellWidth: (W - 2 * M - 32) / 2 },
    },
  });

  // Diagrama del auto (visto desde arriba) para marcar daños, y observaciones.
  y = ensure(section('Estado del vehículo (marcar con X los daños)', lastY() + gap) + 2, 42);
  doc.setDrawColor(40).setLineWidth(0.5).roundedRect(M + 4, y + 4, 52, 26, 8, 8);
  doc.setLineWidth(0.25).setDrawColor(140);
  doc.roundedRect(M + 20, y + 8, 20, 18, 2, 2);
  doc.line(M + 17, y + 6, M + 15, y + 28).line(M + 43, y + 6, M + 45, y + 28);
  doc.setFillColor(40);
  for (const [wx, wy] of [[M + 9, y + 1.5], [M + 43, y + 1.5], [M + 9, y + 29.5], [M + 43, y + 29.5]]) doc.roundedRect(wx, wy, 8, 3, 1, 1, 'F');
  doc.setFont('helvetica', 'normal').setFontSize(6.5).setTextColor(90);
  doc.text('TRASERA', M + 1.5, y + 21, { angle: 90 });
  doc.text('FRENTE', M + 60, y + 11, { angle: -90 });
  doc.setTextColor(17);
  const nx = M + 70;
  const nw = W - M - nx;
  doc.setFontSize(7.5).setTextColor(80).text('Observaciones a la entrega:', nx, y + 1);
  doc.setDrawColor(150).rect(nx, y + 2, nw, 14);
  doc.text('Observaciones a la devolución:', nx, y + 19.5);
  doc.rect(nx, y + 20.5, nw, 14);
  doc.setTextColor(17).setFontSize(8);
  if (c && c.out_notes) doc.text(doc.splitTextToSize(c.out_notes, nw - 3).slice(0, 3), nx + 1.5, y + 5.5);
  if (c && c.in_notes) doc.text(doc.splitTextToSize(c.in_notes, nw - 3).slice(0, 3), nx + 1.5, y + 24);
  y += 36;
  }

  // Precio y pagos, lado a lado.
  y = ensure(section('Precio, pagos y garantía', y + 2), 50);
  const q = r.pricing || {};
  const extra = looseCharges(r);
  const priceRows = [
    ...(agreedRows(r) || [
    q.base !== undefined ? [`Alquiler ${baseLabel(q, r.days)}`, money(q.base)] : null,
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
    q.discount ? [`Descuento${q.discount_pct ? ` ${q.discount_pct}%` : ''}`, `- ${money(q.discount)}`] : null,
    ...taxRows(q),
    ]),
    [{ content: 'Total del alquiler', styles: { fontStyle: 'bold' } }, { content: money(r.total), styles: { fontStyle: 'bold' } }],
    ...(c && c.charges ? c.charges.lines.map((l) => [l.concept, money(l.amount)]) : []),
    ...extra.lines.map((l) => [l.concept, money(l.amount)]),
    ...(extra.final !== r.total ? [[{ content: 'Total final con cargos', styles: { fontStyle: 'bold' } }, { content: money(extra.final), styles: { fontStyle: 'bold' } }]] : []),
  ].filter(Boolean);
  const half = (W - 2 * M - 6) / 2;
  table({ ...base, startY: y, body: priceRows, margin: { left: M, right: W - M - half }, columnStyles: { 1: { halign: 'right', cellWidth: 30 } } });
  const leftEnd = lastY();
  table({
    ...base,
    startY: y,
    margin: { left: M + half + 6, right: M },
    body: [
      ['Pagado', money(r.balance.paid)],
      ['Saldo pendiente', money(r.balance.pending)],
      ['Garantía requerida', money(r.deposit)],
      ['Garantía recibida', money(r.balance.deposit_held)],
      ...r.extras
        .filter((x) => x.kind === 'seguro')
        .map((x) => ['Seguro', `${x.name}${deductibleText(x)}`]),
      ['Adicionales', r.extras.filter((x) => x.kind !== 'seguro').map((x) => x.name).join(', ') || '-'],
    ],
    // Ancho fijo para la primera columna: si no, un seguro de nombre largo se parte en muchos renglones.
    columnStyles: { 0: { fontStyle: 'bold', fillColor: [240, 240, 240], cellWidth: 34 }, 1: { halign: 'right' } },
  });
  y = Math.max(leftEnd, lastY()) + gap;

  // Conformidad y firmas.
  if (y + 31 > H - 13) y = ensure(y, H); // las firmas ocupan 31 mm: si no entran enteras, van a la hoja siguiente
  doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(17);
  doc.text(
    doc.splitTextToSize(
      'El Cliente declara haber leído y aceptado las condiciones generales que forman parte de este contrato y recibir el vehículo en el estado indicado.',
      W - 2 * M,
    ),
    M,
    y,
  );
  // Un lugar por cada conductor adicional que ya firmó; si ninguno firmó, el lugar en blanco de siempre.
  const drvLabels = signedDrivers(r).map((d) => `Conductor: ${d.name}`.slice(0, 34));
  signatures(y + 18, ['Firma del cliente', ...(drvLabels.length ? drvLabels : [choferesMode() ? 'Garante' : 'Conductor adicional']), ...(companySigns() ? [`Por ${company}`] : [])]);

  const frontPages = doc.getNumberOfPages();

  /* ---------- Hoja 2: condiciones generales ---------- */
  doc.addPage();
  doc.setFont('helvetica', 'bold').setFontSize(9).text(company, M, 14);
  doc.setFont('helvetica', 'normal').text(`Condiciones generales · ${ref}`, W - M, 14, { align: 'right' });
  doc.setLineWidth(0.6).setDrawColor(17).line(M, 16.5, W - M, 16.5);
  doc.setFont('helvetica', 'bold').setFontSize(10).text('CONDICIONES GENERALES DEL ALQUILER', M, 23);

  const colW = (W - 2 * M - 8) / 2;
  const top = 28;
  const bottom = H - 40;
  let col = 0;
  let cy = top;
  const lh = 3.3;
  doc.setFontSize(7.8);
  for (const t of contractTermsList(r)) {
    doc.setFont('helvetica', 'bold');
    const titleLines = t.title ? doc.splitTextToSize(t.title, colW) : [];
    doc.setFont('helvetica', 'normal');
    const bodyLines = doc.splitTextToSize(t.body, colW);
    const need = (titleLines.length + bodyLines.length) * lh + 2;
    if (cy + need > bottom) {
      if (col === 0) {
        col = 1;
        cy = top;
      } else {
        doc.addPage();
        col = 0;
        cy = 16;
      }
    }
    const x = M + col * (colW + 8);
    if (titleLines.length) {
      doc.setFont('helvetica', 'bold').text(titleLines, x, cy);
      cy += titleLines.length * lh;
    }
    doc.setFont('helvetica', 'normal').text(bodyLines, x, cy);
    cy += bodyLines.length * lh + 2;
  }
  signatures(H - 26, ['Firma del cliente (conformidad)', ...(companySigns() ? [`Por ${company}`] : [])]);

  /* ---------- Anexo: documentación del cliente y fotos del auto para la entrega ---------- */
  if (photos.length) {
    doc.addPage();
    doc.setFont('helvetica', 'bold').setFontSize(10).setTextColor(17).text('ANEXO: DOCUMENTACIÓN Y ESTADO DEL AUTO', M, 16);
    const gap = 6;
    const cw = (W - 2 * M - 2 * gap) / 3;
    const ch = 46;
    let py = 22;
    photos.forEach((p, i) => {
      const colN = i % 3;
      if (colN === 0 && i > 0) py += ch + 9;
      if (colN === 0 && py + ch + 8 > H - 14) {
        doc.addPage();
        py = 16;
      }
      const k = Math.min(cw / p.w, ch / p.h);
      const x = M + colN * (cw + gap);
      doc.addImage(p.src, 'JPEG', x + (cw - p.w * k) / 2, py + (ch - p.h * k) / 2, p.w * k, p.h * k);
      doc.setDrawColor(200).setLineWidth(0.2).rect(x, py, cw, ch);
      doc.setFont('helvetica', 'normal').setFontSize(7).setTextColor(70).text(doc.splitTextToSize(p.label, cw), x, py + ch + 3.5);
    });
  }

  // Funciones en prueba: la factura sale sólo con los datos del alquiler, sin condiciones ni documentación.
  if (invoiced(r) && proOn()) while (doc.getNumberOfPages() > frontPages) doc.deletePage(doc.getNumberOfPages());

  /* ---------- Pie de página ---------- */
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal').setFontSize(7).setTextColor(110);
    doc.text(`${company} · ${ref} · ${L(`Página ${i} de ${pages}`, `Page ${i} of ${pages}`)}`, W / 2, H - 7, { align: 'center' });
  }

  // Nombre de archivo sin acentos ni símbolos: algunos navegadores descartan los nombres con acentos.
  const safeName = `${invoiced(r) ? `${L('Factura', 'Invoice')} ${c.number}` : delivered ? `${L('Contrato', 'Agreement')} ${c.number}` : `${L('Pre-contrato', 'Pre-contract')} ${r.code}`} - ${r.customer_name}`
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w .-]/g, '')
    .trim();
  return { doc, filename: `${safeName}.pdf` };

  function signatures(sy, labels) {
    const gap = 8;
    const w = (W - 2 * M - gap * (labels.length - 1)) / labels.length;
    doc.setDrawColor(17).setLineWidth(0.3).setTextColor(17);
    labels.forEach((label, i) => {
      const x = M + i * (w + gap);
      doc.line(x, sy, x + w, sy);
      // Firma electrónica del cliente, si firmó este mismo contrato.
      const sig = r.signature && r.signature.signed_at && !r.signature.stale ? r.signature : null;
      if (sig && label.startsWith('Firma del cliente')) {
        doc.addImage(sig.image, 'PNG', x, sy - 12, 31, 11.5);
        doc.setFont('helvetica', 'normal').setFontSize(6).setTextColor(90).text(['Firma electrónica', `${sig.signed_at.slice(0, 16).replace('T', ' ')} UTC`, sig.hash.slice(0, 16)], x + 32, sy - 8);
        doc.setFontSize(7).setTextColor(17).text([sig.name, sig.doc], x + 15, sy + 9);
      }
      // Firma electrónica de un conductor adicional.
      const drv = label.startsWith('Conductor: ') ? signedDrivers(r).find((d) => `Conductor: ${d.name}`.slice(0, 34) === label) : null;
      if (drv) {
        doc.addImage(drv.image, 'PNG', x, sy - 12, Math.min(31, w), 11.5);
        doc.setFont('helvetica', 'normal').setFontSize(6).setTextColor(17).text([drv.doc || '', `${drv.signed_at.slice(0, 16).replace('T', ' ')} UTC`], x + 15, sy + 9);
      }
      doc.setFont('helvetica', 'normal').setFontSize(labels.length > 3 ? 6.5 : 8).text(label, x + w / 2, sy + 4, { align: 'center' });
      doc.setFontSize(7).setTextColor(90).text(label.startsWith('Por ') ? ['Aclaración:'] : ['Aclaración:', `${docWord()}:`], x, sy + 9);
      doc.setTextColor(17);
    });
  }
}

/**
 * Voucher de la reserva: una hoja con lo que el cliente necesita para retirar el auto.
 * Usa las mismas líneas que el mensaje de WhatsApp o email (voucherLines en app.js).
 */
function buildVoucherPdf(r) {
  const { jsPDF } = window.jspdf;
  const doc = localizePdf(new jsPDF({ unit: 'mm', format: 'a4' }));
  const table = (opts) => (typeof window.autoTable === 'function' ? window.autoTable(doc, localizeTable(opts)) : doc.autoTable(localizeTable(opts)));
  const s = state.settings;
  const M = 15;
  const W = 210;
  const v = voucherLines(r);

  doc.setFont('helvetica', 'bold').setFontSize(16).text(s.company_name || '', M, 20);
  doc.setFont('helvetica', 'normal').setFontSize(9).setTextColor(70);
  doc.text([s.company_address || '', [s.company_phone, s.company_tax_id ? `${taxIdLabel()} ${s.company_tax_id}` : ''].filter(Boolean).join(' · ')].filter(Boolean), M, 26);
  doc.setTextColor(17).setFont('helvetica', 'bold').setFontSize(12).text('VOUCHER DE RESERVA', W - M, 19, { align: 'right' });
  doc.setFontSize(18).text(r.code, W - M, 27, { align: 'right' });
  doc.setFont('helvetica', 'normal').setFontSize(9).text(v.statusLine, W - M, 32, { align: 'right' });
  doc.setLineWidth(0.6).line(M, 36, W - M, 36);

  // Una tabla por sección (reserva, cliente, alquiler, precio, garantía); los importes del precio van a la derecha.
  let y = 40;
  for (const sec of v.sections) {
    const isPrice = sec.title === 'Precio';
    table({
      theme: 'grid',
      startY: y,
      margin: { left: M, right: M },
      head: [[{ content: sec.title.toUpperCase(), colSpan: 2 }]],
      headStyles: { fillColor: [31, 41, 55], textColor: 255, fontSize: 8, cellPadding: 1.2 },
      styles: { fontSize: 9, cellPadding: 1.2, lineColor: [200, 200, 200], lineWidth: 0.2, textColor: [17, 17, 17] },
      columnStyles: isPrice ? { 0: { cellWidth: 'auto' }, 1: { halign: 'right', cellWidth: 45 } } : { 0: { fontStyle: 'bold', fillColor: [242, 244, 247], cellWidth: 40 } },
      // Total y saldo en negrita.
      didParseCell: (c) => {
        if (isPrice && c.section === 'body' && [tr('Total'), tr('Saldo a pagar')].includes(c.row.raw[0])) c.cell.styles.fontStyle = 'bold';
      },
      body: sec.rows,
    });
    y = doc.lastAutoTable.finalY + 3;
  }
  const para = (title, text) => {
    const lines = doc.setFont('helvetica', 'normal').setFontSize(9).splitTextToSize(text, W - 2 * M);
    if (y + 6 + lines.length * 4 > 280) {
      doc.addPage();
      y = 18;
    }
    doc.setFont('helvetica', 'bold').setFontSize(9.5).setTextColor(17).text(title, M, y + 3);
    doc.setFont('helvetica', 'normal').setFontSize(9).text(lines, M, y + 8);
    y += 10 + lines.length * 4;
  };
  para('Para retirar el auto', v.requirements);
  para('Cancelación y devoluciones', v.policy);
  if (v.company) para('Contacto', v.company);
  doc.setPage(1);
  doc.setFontSize(8).setTextColor(120).text(`Emitido el ${new Date().toLocaleDateString(locale())}. Presentá este voucher (impreso o en el celular) al retirar el vehículo.`, M, 290);
  return { doc, filename: `voucher-${r.code}.pdf` };
}

/** Descarga un archivo generado en el navegador. */
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
