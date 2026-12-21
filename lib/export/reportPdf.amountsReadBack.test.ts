/**
 * Review R1 (gap audit F02-12): a report PDF prints every amount whole. The amounts are read back
 * from the printed PDF here, not worked out from the column widths: the widths used to come from
 * the first 200 rows in the regular font, so a wide amount further down or a bold grand total was
 * cut to "1,234,5…".
 */
import { describe, expect, it } from 'vitest';
import { readPdfDocument } from '@/lib/receipts/pdfText';
import { buildReportPdf } from './reportPdf';

async function printedText(bytes: Uint8Array): Promise<string> {
  const doc = await readPdfDocument(bytes, { maxPages: 50, maxScannedPages: 0 });
  return doc.lines.map((l) => l.text).join('\n');
}

const count = (text: string, part: string) => text.split(part).length - 1;
/** An amount cut short: digits or a comma, then the ellipsis. */
const CUT_AMOUNT = /[\d,.]…/;

describe('amounts read back from a report PDF', () => {
  it('a wide amount past row 200 and the bold totals print whole', async () => {
    const memo = 'Payment received for the October maintenance contract, invoice 10442, less the early payment discount agreed by phone';
    const rows = Array.from({ length: 300 }, (_, n) => ['11/16/2026', 'Northwind Traders of the Pacific Coast, Inc.', memo, '125.00', '', String(1000 + n)]);
    rows[250] = ['11/16/2026', 'Northwind', memo, '9,876,543.21', '', '12,345,678.90'];
    const bytes = await buildReportPdf({
      title: 'General Ledger',
      columns: [{ header: 'Date' }, { header: 'Name' }, { header: 'Memo' }, { header: 'Debit', numeric: true }, { header: 'Credit', numeric: true }, { header: 'Balance', numeric: true }],
      rows,
      totals: [['Total', '', '', '123,456,789.01', '123,456,789.01', '']],
    });
    const text = await printedText(bytes);
    expect(text).toContain('9,876,543.21');
    expect(text).toContain('12,345,678.90');
    expect(count(text, '123,456,789.01')).toBe(2);
    expect(text).not.toMatch(CUT_AMOUNT);
  });

  it('twenty amount columns on one landscape page keep every amount whole', async () => {
    const columns = [{ header: 'Account' }, ...Array.from({ length: 20 }, (_, n) => ({ header: `Month ${n + 1}`, numeric: true }))];
    const row = ['Sales', ...Array.from({ length: 20 }, () => '1,234,567.89')];
    const text = await printedText(await buildReportPdf({ title: 'Budget vs. Actual', columns, rows: [row], totals: [row], landscape: true }));
    expect(count(text, '1,234,567.89')).toBe(40);
    expect(text).not.toMatch(CUT_AMOUNT);
  });
});
