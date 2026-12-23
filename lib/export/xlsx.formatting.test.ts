/**
 * Wave 4 tests:
 *  - Formatted .xlsx exports (xl/styles.xml, accounting number format, auto-fitted <cols>,
 *    frozen header <pane>, and readXlsx round-trip compatibility for single & multi-sheet).
 *  - QuickBooks Desktop relative report date macros (server resolveDateMacro & client
 *    resolveClientDateMacro parity for all new macros).
 *  - QuickBooks Enterprise shortcuts & mnemonics (Accountant Alt+N, Item QuickReport Ctrl+Q,
 *    committedAmountText with custom decimals).
 */
import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { buildXlsx, buildXlsxWorkbook } from './xlsx';
import { readXlsx } from '@/lib/services/qbGlFiles';
import { resolveDateMacro, type DateMacro } from '@/lib/services/reportEngine';
import { resolveClientDateMacro } from '@/lib/reports/dates';
import { MENU_MNEMONICS, committedAmountText, quickReportHref } from '@/lib/shortcuts';

function entryText(buf: Buffer, name: string): string {
  const zip = new AdmZip(buf);
  const entry = zip.getEntry(name);
  expect(entry, `missing ${name}`).toBeTruthy();
  return entry!.getData().toString('utf-8');
}

describe('formatted .xlsx export (QuickBooks-grade spreadsheets)', () => {
  const buf = buildXlsx({
    sheetName: 'Profit & Loss',
    title: 'Profit & Loss Standard',
    subtitle: '01/01/2026 - 06/30/2026',
    columns: [
      { header: 'Account' },
      { header: 'Amount', numeric: true },
    ],
    rows: [
      ['4000 Consulting Revenue — Enterprise Advisory', '12500.50'],
      ['6100 Bank Service Charges', '-45.00'],
    ],
    totals: [['Net Income', '12455.50']],
  });

  it('embeds xl/styles.xml with accounting number format, header fill, and double-underline totals', () => {
    const ct = entryText(buf, '[Content_Types].xml');
    expect(ct).toContain('/xl/styles.xml');
    expect(ct).toContain('spreadsheetml.styles+xml');
    const rels = entryText(buf, 'xl/_rels/workbook.xml.rels');
    expect(rels).toContain('relationships/styles');
    const styles = entryText(buf, 'xl/styles.xml');
    expect(styles).toContain('numFmtId="164"');
    expect(styles).toContain('#,##0.00;(#,##0.00);&quot;-&quot;');
    expect(styles).toContain('bottom style="double"');
  });

  it('adds frozen header pane and auto-fitted column widths to the worksheet', () => {
    const sheet = entryText(buf, 'xl/worksheets/sheet1.xml');
    // Title(1), Subtitle(2), blank(3), Header(4) => frozen below row 4.
    expect(sheet).toContain('<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>');
    expect(sheet).toContain('<cols><col min="1" max="1" width="47" customWidth="1"/><col min="2" max="2" width="13" customWidth="1"/></cols>');
    // Numeric data cells carry style 5; totals carry styles 6 (text) and 7 (numeric).
    expect(sheet).toContain('<c r="B5" s="5"><v>12500.5</v></c>');
    expect(sheet).toContain('<c r="A7" s="6" t="inlineStr">');
    expect(sheet).toContain('<c r="B7" s="7"><v>12455.5</v></c>');
  });

  it('round-trips cleanly through readXlsx for single-sheet and multi-sheet workbooks', () => {
    const sheets = readXlsx(new Uint8Array(buf));
    expect(sheets).toHaveLength(1);
    expect(sheets[0].name).toBe('Profit & Loss');
    const flat = sheets[0].rows.map((r) => r.cells);
    expect(flat.some((r) => r[0] === 'Account' && r[1] === 'Amount')).toBe(true);
    expect(flat.some((r) => (r[0] ?? '').includes('Consulting Revenue') && r[1] === '12500.5')).toBe(true);
    expect(flat.some((r) => r[0] === 'Net Income' && r[1] === '12455.5')).toBe(true);

    const multi = buildXlsxWorkbook([
      { sheetName: 'Summary', columns: [{ header: 'Item' }, { header: 'Total', numeric: true }], rows: [['A', '100.00']] },
      { sheetName: 'Detail', columns: [{ header: 'Date' }, { header: 'Amt', numeric: true }], rows: [['2026-01-15', '-25.50']] },
    ]);
    expect(entryText(multi, 'xl/styles.xml')).toContain('numFmtId="164"');
    const parsedMulti = readXlsx(new Uint8Array(multi));
    expect(parsedMulti).toHaveLength(2);
    expect(parsedMulti[0].rows[1].cells).toEqual(['A', '100']);
    expect(parsedMulti[1].rows[1].cells).toEqual(['2026-01-15', '-25.5']);
  });
});

describe('QBD report date macros (server + client parity)', () => {
  const macros: DateMacro[] = [
    'today',
    'yesterday',
    'this_week',
    'this_week_to_date',
    'last_week',
    'this_month',
    'this_month_to_date',
    'last_month',
    'last_month_to_date',
    'this_quarter',
    'this_quarter_to_date',
    'last_quarter',
    'last_quarter_to_date',
    'this_year',
    'this_year_to_date',
    'last_year',
    'this_fiscal_year',
    'this_fiscal_year_to_date',
    'last_fiscal_year',
    'last_fiscal_year_to_date',
    'all',
  ];

  it('resolves every QBD date macro identically on server and client', () => {
    const today = '2026-05-14'; // Thursday in Q2
    for (const m of macros) {
      expect(resolveClientDateMacro(m, today, '12-31'), m).toEqual(resolveDateMacro(m, today, '12-31'));
      expect(resolveClientDateMacro(m, today, '06-30'), `${m} FY06-30`).toEqual(resolveDateMacro(m, today, '06-30'));
    }
    expect(resolveDateMacro('yesterday', today)).toEqual({ from: '2026-05-13', to: '2026-05-13' });
    expect(resolveDateMacro('this_week_to_date', today)).toEqual({ from: '2026-05-10', to: '2026-05-14' });
    expect(resolveDateMacro('last_week', today)).toEqual({ from: '2026-05-03', to: '2026-05-09' });
    expect(resolveDateMacro('last_month_to_date', '2026-03-31')).toEqual({ from: '2026-02-01', to: '2026-02-28' });
    expect(resolveDateMacro('last_quarter_to_date', '2026-05-14')).toEqual({ from: '2026-01-01', to: '2026-02-13' });
    expect(resolveDateMacro('last_fiscal_year_to_date', '2026-05-14', '12-31')).toEqual({ from: '2025-01-01', to: '2025-05-14' });
  });
});

describe('QBD Enterprise shortcut & mnemonic upgrades', () => {
  it('assigns unique mnemonic Alt+N to Accountant menu and supports Item QuickReport', () => {
    expect(MENU_MNEMONICS.Accountant).toBe('n');
    const values = Object.values(MENU_MNEMONICS);
    expect(new Set(values).size).toBe(values.length);
    expect(quickReportHref('item', 'item-123')).toBe('/reports/std/transaction-detail-by-account?dates=all&itemId=item-123');
    expect(committedAmountText('10/3', 4)).toBe('3.3333');
    expect(committedAmountText('10/3')).toBe('3.33');
  });
});
