/**
 * Review round 5 — report PDFs keep every character the PDF font can draw.
 *
 * The date-range subtitle of every report is "01/01/2026 – 03/31/2026" (an en dash): the PDF
 * showed "01/01/2026 ? 03/31/2026" because only Latin-1 survived, although Helvetica (WinAnsi)
 * draws en / em dashes, curly quotes and the euro sign; a cleared check mark showed as "?".
 */
import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildReportPdf, computeColumnWidths, fitAmount, pdfSafeText, wrapText } from './reportPdf';

describe('pdfSafeText', () => {
  it('keeps WinAnsi characters and replaces only what the font cannot draw', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    expect(pdfSafeText('01/01/2026 – 03/31/2026', font)).toBe('01/01/2026 – 03/31/2026');
    expect(pdfSafeText('Owner’s draw — €12 “net”', font)).toBe('Owner’s draw — €12 “net”');
    expect(pdfSafeText('Café ✓', font)).toBe('Café X');
    expect(pdfSafeText('a\u0085b\nc\td', font)).toBe('a?b c d');
    expect(pdfSafeText('报表', font)).toBe('??');
  });
});

describe('buildReportPdf', () => {
  it('still renders C1 control characters and check marks without failing', async () => {
    const bytes = await buildReportPdf({
      title: 'GL \u0085',
      subtitle: '01/01/2026 – 03/31/2026',
      columns: [{ header: 'Memo' }, { header: 'Clr' }, { header: 'Amount', numeric: true }],
      rows: [['line\u0081 one', '✓', '1.00']],
    });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });
});

/**
 * Long cells: fitText dropped one character at a time and measured the whole string again at each
 * step (quadratic). One 8,000-character memo took 1.6 s to fit; a General Ledger with long bank
 * descriptions took minutes to export. The cut is now a binary search with the same result.
 */
describe('fitText on long text', () => {
  it('measures a handful of times, not once per character, and cuts at the same place', async () => {
    const { fitText } = await import('./reportPdf');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    let calls = 0;
    const counting = {
      getCharacterSet: () => font.getCharacterSet(),
      widthOfTextAtSize: (t: string, s: number) => {
        calls++;
        return font.widthOfTextAtSize(t, s);
      },
    };
    const long = 'Deposit from ACME CORP ref 0042 '.repeat(250); // 8,000 characters
    const out = fitText(long, counting, 8.5, 120);
    expect(calls).toBeLessThan(40);
    expect(out.endsWith('…')).toBe(true);
    expect(font.widthOfTextAtSize(out, 8.5)).toBeLessThanOrEqual(120);
    // The longest prefix that fits: one more character would not.
    const kept = out.slice(0, -1);
    expect(font.widthOfTextAtSize(`${long.slice(0, kept.length + 1)}…`, 8.5)).toBeGreaterThan(120);
    // Short text that fits is returned as is; a single wide character still shows.
    expect(fitText('Rent', counting, 8.5, 120)).toBe('Rent');
    expect(fitText('WWWW', counting, 8.5, 1)).toBe('W…');
  });
});

/**
 * Amounts are never cut short. A wide memo column used to squeeze the amount columns (widths were
 * shared out in proportion), and the widths came from the first 200 rows in the regular font, so
 * the grand total (last, bold, the widest) printed as "1,234,5…".
 */
describe('amounts in a report PDF', () => {
  const AVAILABLE = 612 - 80; // portrait Letter inside the margins
  const fonts = async () => {
    const doc = await PDFDocument.create();
    return { font: await doc.embedFont(StandardFonts.Helvetica), bold: await doc.embedFont(StandardFonts.HelveticaBold) };
  };
  const columns = [
    { header: 'Date' },
    { header: 'Name' },
    { header: 'Memo' },
    { header: 'Debit', numeric: true },
    { header: 'Credit', numeric: true },
    { header: 'Balance', numeric: true },
  ];
  const memo = 'Payment received for the October maintenance contract, invoice 10442, less the early payment discount agreed by phone';

  it('every amount column is wide enough for its widest amount, totals included', async () => {
    const { font, bold } = await fonts();
    const rows = Array.from({ length: 300 }, (_, n) => ['11/16/2026', 'Northwind Traders of the Pacific Coast, Inc.', memo, '125.00', '', String(1000 + n)]);
    // Row 250 (past the old 200-row sample) and the totals carry the widest amounts.
    rows[250] = ['11/16/2026', 'Northwind', memo, '9,876,543.21', '', '12,345,678.90'];
    const totals = [['Total', '', '', '123,456,789.01', '123,456,789.01', '']];
    const widths = computeColumnWidths(columns, rows, font, AVAILABLE, totals, bold);
    expect(widths.reduce((s, w) => s + w, 0)).toBeLessThanOrEqual(AVAILABLE + 0.01);
    const fits = (text: string, i: number, f = font) => f.widthOfTextAtSize(text, 8.5) <= widths[i] - 6;
    expect(fits('9,876,543.21', 3)).toBe(true);
    expect(fits('12,345,678.90', 5)).toBe(true);
    expect(fits('123,456,789.01', 3, bold)).toBe(true);
    expect(fits('123,456,789.01', 4, bold)).toBe(true);
    // The text columns gave up the room, down to a width that still shows something.
    expect(widths[2]).toBeGreaterThanOrEqual(45);
  });

  it('a report that already fits keeps the widths it had', async () => {
    const { font, bold } = await fonts();
    const rows = [['11/16/2026', 'Acme', 'Rent', '100.00', '', '100.00']];
    const widths = computeColumnWidths(columns, rows, font, AVAILABLE, [], bold);
    // Shared out in proportion to what each column holds, filling the page: nothing was moved.
    expect(widths.reduce((s, w) => s + w, 0)).toBeCloseTo(AVAILABLE, 5);
    expect(widths[0]).toBeGreaterThan(widths[3]); // a date is wider than "100.00"
    for (const w of widths) expect(w).toBeGreaterThanOrEqual(45);
  });

  it('an amount that still cannot fit is drawn smaller, never with an ellipsis', async () => {
    const { font } = await fonts();
    const whole = fitAmount('100.00', font, 8.5, 60);
    expect(whole).toEqual({ text: '100.00', size: 8.5 });
    const tight = fitAmount('-1,234,567,890.12', font, 8.5, 50);
    expect(tight.text).toBe('-1,234,567,890.12');
    expect(tight.size).toBeLessThan(8.5);
    expect(tight.size).toBeGreaterThan(5);
    expect(font.widthOfTextAtSize(tight.text, tight.size)).toBeLessThanOrEqual(50);
    // Narrower than the smallest size allows: still every digit.
    expect(fitAmount('-1,234,567,890.12', font, 8.5, 10)).toEqual({ text: '-1,234,567,890.12', size: 5 });
  });

  it('twenty amount columns on one page still build, with every amount whole', async () => {
    const cols = [{ header: 'Account' }, ...Array.from({ length: 20 }, (_, n) => ({ header: `Month ${n + 1}`, numeric: true }))];
    const row = ['Sales', ...Array.from({ length: 20 }, () => '1,234,567.89')];
    const bytes = await buildReportPdf({ title: 'Budget vs. Actual', columns: cols, rows: [row], totals: [row], landscape: true });
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  });
});

describe('notes in a report PDF', () => {
  it('a note is wrapped at spaces to the page width, every word kept', async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const note = 'Only the first 50,000 lines were included. Choose a shorter date range to see every line of this report.';
    const lines = wrapText(note, font, 8, 180);
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) expect(font.widthOfTextAtSize(l, 8)).toBeLessThanOrEqual(180);
    expect(lines.join(' ')).toBe(note);
    // One word wider than the line is cut, not dropped.
    const long = wrapText('x'.repeat(200), font, 8, 100);
    expect(long.join('')).toBe('x'.repeat(200));
    for (const l of long) expect(font.widthOfTextAtSize(l, 8)).toBeLessThanOrEqual(100);
    expect(wrapText('   ', font, 8, 100)).toEqual([]);
  });

  it('notes print under the table and run on to more pages when they are long', async () => {
    const base = { title: 'General Ledger', columns: [{ header: 'Memo' }, { header: 'Amount', numeric: true }], rows: [['Rent', '400.00']] };
    const pages = async (notes?: string[]) => (await PDFDocument.load(await buildReportPdf({ ...base, notes }))).getPageCount();
    expect(await pages()).toBe(1);
    expect(await pages(['Only the first 50,000 lines were included.'])).toBe(1);
    expect(await pages(Array.from({ length: 120 }, (_, i) => `Note ${i + 1}: narrow the dates to see every line.`))).toBeGreaterThan(1);
    // A note with a character the font cannot draw still prints.
    expect(await pages(['报表 ✓ cut short'])).toBe(1);
  });
});
