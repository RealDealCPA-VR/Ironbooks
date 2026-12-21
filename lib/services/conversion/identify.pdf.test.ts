/**
 * Gap audit G10: the Conversion Assistant's file box takes PDF (and MIGRATION.md says "Excel,
 * CSV or PDF"), but a Trial Balance or an Open Invoices report printed to PDF was called "not
 * one of the QuickBooks reports": a PDF's columns were laid out from the General Ledger's column
 * header only. The steps' own readers read the same files, so the assistant now lays the page
 * out their way before giving up.
 */
import { describe, expect, it } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { SAMPLE_GL, glPdf } from '@/test/fixtures/qbGlFixtures';
import { loadOpenItems } from '../openItemsImport';
import { identifyFile } from './identify';

type Cell = { x: number; text: string; right?: boolean };

/** A report printed to PDF: a centred title block, then rows of cells at fixed column positions. */
async function reportPdf(title: string[], rows: Cell[][]): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const size = 8;
  const page = doc.addPage([792, 612]);
  let y = 580;
  for (const t of title) {
    page.drawText(t, { x: (792 - bold.widthOfTextAtSize(t, 10)) / 2, y, size: 10, font: bold });
    y -= 14;
  }
  y -= 10;
  for (const row of rows) {
    for (const c of row) {
      const x = c.right ? c.x - font.widthOfTextAtSize(c.text, size) : c.x;
      page.drawText(c.text, { x, y, size, font });
    }
    y -= 14;
  }
  return doc.save();
}

const OPEN_COLS = { name: 20, type: 120, date: 200, num: 270, due: 340, open: 560 };
const openRow = (type: string, date: string, num: string, due: string, open: string): Cell[] => [
  { x: OPEN_COLS.type, text: type },
  { x: OPEN_COLS.date, text: date },
  { x: OPEN_COLS.num, text: num },
  { x: OPEN_COLS.due, text: due },
  { x: OPEN_COLS.open, text: open, right: true },
];
const openHeader: Cell[] = [
  { x: OPEN_COLS.type, text: 'Type' },
  { x: OPEN_COLS.date, text: 'Date' },
  { x: OPEN_COLS.num, text: 'Num' },
  { x: OPEN_COLS.due, text: 'Due Date' },
  { x: OPEN_COLS.open, text: 'Open Balance', right: true },
];

const openInvoicesPdf = () =>
  reportPdf(['Acme Test Co', 'Open Invoices', 'As of December 31, 2025'], [
    openHeader,
    [{ x: OPEN_COLS.name, text: 'Acme' }],
    openRow('Invoice', '11/15/2025', '1001', '12/15/2025', '1,000.00'),
    openRow('Invoice', '12/01/2025', '1002', '12/31/2025', '700.00'),
    [{ x: OPEN_COLS.name, text: 'Total Acme' }, { x: OPEN_COLS.open, text: '1,700.00', right: true }],
    [{ x: OPEN_COLS.name, text: 'TOTAL' }, { x: OPEN_COLS.open, text: '1,700.00', right: true }],
  ]);

const unpaidBillsPdf = () =>
  reportPdf(['Acme Test Co', 'Unpaid Bills Detail', 'As of December 31, 2025'], [
    openHeader,
    [{ x: OPEN_COLS.name, text: 'Office Depot' }],
    openRow('Bill', '12/05/2025', 'INV-77', '01/04/2026', '250.00'),
    [{ x: OPEN_COLS.name, text: 'Total Office Depot' }, { x: OPEN_COLS.open, text: '250.00', right: true }],
    [{ x: OPEN_COLS.name, text: 'TOTAL' }, { x: OPEN_COLS.open, text: '250.00', right: true }],
  ]);

const tbRow = (name: string, debit: string, credit: string): Cell[] => [
  { x: 20, text: name },
  ...(debit ? [{ x: 520, text: debit, right: true }] : []),
  ...(credit ? [{ x: 640, text: credit, right: true }] : []),
];
const trialBalancePdf = () =>
  reportPdf(['Acme Test Co', 'Trial Balance', 'As of December 31, 2025'], [
    [{ x: 520, text: 'Debit', right: true }, { x: 640, text: 'Credit', right: true }],
    tbRow('1000 · Checking', '5,000.00', ''),
    tbRow('1200 · Accounts Receivable', '1,700.00', ''),
    tbRow('3000 · Opening Balance Equity', '', '6,700.00'),
    tbRow('TOTAL', '6,700.00', '6,700.00'),
  ]);

describe('Conversion Assistant: reports printed to PDF are recognised', () => {
  it('Open Invoices as a PDF', async () => {
    const bytes = await openInvoicesPdf();
    // The step's own reader reads this file...
    expect((await loadOpenItems({ file: { name: 'open invoices.pdf', data: Buffer.from(bytes).toString('base64') } } as never)).items).toHaveLength(2);
    // ...so the assistant must say what it is.
    const f = await identifyFile({ name: 'open invoices.pdf', bytes });
    expect(f.problems).toEqual([]);
    expect(f.kind).toBe('open-invoices');
    expect(f.count).toBe(2);
    expect(f.dates.asOf).toBe('2025-12-31');
  });

  it('Unpaid Bills as a PDF', async () => {
    const f = await identifyFile({ name: 'unpaid bills.pdf', bytes: await unpaidBillsPdf() });
    expect(f.kind).toBe('unpaid-bills');
    expect(f.count).toBe(1);
  });

  it('a Trial Balance as a PDF', async () => {
    const f = await identifyFile({ name: 'trial balance.pdf', bytes: await trialBalancePdf() });
    expect(f.kind).toBe('trial-balance');
    expect(f.dates.asOf).toBe('2025-12-31');
  });

  it('a General Ledger as a PDF is still a General Ledger', async () => {
    const f = await identifyFile({ name: 'gl.pdf', bytes: await glPdf(SAMPLE_GL) });
    expect(f.kind).toBe('general-ledger');
  });

  it('a PDF that is none of the reports still says so', async () => {
    const bytes = await reportPdf(['Acme Test Co', 'Company Snapshot'], [[{ x: 20, text: 'Nothing the conversion uses is on this page.' }]]);
    const f = await identifyFile({ name: 'snapshot.pdf', bytes });
    expect(f.kind).toBe('unknown');
    expect(f.problems[0]).toMatch(/not one of the QuickBooks reports/);
  });
});
