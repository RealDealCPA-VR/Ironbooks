/**
 * PDF renderer for OPEN-ITEM customer statements (QB "Open Item" format).
 *
 * Lives next to the export routes (not lib/pdf — owned by another package).
 * Mirrors lib/pdf/statement.ts styling: pdf-lib + standard Helvetica, US
 * Letter portrait, purple statement accent. Adds the QB aging summary footer
 * (Current / 1-30 / 31-60 / 61-90 / 90+).
 */
import { PDFDocument, StandardFonts, rgb, PageSizes, type PDFImage } from 'pdf-lib';
import type { OpenItemStatement } from '@/lib/services/statements';
import { stampSandbox } from '@/lib/pdf/sandboxStamp';

function fmt(value: string | number): string {
  const n = typeof value === 'string' ? parseFloat(value) : value;
  if (isNaN(n)) return '$0.00';
  return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(n);
}

function fmtDate(iso: string): string {
  try {
    return new Date(iso + 'T00:00:00').toLocaleDateString('en-US', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
    });
  } catch {
    return iso;
  }
}

function trunc(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max - 1) + '…';
}

const PAGE_W = PageSizes.Letter[0];
const PAGE_H = PageSizes.Letter[1];
const MARGIN_L = 48;
const MARGIN_R = PAGE_W - 48;
const CONTENT_W = MARGIN_R - MARGIN_L;

const COLOR_NAVY = rgb(0.09, 0.13, 0.27);
const COLOR_LIGHT = rgb(0.9, 0.92, 0.95);
const COLOR_BLACK = rgb(0, 0, 0);
const COLOR_GRAY = rgb(0.45, 0.45, 0.5);
const STOCK_PURPLE = rgb(0.45, 0.15, 0.75);
const COLOR_RED = rgb(0.75, 0.15, 0.15);

/** The company brand (lib/services/branding.ts loadBrand): logo above the name, accent color. */
export interface StatementBrand {
  logo?: { bytes: Uint8Array; mimeType: string } | null;
  color?: string | null;
}

export async function renderOpenItemStatementPdf(
  data: OpenItemStatement,
  companyName: string,
  brand?: StatementBrand | null,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  // Brand color in place of the stock purple; an unreadable logo is left off.
  let COLOR_PURPLE = STOCK_PURPLE;
  let COLOR_BAND = rgb(0.93, 0.88, 1.0); // the Total Due band: a light tint of the accent
  if (brand?.color && /^#[0-9a-fA-F]{6}$/.test(brand.color)) {
    const n = parseInt(brand.color.slice(1), 16);
    const ch = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => v / 255);
    COLOR_PURPLE = rgb(ch[0], ch[1], ch[2]);
    COLOR_BAND = rgb(ch[0] * 0.12 + 0.88, ch[1] * 0.12 + 0.88, ch[2] * 0.12 + 0.88);
  }
  let logo: PDFImage | null = null;
  if (brand?.logo && brand.logo.bytes.length > 0) {
    try {
      logo = /png/i.test(brand.logo.mimeType) ? await pdfDoc.embedPng(brand.logo.bytes) : await pdfDoc.embedJpg(brand.logo.bytes);
    } catch {
      logo = null;
    }
  }
  const regular = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const bold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  let page = pdfDoc.addPage([PAGE_W, PAGE_H]);

  let cursor = PAGE_H - 48;

  function drawRule(y: number, color = COLOR_LIGHT, thickness = 0.75) {
    page.drawLine({ start: { x: MARGIN_L, y }, end: { x: MARGIN_R, y }, thickness, color });
  }
  function drawRight(text: string, x: number, y: number, font = regular, size = 9, color = COLOR_BLACK) {
    const w = font.widthOfTextAtSize(text, size);
    page.drawText(text, { x: x - w, y, font, size, color });
  }

  // ---- Header ----
  // The logo sits above the company name; the title stays level with the name.
  if (logo) {
    const scale = Math.min(110 / logo.width, 56 / logo.height, 1);
    const h = logo.height * scale;
    page.drawImage(logo, { x: MARGIN_L, y: cursor + 18 - h, width: logo.width * scale, height: h });
    cursor -= h + 6;
  }
  page.drawText(trunc(companyName, 40), { x: MARGIN_L, y: cursor, font: bold, size: 22, color: COLOR_NAVY });
  drawRight('STATEMENT (OPEN ITEM)', MARGIN_R, cursor, bold, 16, COLOR_PURPLE);
  cursor -= 22;
  drawRight(`As of ${fmtDate(data.asOf)}`, MARGIN_R, cursor, regular, 10, COLOR_GRAY);
  cursor -= 14;

  // ---- Customer block ----
  page.drawText('STATEMENT FOR', { x: MARGIN_L, y: cursor, font: bold, size: 8, color: COLOR_GRAY });
  cursor -= 14;
  page.drawText(trunc(data.customer.displayName, 45), { x: MARGIN_L, y: cursor, font: bold, size: 12, color: COLOR_NAVY });
  cursor -= 13;
  if (data.customer.companyName) {
    page.drawText(trunc(data.customer.companyName, 50), { x: MARGIN_L, y: cursor, font: regular, size: 10, color: COLOR_GRAY });
    cursor -= 13;
  }
  if (data.customer.email) {
    page.drawText(trunc(data.customer.email, 50), { x: MARGIN_L, y: cursor, font: regular, size: 9, color: COLOR_GRAY });
    cursor -= 13;
  }
  cursor -= 8;
  drawRule(cursor, COLOR_PURPLE, 1.5);
  cursor -= 18;

  // ---- Table header ----
  const COL_DATE = MARGIN_L;
  const COL_NUM = MARGIN_L + CONTENT_W * 0.16;
  const COL_DUE = MARGIN_L + CONTENT_W * 0.3;
  const COL_TOTAL = MARGIN_L + CONTENT_W * 0.58;
  const COL_DAYS = MARGIN_L + CONTENT_W * 0.74;
  const COL_BAL = MARGIN_R;
  const TH = 8;

  function drawTableHeader() {
    page.drawText('DATE', { x: COL_DATE, y: cursor, font: bold, size: TH, color: COLOR_GRAY });
    page.drawText('INVOICE #', { x: COL_NUM, y: cursor, font: bold, size: TH, color: COLOR_GRAY });
    page.drawText('DUE DATE', { x: COL_DUE, y: cursor, font: bold, size: TH, color: COLOR_GRAY });
    drawRight('AMOUNT', COL_TOTAL, cursor, bold, TH, COLOR_GRAY);
    drawRight('DAYS PAST DUE', COL_DAYS, cursor, bold, TH, COLOR_GRAY);
    drawRight('OPEN BALANCE', COL_BAL, cursor, bold, TH, COLOR_GRAY);
    cursor -= 6;
    drawRule(cursor);
    cursor -= 14;
  }

  function startContinuationPage(withTableHeader: boolean) {
    page = pdfDoc.addPage([PAGE_W, PAGE_H]);
    cursor = PAGE_H - 48;
    page.drawText(`${trunc(data.customer.displayName, 45)} — Statement (continued)`, {
      x: MARGIN_L,
      y: cursor,
      font: bold,
      size: 10,
      color: COLOR_NAVY,
    });
    drawRight(`As of ${fmtDate(data.asOf)}`, MARGIN_R, cursor, regular, 9, COLOR_GRAY);
    cursor -= 12;
    drawRule(cursor, COLOR_PURPLE, 1);
    cursor -= 18;
    if (withTableHeader) drawTableHeader();
  }

  drawTableHeader();

  const ROW_H = 15;
  const ROW_MIN_Y = 72; // leave room for "(continued on next page)" above the footer rule (y=46)
  const SUMMARY_MIN_Y = 148; // TOTAL DUE band + aging boxes need ~84pt above the footer rule

  // ---- Rows ----
  if (data.lines.length === 0) {
    page.drawText('No open invoices — account is current.', {
      x: MARGIN_L, y: cursor, font: regular, size: 10, color: COLOR_GRAY,
    });
    cursor -= ROW_H;
  } else {
    let idx = 0;
    for (const line of data.lines) {
      if (cursor < ROW_MIN_Y) {
        page.drawText('(continued on next page)', { x: MARGIN_L, y: cursor, font: regular, size: 8, color: COLOR_GRAY });
        startContinuationPage(true);
      }
      if (idx % 2 === 0) {
        page.drawRectangle({
          x: MARGIN_L - 4, y: cursor - 3, width: CONTENT_W + 8, height: ROW_H + 1,
          color: rgb(0.96, 0.96, 0.99),
        });
      }
      page.drawText(fmtDate(line.date), { x: COL_DATE, y: cursor, font: regular, size: 9, color: COLOR_BLACK });
      page.drawText(shortDocLabel(line), { x: COL_NUM, y: cursor, font: regular, size: 9, color: COLOR_BLACK });
      page.drawText(fmtDate(line.dueDate), { x: COL_DUE, y: cursor, font: regular, size: 9, color: COLOR_GRAY });
      drawRight(fmt(line.total), COL_TOTAL, cursor, regular, 9, COLOR_BLACK);
      drawRight(
        line.daysPastDue > 0 ? String(line.daysPastDue) : '—',
        COL_DAYS, cursor, regular, 9, line.daysPastDue > 0 ? COLOR_RED : COLOR_GRAY,
      );
      drawRight(fmt(line.balanceDue), COL_BAL, cursor, bold, 9, COLOR_NAVY);
      cursor -= ROW_H;
      drawRule(cursor + 2, COLOR_LIGHT, 0.4);
      cursor -= 3;
      idx++;
    }
  }

  // ---- Total due + aging summary (kept together on the final page) ----
  if (cursor < SUMMARY_MIN_Y) {
    page.drawText('(continued on next page)', { x: MARGIN_L, y: cursor, font: regular, size: 8, color: COLOR_GRAY });
    startContinuationPage(false);
  }
  cursor -= 4;
  page.drawLine({ start: { x: MARGIN_L, y: cursor }, end: { x: MARGIN_R, y: cursor }, thickness: 1.5, color: COLOR_NAVY });
  cursor -= 16;
  page.drawRectangle({ x: MARGIN_L - 4, y: cursor - 4, width: CONTENT_W + 8, height: 22, color: COLOR_BAND });
  page.drawText('TOTAL DUE', { x: COL_DATE, y: cursor + 2, font: bold, size: 10, color: COLOR_PURPLE });
  drawRight(fmt(data.totalDue), COL_BAL, cursor + 2, bold, 12, COLOR_PURPLE);
  cursor -= 34;

  // ---- Aging summary footer (QB statement aging boxes) ----
  const buckets: Array<[string, string]> = [
    ['CURRENT', data.aging.current],
    ['1-30 DAYS', data.aging.days1_30],
    ['31-60 DAYS', data.aging.days31_60],
    ['61-90 DAYS', data.aging.days61_90],
    ['OVER 90 DAYS', data.aging.days90Plus],
  ];
  const boxW = CONTENT_W / buckets.length;
  const boxH = 30;
  buckets.forEach(([label, amount], i) => {
    const x = MARGIN_L + i * boxW;
    page.drawRectangle({
      x, y: cursor - boxH, width: boxW, height: boxH,
      borderColor: COLOR_LIGHT, borderWidth: 0.75,
    });
    const lw = bold.widthOfTextAtSize(label, 6.5);
    page.drawText(label, { x: x + (boxW - lw) / 2, y: cursor - 10, font: bold, size: 6.5, color: COLOR_GRAY });
    const amt = fmt(amount);
    const aw = bold.widthOfTextAtSize(amt, 9);
    page.drawText(amt, {
      x: x + (boxW - aw) / 2, y: cursor - 23, font: bold, size: 9,
      color: i === 0 ? COLOR_NAVY : COLOR_RED,
    });
  });

  // ---- Footer (every page; include page numbers on multi-page statements) ----
  const FOOTER_Y = 36;
  const footerText = `${companyName}  —  Questions? Contact us regarding this statement.`;
  const ftW = regular.widthOfTextAtSize(footerText, 8);
  const allPages = pdfDoc.getPages();
  for (let i = 0; i < allPages.length; i++) {
    const p = allPages[i];
    p.drawLine({ start: { x: MARGIN_L, y: FOOTER_Y + 10 }, end: { x: MARGIN_R, y: FOOTER_Y + 10 }, thickness: 0.5, color: COLOR_LIGHT });
    if (allPages.length > 1) {
      p.drawText(trunc(footerText, 70), { x: MARGIN_L, y: FOOTER_Y, font: regular, size: 8, color: COLOR_GRAY });
      const pageLabel = `Page ${i + 1} of ${allPages.length}`;
      const plW = regular.widthOfTextAtSize(pageLabel, 8);
      p.drawText(pageLabel, { x: MARGIN_R - plW, y: FOOTER_Y, font: regular, size: 8, color: COLOR_GRAY });
    } else {
      p.drawText(footerText, {
        x: Math.max(MARGIN_L, (PAGE_W - ftW) / 2), y: FOOTER_Y, font: regular, size: 8, color: COLOR_GRAY,
      });
    }
  }

  await stampSandbox(pdfDoc); // printed from a sandbox copy: stamped SANDBOX
  return pdfDoc.save();
}

/** Short document column text: invoice number, "CM <no.>", "Pmt <ref>", "GJ #<no.>". */
function shortDocLabel(line: { type?: string; refNumber?: string; invoiceNumber: number }): string {
  const ref = line.refNumber || String(line.invoiceNumber || '');
  const text =
    line.type === 'credit_memo' ? `CM ${ref}` :
    line.type === 'payment' ? `Pmt ${ref}`.trim() :
    line.type === 'general_journal' ? ref :
    `#${ref}`;
  return text.slice(0, 15);
}
