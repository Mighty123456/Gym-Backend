const PDFDocument = require('pdfkit');
const { getBranding } = require('../utils/branding');
const { loadLogo } = require('./pdfService');

const DISCLAIMER = {
  diet: 'General fitness nutrition guidance only. Consult a doctor or registered dietitian if you have a medical condition, allergy, or are pregnant.',
  workout: 'General fitness guidance only. Warm up properly, use correct form, and consult a doctor before starting if you have any injury or medical condition.'
};

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '');

/**
 * Branded A4 PDF of a member's diet / workout plan, built on demand (nothing stored).
 * @returns {Promise<Buffer>}
 */
const generatePlanPDF = async (plan, member) => {
  const brand = await getBranding();
  const logo = await loadLogo(brand);
  const isDiet = plan.type !== 'workout';

  const doc = new PDFDocument({
    size: 'A4',
    margin: 40,
    bufferPages: true,
    info: { Title: `${plan.name} - ${brand.name}`, Author: brand.name, Subject: isDiet ? 'Diet Plan' : 'Workout Plan' }
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', resolve); doc.on('error', reject); });

  const dark = '#0f172a', accent = '#f59e0b', gray = '#64748b', light = '#f8fafc', border = '#e2e8f0';
  const W = doc.page.width, L = 40, R = W - 40, contentW = R - L;

  // ---- Header ----
  doc.rect(0, 0, W, 80).fill(dark);
  doc.rect(0, 76, W, 4).fill(accent);
  let logoDrawn = false;
  if (logo) {
    try { doc.image(logo, L, 14, { fit: [70, 52] }); logoDrawn = true; } catch (e) { /* text fallback */ }
  }
  const textX = logoDrawn ? L + 82 : L;
  doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(18)
    .text(brand.shortName, textX, 20, { width: 300, lineBreak: false, ellipsis: true });
  doc.fillColor('#cbd5e1').font('Helvetica').fontSize(9)
    .text([brand.phone, brand.email].filter(Boolean).join('  |  '), textX, 44, { width: 300, lineBreak: false, ellipsis: true });
  doc.fillColor(accent).font('Helvetica-Bold').fontSize(14)
    .text(isDiet ? 'DIET PLAN' : 'WORKOUT PLAN', L, 30, { width: contentW, align: 'right' });

  // ---- Member / plan box ----
  let y = 100;
  doc.roundedRect(L, y, contentW, 70, 8).fillAndStroke(light, border);
  doc.fillColor(dark).font('Helvetica-Bold').fontSize(15).text(plan.name, L + 14, y + 12, { width: contentW - 28 });
  const meta = [
    `Member: ${member?.name || '-'}`,
    plan.goal && `Goal: ${plan.goal}`,
    plan.summary && plan.summary
  ].filter(Boolean).join('   •   ');
  doc.fillColor(gray).font('Helvetica').fontSize(9.5).text(meta, L + 14, y + 34, { width: contentW - 28 });
  const dates = [`Assigned: ${fmtDate(plan.assignedAt)}`, plan.validTill && `Valid till: ${fmtDate(plan.validTill)}`].filter(Boolean).join('   •   ');
  doc.text(dates, L + 14, y + 50, { width: contentW - 28 });
  y += 88;

  // ---- Sections ----
  const ensureSpace = (h) => {
    if (y + h > doc.page.height - 70) { doc.addPage(); y = 50; }
  };
  for (const sec of plan.sections || []) {
    const items = (sec.items || []).filter(Boolean);
    doc.font('Helvetica').fontSize(10);
    const itemsH = items.reduce((h, it) => h + doc.heightOfString(`• ${it}`, { width: contentW - 28 }) + 3, 0);
    const notesH = sec.notes ? doc.heightOfString(sec.notes, { width: contentW - 28 }) + 6 : 0;
    const blockH = 30 + itemsH + notesH + 10;
    ensureSpace(Math.min(blockH, 300));

    doc.rect(L, y, 4, 22).fill(accent);
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(12).text(sec.title, L + 12, y + 4, { width: contentW - 140, lineBreak: false, ellipsis: true });
    if (sec.time) doc.fillColor(gray).font('Helvetica').fontSize(9.5).text(sec.time, L, y + 6, { width: contentW, align: 'right' });
    y += 28;
    doc.font('Helvetica').fontSize(10).fillColor('#1e293b');
    for (const it of items) {
      ensureSpace(16);
      doc.text(`• ${it}`, L + 14, y, { width: contentW - 28 });
      y = doc.y + 3;
    }
    if (sec.notes) {
      ensureSpace(16);
      doc.fillColor(gray).font('Helvetica-Oblique').fontSize(9).text(sec.notes, L + 14, y + 2, { width: contentW - 28 });
      y = doc.y + 4;
    }
    y += 10;
    doc.moveTo(L, y - 5).lineTo(R, y - 5).strokeColor(border).lineWidth(0.5).stroke();
  }

  // ---- General notes ----
  if (plan.notes) {
    ensureSpace(60);
    doc.fillColor(dark).font('Helvetica-Bold').fontSize(11).text('Trainer Notes', L, y);
    y = doc.y + 4;
    doc.fillColor('#1e293b').font('Helvetica').fontSize(10).text(plan.notes, L, y, { width: contentW });
    y = doc.y + 10;
  }

  // ---- Footer on every page: disclaimer + page number ----
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i++) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // footer sits below the normal margin; don't let pdfkit add a page
    const fy = doc.page.height - 50;
    doc.moveTo(L, fy - 6).lineTo(R, fy - 6).strokeColor(border).lineWidth(0.5).stroke();
    doc.fillColor(gray).font('Helvetica').fontSize(7.5)
      .text(DISCLAIMER[isDiet ? 'diet' : 'workout'], L, fy, { width: contentW - 60, lineBreak: true });
    doc.text(`Page ${i - range.start + 1} of ${range.count}`, L, fy, { width: contentW, align: 'right' });
  }

  doc.end();
  await done;
  return Buffer.concat(chunks);
};

module.exports = { generatePlanPDF, DISCLAIMER };
