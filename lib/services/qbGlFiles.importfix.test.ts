/**
 * Regression tests for the 1.8.13 import fixes in the report file readers
 * (lib/services/qbGlFiles.ts). Pure: no database.
 *
 *  - Ironbooks' own ledger workbook is marked when it is recognised (GridSheet.ironbooksLedger).
 *  - The Total rows written for that workbook are added up in decimal money, not JS numbers.
 *  - A shared-string cell without a value is empty (it used to show the first shared string).
 */
import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { buildXlsxWorkbook, type XlsxCell, type XlsxSheetInput } from '@/lib/export/xlsx';
import { glCsv, glPdf, glXlsx, SAMPLE_GL } from '@/test/fixtures/qbGlFixtures';
import { loadGrid, readXlsx } from './qbGlFiles';
import { analyzeGl, parseGlSheets } from './qbGlParse';

/** The "General Ledger" sheet of the shareable ledger workbook (lib/services/shareableLedger.ts). */
function ledgerSheet(rows: XlsxCell[][]): XlsxSheetInput {
  return {
    sheetName: 'General Ledger',
    title: 'General Ledger',
    subtitle: 'Posted entries, running balance per account (debit-normal for assets/expenses)',
    columns: [
      { header: 'Account' }, { header: 'Date' }, { header: 'Entry #' }, { header: 'Description' },
      { header: 'Reference' }, { header: 'Name' }, { header: 'Debit', numeric: true }, { header: 'Credit', numeric: true },
      { header: 'Balance', numeric: true },
    ],
    rows,
  };
}
const CHART_SHEET: XlsxSheetInput = {
  sheetName: 'Chart of Accounts',
  title: 'Chart of Accounts',
  columns: [{ header: 'Code' }, { header: 'Name' }, { header: 'Type' }, { header: 'Detail type' }],
  rows: [
    ['1000', 'Checking', 'asset', 'checking'],
    ['4000', 'Sales', 'revenue', 'income'],
  ],
};
const TRIAL_BALANCE_SHEET: XlsxSheetInput = {
  sheetName: 'Trial Balance',
  title: 'Trial Balance',
  columns: [{ header: 'Code' }, { header: 'Account' }, { header: 'Type' }, { header: 'Debit', numeric: true }, { header: 'Credit', numeric: true }],
  rows: [
    ['1000', 'Checking', 'asset', '300.00', ''],
    ['4000', 'Sales', 'revenue', '', '300.00'],
  ],
};

const SIMPLE_LEDGER = ledgerSheet([
  ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '0.00'],
  ['1000 · Checking', '2024-01-03', 'JE-1', 'Sale', '', '', '100.00', '', '100.00'],
  ['1000 · Checking', '2024-01-04', 'JE-2', 'Sale', '', '', '200.00', '', '300.00'],
  ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '300.00'],
  ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '0.00'],
  ['4000 · Sales', '2024-01-03', 'JE-1', 'Sale', '', '', '', '100.00', '100.00'],
  ['4000 · Sales', '2024-01-04', 'JE-2', 'Sale', '', '', '', '200.00', '300.00'],
  ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '300.00'],
]);

const totalRows = (rows: Array<{ cells: string[] }>) =>
  rows.filter((r) => /^Total /.test(r.cells[0] ?? '')).map((r) => [r.cells[0], r.cells[7], r.cells[8]]);

describe("Ironbooks' own ledger workbook is marked when it is recognised", () => {
  it('the converted General Ledger sheet carries ironbooksLedger; the other sheets do not', async () => {
    const { kind, sheets } = await loadGrid(buildXlsxWorkbook([TRIAL_BALANCE_SHEET, CHART_SHEET, SIMPLE_LEDGER]), 'books-ledger.xlsx');
    expect(kind).toBe('xlsx');
    expect(sheets.map((s) => [s.name, s.ironbooksLedger])).toEqual([
      ['Trial Balance', undefined],
      ['Chart of Accounts', undefined],
      ['General Ledger', true],
    ]);
    // The marked General Ledger sheet is the converted one (QuickBooks' layout).
    const gl = sheets[2];
    expect(gl.rows.some((r) => r.cells.join('|') === '|Type|Date|Num|Trans #|Name|Memo|Debit|Credit|Balance')).toBe(true);
    expect(totalRows(gl.rows)).toEqual([
      ['Total 1000 · Checking', '300.00', '0.00'],
      ['Total 4000 · Sales', '0.00', '300.00'],
    ]);
  });

  it('a QuickBooks General Ledger as .xlsx, CSV or PDF is not marked', async () => {
    const files: Array<[Uint8Array, string]> = [
      [glXlsx(SAMPLE_GL), 'gl.xlsx'],
      [Buffer.from(glCsv(SAMPLE_GL), 'utf-8'), 'gl.csv'],
      [await glPdf(SAMPLE_GL), 'gl.pdf'],
    ];
    for (const [bytes, name] of files) {
      const { sheets } = await loadGrid(bytes, name);
      expect(sheets.length).toBeGreaterThan(0);
      expect([name, sheets.filter((s) => 'ironbooksLedger' in s).length]).toEqual([name, 0]);
    }
  });

  it('a workbook that only looks similar (one column fewer) is not marked', async () => {
    const lookalike: XlsxSheetInput = {
      sheetName: 'General Ledger',
      columns: [{ header: 'Account' }, { header: 'Date' }, { header: 'Entry #' }, { header: 'Description' }, { header: 'Debit' }, { header: 'Credit' }],
      rows: [['1000 · Checking', '2024-01-03', 'JE-1', 'Sale', '100.00', '']],
    };
    const { sheets } = await loadGrid(buildXlsxWorkbook([lookalike]), 'other.xlsx');
    expect(sheets.map((s) => 'ironbooksLedger' in s)).toEqual([false]);
  });
});

describe("Total rows of Ironbooks' own ledger workbook are added up in decimal money", () => {
  it('an amount typed as text with a thousands separator is counted (the Total row used to read "NaN")', async () => {
    const { sheets } = await loadGrid(
      buildXlsxWorkbook([
        ledgerSheet([
          ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '0.00'],
          ['1000 · Checking', '2024-01-03', 'JE-1', 'Sale', '', '', '1,234.56', '', '1234.56'],
          ['1000 · Checking', '2024-01-04', 'JE-2', 'Sale', '', '', '100.00', '', '1334.56'],
          ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '1334.56'],
          ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '0.00'],
          ['4000 · Sales', '2024-01-03', 'JE-1', 'Sale', '', '', '', '$1,234.56', '1234.56'],
          ['4000 · Sales', '2024-01-04', 'JE-2', 'Sale', '', '', '', '100.00', '1334.56'],
          ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '1334.56'],
        ]),
      ]),
      'books-ledger.xlsx',
    );
    expect(totalRows(sheets[0].rows)).toEqual([
      ['Total 1000 · Checking', '1334.56', '0.00'],
      ['Total 4000 · Sales', '0.00', '1334.56'],
    ]);
    const a = analyzeGl(parseGlSheets(sheets));
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(2);
  });

  it('each cell is rounded to cents the way the reader rounds it (1.005 is 1.01, not 1.00)', async () => {
    // Math.round(Number('1.005') * 100) is 100: the Total row said 1.00 for a line read as 1.01,
    // and the report was refused ("its rows add up to … but the Total row shows …").
    const { sheets } = await loadGrid(
      buildXlsxWorkbook([
        ledgerSheet([
          ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '0.00'],
          ['1000 · Checking', '2024-01-03', 'JE-1', 'Sale', '', '', '1.005', '', '1.01'],
          ['1000 · Checking', '2024-01-04', 'JE-2', 'Sale', '', '', '0.285', '', '1.30'],
          ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '1.30'],
          ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '0.00'],
          ['4000 · Sales', '2024-01-03', 'JE-1', 'Sale', '', '', '', '1.005', '1.01'],
          ['4000 · Sales', '2024-01-04', 'JE-2', 'Sale', '', '', '', '0.285', '1.30'],
          ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '1.30'],
        ]),
      ]),
      'books-ledger.xlsx',
    );
    expect(totalRows(sheets[0].rows)).toEqual([
      ['Total 1000 · Checking', '1.30', '0.00'],
      ['Total 4000 · Sales', '0.00', '1.30'],
    ]);
    const a = analyzeGl(parseGlSheets(sheets));
    expect(a.errors).toEqual([]);
    expect(a.transactions.map((t) => t.lines.map((l) => [l.debit, l.credit]).sort())).toEqual([
      [['0.00', '1.01'], ['1.01', '0.00']],
      [['0.00', '0.29'], ['0.29', '0.00']],
    ]);
  });

  it('the usual workbook (amounts with two decimals) gives the same Total rows as before', async () => {
    const { sheets } = await loadGrid(buildXlsxWorkbook([SIMPLE_LEDGER]), 'books-ledger.xlsx');
    expect(totalRows(sheets[0].rows)).toEqual([
      ['Total 1000 · Checking', '300.00', '0.00'],
      ['Total 4000 · Sales', '0.00', '300.00'],
    ]);
    expect(analyzeGl(parseGlSheets(sheets)).errors).toEqual([]);
  });
});

describe('a shared-string cell without a value', () => {
  const NS = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const workbook = (sheetXml: string): Buffer => {
    const zip = new AdmZip();
    const add = (path: string, xml: string) => zip.addFile(path, Buffer.from(xml, 'utf-8'));
    add('xl/workbook.xml', `<workbook ${NS}><sheets><sheet name="Sheet1" sheetId="1"/></sheets></workbook>`);
    add('xl/sharedStrings.xml', `<sst ${NS}><si><t>Account</t></si><si><t>Checking</t></si></sst>`);
    add('xl/worksheets/sheet1.xml', `<worksheet ${NS}><sheetData>${sheetXml}</sheetData></worksheet>`);
    return zip.toBuffer();
  };

  it('is empty, not the first shared string', () => {
    const [sheet] = readXlsx(
      workbook(
        '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"/><c r="C1" t="s"><v></v></c><c r="D1" t="s"><v>1</v></c></row>' +
          '<row r="2"><c r="A2" t="s"><v> 1 </v></c><c r="B2" t="s"><v>x</v></c><c r="C2" t="s"><v>7</v></c><c r="D2"><v>12.5</v></c></row>',
      ),
    );
    expect(sheet.rows.map((r) => r.cells)).toEqual([
      ['Account', '', '', 'Checking'],
      // An index with spaces around it is still read; text that is no index, or an index past the
      // table, is empty.
      ['Checking', '', '', '12.5'],
    ]);
  });
});
