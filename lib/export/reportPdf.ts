/**
 * Generic tabular PDF renderer for financial reports, built on pdf-lib
 * (already a dependency — also used by the statement PDFs).
 *
 * Renders: company name, report title, subtitle/date range, a column header
 * band repeated on every page, data rows (numeric columns right-aligned),
 * optional emphasized totals rows, page numbers, and a generated-at footer.
 * Supports portrait and landscape US Letter.
 */
import { PDFDocument, PDFFont, PDFImage, PDFPage, StandardFonts, rgb, type RGB } from 'pdf-lib';
import { stampSandbox } from '@/lib/pdf/sandboxStamp';

export interface PdfColumn {
  header: string;
  /** Right-align (money/qty) columns. */
  numeric?: boolean;
}

export type PdfCell = string | number | null | undefined;

export interface ReportPdfInput {
  title: string;
  /** Company name shown above the title. */
  company?: string;
  /** Subtitle / date-range line under the title. */
  subtitle?: string;
  columns: PdfColumn[];
  rows: PdfCell[][];
  /** Totals/footer rows rendered bold under a rule. */
  totals?: PdfCell[][];
  /** Landscape US Letter (792x612) instead of portrait (612x792). */
  landscape?: boolean;
  /** The report's notes ("only the first 50,000 lines…"), printed in full under the table. */
  notes?: string[];
  /**
   * The company brand (lib/services/branding.ts loadBrand): its logo prints at the top right of
   * the first page, and the title and heading rule take its color. Omitted or empty: the plain
   * report, exactly as before.
   */
  brand?: ReportBrand | null;
}

export interface ReportBrand {
  logo?: { bytes: Uint8Array; mimeType: string } | null;
  /** '#rrggbb' */
  color?: string | null;
}

/** Largest size the logo prints at, in points (about 1.9 x 0.6 inches). */
const LOGO_MAX_W = 136;
const LOGO_MAX_H = 44;

function brandColor(hex: string | null | undefined): RGB | null {
  if (!hex || !/^#[0-9a-fA-F]{6}$/.test(hex)) return null;
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

const LETTER: [number, number] = [612, 792];
const MARGIN = 40;
const HEADER_FONT_SIZE = 8.5;
const BODY_FONT_SIZE = 8.5;
const ROW_HEIGHT = 14;
const NAVY = rgb(0.1, 0.15, 0.3);
const GRAY = rgb(0.45, 0.48, 0.55);
const RULE = rgb(0.75, 0.78, 0.84);

function cellText(value: PdfCell): string {
  if (value === null || value === undefined) return '';
  return String(value);
}

/** Look-alikes for characters the standard (WinAnsi) fonts cannot draw. */
const PDF_STAND_INS: Record<string, string> = { '✓': 'X', '✔': 'X', '✗': 'x', '✘': 'x', '−': '-', '\u2009': ' ', '\u202F': ' ' };

const charsets = new WeakMap<PDFFont, Set<number>>();

/**
 * Text the font can draw: every character of its character set is kept (for Helvetica that is
 * WinAnsi: accented letters, en / em dashes, curly quotes, the euro sign, …), line breaks and
 * tabs become spaces, a check mark becomes X, anything else '?'. pdf-lib throws on a character
 * outside the font's encoding; keeping only Latin-1 instead turned every report's
 * "01/01/2026 – 03/31/2026" subtitle into "01/01/2026 ? 03/31/2026".
 */
export function pdfSafeText(text: string, font: PDFFont): string {
  let set = charsets.get(font);
  if (!set) {
    set = new Set(font.getCharacterSet());
    charsets.set(font, set);
  }
  let out = '';
  for (const ch of text) {
    if (ch === '\n' || ch === '\r' || ch === '\t') out += ' ';
    else if (set.has(ch.codePointAt(0)!)) out += ch;
    else out += PDF_STAND_INS[ch] ?? '?';
  }
  return out;
}

/**
 * Truncate text (with ellipsis) so it fits in maxWidth at the given size. The cut is found by
 * binary search: dropping one character at a time measured the whole string again per step
 * (quadratic), so a report with long memos took minutes to export (8,000 characters: 1.6 s for
 * ONE cell).
 */
export function fitText(text: string, font: Pick<PDFFont, 'widthOfTextAtSize' | 'getCharacterSet'>, size: number, maxWidth: number): string {
  // pdf-lib's WinAnsi encoder throws on characters outside the codepage — replace them rather
  // than fail the whole export.
  const t = pdfSafeText(text, font as PDFFont);
  if (font.widthOfTextAtSize(t, size) <= maxWidth) return t;
  // Longest prefix (at least one character) that fits with the ellipsis.
  let lo = 1;
  let hi = t.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (font.widthOfTextAtSize(`${t.slice(0, mid)}…`, size) <= maxWidth) lo = mid;
    else hi = mid - 1;
  }
  return `${t.slice(0, Math.max(1, lo))}…`;
}

/**
 * Break text into lines no wider than maxWidth, at spaces. A single word wider than the line is
 * cut where it stops fitting; nothing is dropped or shortened (a note is printed in full).
 */
export function wrapText(text: string, font: Pick<PDFFont, 'widthOfTextAtSize' | 'getCharacterSet'>, size: number, maxWidth: number): string[] {
  const fits = (t: string) => font.widthOfTextAtSize(t, size) <= maxWidth;
  const lines: string[] = [];
  let line = '';
  for (let word of pdfSafeText(text, font as PDFFont).split(' ').filter((w) => w !== '')) {
    if (line && fits(`${line} ${word}`)) {
      line = `${line} ${word}`;
      continue;
    }
    if (line) lines.push(line);
    while (!fits(word) && word.length > 1) {
      let n = word.length - 1;
      while (n > 1 && !fits(word.slice(0, n))) n--;
      lines.push(word.slice(0, n));
      word = word.slice(n);
    }
    line = word;
  }
  if (line) lines.push(line);
  return lines;
}

/** Smallest size an amount is drawn at when its column is too narrow for the normal size. */
const MIN_AMOUNT_FONT_SIZE = 5;
/** Space kept clear inside a column (drawRow draws into `width - CELL_INSET`). */
const CELL_INSET = 6;

type Measure = Pick<PDFFont, 'widthOfTextAtSize' | 'getCharacterSet'>;

/**
 * An amount is never cut short: "1,234,5…" reads as a number, and a wrong one. When it does not
 * fit at the normal size it is drawn smaller (down to MIN_AMOUNT_FONT_SIZE); below that it is
 * drawn whole at that size and runs over the column's left edge rather than lose digits.
 */
export function fitAmount(text: string, font: Measure, size: number, maxWidth: number): { text: string; size: number } {
  const t = pdfSafeText(text, font as PDFFont);
  const w = font.widthOfTextAtSize(t, size);
  if (w <= maxWidth || w === 0) return { text: t, size };
  return { text: t, size: Math.max(MIN_AMOUNT_FONT_SIZE, Math.floor(((size * maxWidth) / w) * 10) / 10) };
}

/**
 * Distribute the available width across columns, weighted by the wider of the header and the
 * longest cell, with a sane minimum per column.
 *
 * Amount columns come first: each is measured over EVERY row and the totals (in bold, as they are
 * drawn) and gets the width its widest amount needs, taken from the text columns, which can be
 * shortened with an ellipsis without changing what they say. The widths used to come from the
 * first 200 rows in the regular font, shared out in proportion: a wide memo column squeezed the
 * amount columns, and a grand total (the widest amount, last, in bold) was cut to "1,234,5…".
 */
export function computeColumnWidths(
  columns: PdfColumn[],
  rows: PdfCell[][],
  font: Measure,
  available: number,
  totals: PdfCell[][] = [],
  bold: Measure = font,
): number[] {
  const sample = rows.slice(0, 200);
  const widest = (i: number, from: PdfCell[][], f: Measure) => {
    let max = 0;
    for (const row of from) {
      const text = cellText(row[i]);
      if (!text) continue;
      const w = f.widthOfTextAtSize(pdfSafeText(text, f as PDFFont), BODY_FONT_SIZE);
      if (w > max) max = w;
    }
    return max;
  };
  const header = (i: number) => bold.widthOfTextAtSize(pdfSafeText(columns[i].header, bold as PDFFont), HEADER_FONT_SIZE);
  const weights = columns.map((col, i) => {
    const max = Math.max(header(i), widest(i, col.numeric ? rows : sample, font), widest(i, totals, bold));
    return Math.min(max + 10, available); // padding; cap runaway columns
  });
  const totalWeight = weights.reduce((s, w) => s + w, 0) || 1;
  const minWidth = Math.min(45, available / columns.length);
  let widths = weights.map((w) => Math.max(minWidth, (w / totalWeight) * available));
  // Re-normalize after the min-width clamp so the table still fits the page.
  const sum = widths.reduce((s, w) => s + w, 0);
  if (sum > available) widths = widths.map((w) => (w / sum) * available);

  // What each amount column needs for its widest amount (not its header: a header may be cut).
  const need = columns.map((col, i) =>
    col.numeric ? Math.max(widest(i, rows, font), widest(i, totals, bold)) + CELL_INSET + 1 : 0,
  );
  let short = 0;
  for (let i = 0; i < columns.length; i++) if (need[i] > widths[i]) short += need[i] - widths[i];
  if (short > 0) {
    // Room the text columns can give up (down to the minimum), then the amount columns that
    // have more than they need.
    const spare = columns.map((col, i) => (col.numeric ? Math.max(0, widths[i] - need[i]) : Math.max(0, widths[i] - minWidth)));
    let given = 0;
    const give = (isNumeric: boolean) => {
      const pool = spare.reduce((s2, v, i) => (Boolean(columns[i].numeric) === isNumeric ? s2 + v : s2), 0);
      if (pool <= 0 || short <= 0) return;
      const take = Math.min(pool, short);
      for (let i = 0; i < columns.length; i++) {
        if (Boolean(columns[i].numeric) !== isNumeric || spare[i] <= 0) continue;
        widths[i] -= (spare[i] / pool) * take;
      }
      short -= take;
      given += take;
    };
    give(false);
    give(true);
    // Hand what was freed to the amount columns that are short, in proportion to what they lack.
    const lack = columns.map((_, i) => Math.max(0, need[i] - widths[i]));
    const lacking = lack.reduce((s2, v) => s2 + v, 0);
    if (lacking > 0) for (let i = 0; i < columns.length; i++) widths[i] += (lack[i] / lacking) * Math.min(given, lacking);
  }
  return widths;
}

export async function buildReportPdf(input: ReportPdfInput): Promise<Uint8Array> {
  if (!input.columns?.length) throw new Error('buildReportPdf requires at least one column.');

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);

  const [pw, ph] = input.landscape ? [LETTER[1], LETTER[0]] : LETTER;
  const available = pw - MARGIN * 2;
  const widths = computeColumnWidths(input.columns, input.rows, font, available, input.totals ?? [], bold);
  // X offset of each column's left edge.
  const xOffsets: number[] = [];
  let acc = MARGIN;
  for (const w of widths) {
    xOffsets.push(acc);
    acc += w;
  }

  let page: PDFPage = doc.addPage([pw, ph]);
  let y = ph - MARGIN;

  // Brand: an unreadable logo is left off rather than failing the report.
  const accent = brandColor(input.brand?.color) ?? NAVY;
  let logo: PDFImage | null = null;
  const logoFile = input.brand?.logo;
  if (logoFile && logoFile.bytes.length > 0) {
    try {
      logo = /png/i.test(logoFile.mimeType) ? await doc.embedPng(logoFile.bytes) : await doc.embedJpg(logoFile.bytes);
    } catch {
      logo = null;
    }
  }

  const drawColumnHeaders = () => {
    input.columns.forEach((col, i) => {
      const text = fitText(col.header, bold, HEADER_FONT_SIZE, widths[i] - 6);
      const tw = bold.widthOfTextAtSize(text, HEADER_FONT_SIZE);
      const x = col.numeric ? xOffsets[i] + widths[i] - 3 - tw : xOffsets[i];
      page.drawText(text, { x, y, size: HEADER_FONT_SIZE, font: bold, color: NAVY });
    });
    y -= 5;
    page.drawLine({
      start: { x: MARGIN, y },
      end: { x: pw - MARGIN, y },
      thickness: 0.8,
      color: accent,
    });
    y -= ROW_HEIGHT - 4;
  };

  const newPage = () => {
    page = doc.addPage([pw, ph]);
    y = ph - MARGIN;
    drawColumnHeaders();
  };

  // --- First-page report header -------------------------------------------
  // The logo sits at the top right; the heading text keeps clear of it.
  const headerTop = y;
  let logoBottom = y;
  let headingWidth = available;
  if (logo) {
    const scale = Math.min(LOGO_MAX_W / logo.width, LOGO_MAX_H / logo.height, 1);
    const w = logo.width * scale;
    const h = logo.height * scale;
    page.drawImage(logo, { x: pw - MARGIN - w, y: headerTop + 10 - h, width: w, height: h });
    logoBottom = headerTop + 10 - h;
    headingWidth = available - w - 16;
  }
  if (input.company) {
    page.drawText(fitText(input.company, bold, 10, headingWidth), {
      x: MARGIN, y, size: 10, font: bold, color: GRAY,
    });
    y -= 16;
  }
  page.drawText(fitText(input.title, bold, 16, headingWidth), {
    x: MARGIN, y, size: 16, font: bold, color: accent,
  });
  y -= 16;
  if (input.subtitle) {
    page.drawText(fitText(input.subtitle, font, 9.5, headingWidth), {
      x: MARGIN, y, size: 9.5, font, color: GRAY,
    });
    y -= 14;
  }
  // A tall logo beside a short heading: the table starts below both.
  y = Math.min(y, logoBottom - 6);
  y -= 8;
  drawColumnHeaders();

  // --- Rows -----------------------------------------------------------------
  const drawRow = (cells: PdfCell[], emphasized: boolean) => {
    if (y < MARGIN + ROW_HEIGHT) newPage();
    const f = emphasized ? bold : font;
    input.columns.forEach((col, i) => {
      const raw = cellText(cells[i]);
      if (!raw) return;
      // Text is shortened with an ellipsis; an amount never is (fitAmount draws it smaller).
      const fitted = col.numeric
        ? fitAmount(raw, f, BODY_FONT_SIZE, widths[i] - CELL_INSET)
        : { text: fitText(raw, f, BODY_FONT_SIZE, widths[i] - CELL_INSET), size: BODY_FONT_SIZE };
      const tw = f.widthOfTextAtSize(fitted.text, fitted.size);
      const x = col.numeric ? xOffsets[i] + widths[i] - 3 - tw : xOffsets[i];
      page.drawText(fitted.text, { x, y, size: fitted.size, font: f, color: NAVY });
    });
    y -= ROW_HEIGHT;
  };

  for (const row of input.rows) drawRow(row, false);

  if (input.totals?.length) {
    if (y < MARGIN + ROW_HEIGHT * (input.totals.length + 1)) newPage();
    page.drawLine({
      start: { x: MARGIN, y: y + ROW_HEIGHT - 4 },
      end: { x: pw - MARGIN, y: y + ROW_HEIGHT - 4 },
      thickness: 0.8,
      color: RULE,
    });
    for (const row of input.totals) drawRow(row, true);
  }

  // --- Notes ----------------------------------------------------------------
  // What the screen shows under the report (a list cut short, a basis caveat): in full, wrapped
  // across the page, so a printed report never looks more complete than it is.
  const notes = (input.notes ?? []).filter((n) => typeof n === 'string' && n.trim() !== '');
  if (notes.length > 0) {
    const NOTE_SIZE = 8;
    const NOTE_LINE = 11;
    y -= 4;
    for (const note of notes) {
      for (const line of wrapText(note, font, NOTE_SIZE, available)) {
        if (y < MARGIN + NOTE_LINE) {
          page = doc.addPage([pw, ph]);
          y = ph - MARGIN;
        }
        page.drawText(line, { x: MARGIN, y, size: NOTE_SIZE, font, color: GRAY });
        y -= NOTE_LINE;
      }
      y -= 3;
    }
  }

  // --- Page numbers + footer (second pass, page count is now known) --------
  const pages = doc.getPages();
  const generated = `Generated ${new Date().toLocaleDateString('en-US')}`;
  pages.forEach((p, i) => {
    const label = `Page ${i + 1} of ${pages.length}`;
    p.drawText(label, {
      x: pw - MARGIN - font.widthOfTextAtSize(label, 8),
      y: MARGIN / 2,
      size: 8,
      font,
      color: GRAY,
    });
    p.drawText(generated, { x: MARGIN, y: MARGIN / 2, size: 8, font, color: GRAY });
  });

  await stampSandbox(doc); // printed from a sandbox copy: stamped SANDBOX
  return doc.save();
}
