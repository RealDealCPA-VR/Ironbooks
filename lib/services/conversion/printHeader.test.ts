/**
 * QuickBooks' "Export to Excel" puts the report's title block (company, report name, dates,
 * basis) in the worksheet's page header unless "Show report header: On screen" is chosen. The
 * cells then start at the column headings, so the dates must be read from the page header.
 * Also: a General Ledger or an Account Listing dropped on the Conversion Assistant is not used,
 * so its export cannot block the conversion, and an Account Listing is not taken for a Trial
 * Balance.
 */
import { describe, it, expect } from 'vitest';
import AdmZip from 'adm-zip';
import { loadGrid, printHeaderLines } from '../qbGlFiles';
import { parseGlSheets } from '../qbGlParse';
import { identifyFile } from './identify';
import { planConversion } from './run';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** QuickBooks' page header, as Excel stores it (the XML-escaped text of <oddHeader>). */
const qbHeader = (title: string, dates: string, basis: string) =>
  esc(
    `&L&"Arial,Bold"&8 1:24 PM\n&"Arial,Bold"&8 11/27/26\n&"Arial,Bold"&8 ${basis}` +
      `&C&"Arial,Bold"&12 VR Tax && Consulting Inc.\n&"Arial,Bold"&14 ${title}\n&"Arial,Bold"&10 ${dates}`,
  );

function col(i: number): string {
  return String.fromCharCode(65 + i);
}

const sheetData = (rows: string[][]) =>
  rows
    .map(
      (r, ri) =>
        `<row r="${ri + 1}">${r
          .map((v, ci) => (v === '' ? '' : `<c r="${col(ci)}${ri + 1}" t="inlineStr"><is><t>${esc(v)}</t></is></c>`))
          .join('')}</row>`,
    )
    .join('');

/**
 * .xlsx of inline-string cells, with an optional page header. `tips`: a leading "QuickBooks
 * Export Tips" sheet, as QuickBooks' Export to Excel writes.
 */
function xlsx(rows: string[][], oddHeader?: string, tips?: string[][]): Uint8Array {
  const hf = oddHeader ? `<headerFooter><oddHeader>${oddHeader}</oddHeader><oddFooter>&amp;R&amp;"Arial,Bold"&amp;8 Page &amp;P of &amp;N</oddFooter></headerFooter>` : '';
  const sheets = [
    ...(tips ? [{ name: 'QuickBooks Export Tips', xml: sheetData(tips) }] : []),
    { name: 'Sheet1', xml: sheetData(rows), hf },
  ] as Array<{ name: string; xml: string; hf?: string }>;
  const zip = new AdmZip();
  zip.addFile(
    '[Content_Types].xml',
    Buffer.from(
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/></Types>',
    ),
  );
  zip.addFile(
    'xl/workbook.xml',
    Buffer.from(
      `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
        .map((s, i) => `<sheet name="${s.name}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`)
        .join('')}</sheets></workbook>`,
    ),
  );
  zip.addFile(
    'xl/_rels/workbook.xml.rels',
    Buffer.from(
      `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join('')}</Relationships>`,
    ),
  );
  sheets.forEach((s, i) =>
    zip.addFile(
      `xl/worksheets/sheet${i + 1}.xml`,
      Buffer.from(
        `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${s.xml}</sheetData>${s.hf ?? ''}</worksheet>`,
      ),
    ),
  );
  return new Uint8Array(zip.toBuffer());
}

const GL_ROWS = [
  ['', '', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Credit', 'Balance'],
  ['10100 · Checking', '', '', '', '', '', '', '', '', '', '1000.00'],
  ['', '', 'Deposit', '01/02/2025', '', 'Acme', 'Deposit', '41000 · Sales', '500.00', '', '1500.00'],
  ['Total 10100 · Checking', '', '', '', '', '', '', '', '500.00', '', '1500.00'],
  ['41000 · Sales', '', '', '', '', '', '', '', '', '', ''],
  ['', '', 'Deposit', '01/02/2025', '', 'Acme', 'Deposit', '10100 · Checking', '', '500.00', '-500.00'],
  ['Total 41000 · Sales', '', '', '', '', '', '', '', '', '500.00', '-500.00'],
  ['TOTAL', '', '', '', '', '', '', '', '500.00', '500.00', '0.00'],
];

const TB_ROWS = [
  ['', '', 'Debit', 'Credit'],
  ['10100 · Checking', '', '1500.00', ''],
  ['30000 · Opening Balance Equity', '', '', '1000.00'],
  ['41000 · Sales', '', '', '500.00'],
  ['TOTAL', '', '1500.00', '1500.00'],
];

const LISTING_ROWS = [
  ['', '', 'Account', '', 'Type', '', 'Balance Total', '', 'Description', '', 'Accnt. #'],
  ['', '', '10100 · Checking', '', 'Bank', '', '1500.00', '', '', '', '10100'],
  ['', '', '41000 · Sales', '', 'Income', '', '', '', '', '', '41000'],
];

const OPEN_INVOICE_ROWS = [
  ['', '', 'Type', 'Date', 'Num', 'Terms', 'Due Date', 'Aging', 'Open Balance'],
  ['Acme', '', '', '', '', '', '', '', ''],
  ['', '', 'Invoice', '11/15/2025', '1001', 'Net 30', '12/15/2025', '16', '1000.00'],
  ['Total Acme', '', '', '', '', '', '', '', '1000.00'],
  ['TOTAL', '', '', '', '', '', '', '', '1000.00'],
];

/** A page header whose company name holds A/P words. */
const apCompanyHeader = (title: string) =>
  esc(`&C&"Arial,Bold"&12 Accounts Payable Solutions LLC\n&"Arial,Bold"&14 ${title}\n&"Arial,Bold"&10 As of December 31, 2025`);

describe('QuickBooks Excel exports with the title in the page header', () => {
  it('reads the page header lines, centre section first, without Excel codes', () => {
    const xml = `<worksheet><headerFooter><oddHeader>${qbHeader('General Ledger', 'As of December 31, 2025', 'Cash Basis')}</oddHeader></headerFooter></worksheet>`;
    expect(printHeaderLines(xml)).toEqual([
      'VR Tax & Consulting Inc.',
      'General Ledger',
      'As of December 31, 2025',
      '1:24 PM',
      '11/27/26',
      'Cash Basis',
    ]);
    expect(printHeaderLines('<worksheet><sheetData/></worksheet>')).toEqual([]);
  });

  it("reads the first page's header, prefixed tags, and a lone carriage return", () => {
    const first = `<worksheet><headerFooter differentFirst="1"><oddHeader>${esc('&CPage header')}</oddHeader><firstHeader>${esc('&CAcme Inc.\nTrial Balance')}</firstHeader></headerFooter></worksheet>`;
    expect(printHeaderLines(first)).toEqual(['Acme Inc.', 'Trial Balance']);
    // differentFirst with an empty first-page header: the page header is used.
    const emptyFirst = `<worksheet><headerFooter differentFirst="1"><oddHeader>${esc('&CAcme Inc.')}</oddHeader><firstHeader></firstHeader></headerFooter></worksheet>`;
    expect(printHeaderLines(emptyFirst)).toEqual(['Acme Inc.']);
    const prefixed = `<x:worksheet><x:headerFooter><x:oddHeader>${esc('&CAcme Inc.')}&#13;General Ledger</x:oddHeader></x:headerFooter></x:worksheet>`;
    expect(printHeaderLines(prefixed)).toEqual(['Acme Inc.', 'General Ledger']);
    expect(printHeaderLines('<worksheet><headerFooter/></worksheet>')).toEqual([]);
  });

  it('drops font colour codes with their argument', () => {
    const xml = `<worksheet><headerFooter><oddHeader>${esc('&C&KFF0000Acme Inc.\n&K01+000&"Arial,Bold"Trial Balance\n&K1f2e3dAs of December 31, 2025')}</oddHeader></headerFooter></worksheet>`;
    expect(printHeaderLines(xml)).toEqual(['Acme Inc.', 'Trial Balance', 'As of December 31, 2025']);
  });

  it('puts the title block above the grid, once', async () => {
    const withHeader = await loadGrid(xlsx(GL_ROWS, qbHeader('General Ledger', 'As of December 31, 2025', 'Accrual Basis')), 'GL.xlsx');
    expect(withHeader.sheets[0].rows.slice(0, 3).map((r) => r.cells)).toEqual([['VR Tax & Consulting Inc.'], ['General Ledger'], ['As of December 31, 2025']]);
    // "On screen" header: the cells already carry it, so nothing is added.
    const onScreen = [['VR Tax & Consulting Inc.'], ['General Ledger'], ['As of December 31, 2025'], ...GL_ROWS];
    const both = await loadGrid(xlsx(onScreen, qbHeader('General Ledger', 'As of December 31, 2025', 'Accrual Basis')), 'GL.xlsx');
    expect(both.sheets[0].rows.length).toBe(onScreen.length);
  });

  it("adds the title block when only one line, such as the company's name, is also in the cells", async () => {
    // An account named like the company sits in the top rows; the title is still missing there.
    const rows = GL_ROWS.map((r, i) => (i === 1 ? ['VR Tax & Consulting Inc.', ...r.slice(1)] : r));
    const grid = await loadGrid(xlsx(rows, qbHeader('General Ledger', 'As of December 31, 2025', 'Accrual Basis')), 'GL.xlsx');
    expect(grid.sheets[0].titleRows).toBe(6);
  });

  it('reads the title on the report sheet, after a QuickBooks Export Tips sheet', async () => {
    const tips = Array.from({ length: 10 }, (_, i) => [`Tip ${i + 1}: QuickBooks export advice`]);
    const cash = await identifyFile({ name: 'TB.xlsx', bytes: xlsx(TB_ROWS, qbHeader('Trial Balance', 'As of December 31, 2025', 'Cash Basis'), tips) });
    expect(cash.kind).toBe('trial-balance');
    expect(cash.basis).toBe('cash');
    expect(cash.problems.join(' ')).toMatch(/cash basis/);
    const oi = await identifyFile({ name: 'OI.xlsx', bytes: xlsx(OPEN_INVOICE_ROWS, qbHeader('Open Invoices', 'As of December 31, 2025', 'Accrual Basis'), tips) });
    expect(oi.kind).toBe('open-invoices');
    expect(oi.dates.asOf).toBe('2025-12-31');
  });

  it('a Customer or Vendor Balance Detail is not taken for a General Ledger', async () => {
    const rows = [
      ['', '', 'Type', 'Date', 'Num', 'Account', 'Amount', 'Balance'],
      ['Acme', '', '', '', '', '', '', ''],
      ['', '', 'Invoice', '11/15/2025', '1001', 'Accounts Receivable', '1000.00', '1000.00'],
      ['Total Acme', '', '', '', '', '', '1000.00', '1000.00'],
    ];
    const cust = await identifyFile({ name: 'CBD.xlsx', bytes: xlsx(rows, qbHeader('Customer Balance Detail', 'All Transactions', 'Accrual Basis')) });
    expect(cust.kind).toBe('unknown');
    expect(cust.label).toBe('Customer Balance Detail');
    expect(cust.problems.join(' ')).toMatch(/export Open Invoices instead/);
    const vend = await identifyFile({ name: 'VBD.xlsx', bytes: xlsx(rows, qbHeader('Vendor Balance Detail', 'All Transactions', 'Accrual Basis')) });
    expect(vend.problems.join(' ')).toMatch(/export Unpaid Bills instead/);
  });

  it("still gives the sheet's own row numbers in the General Ledger's messages", async () => {
    // Excel row 3 is the first Deposit; its amount is written with a decimal comma.
    const rows = GL_ROWS.map((r, i) => (i === 2 ? r.map((c) => (c === '500.00' ? '1.234,56' : c)) : r));
    const grid = await loadGrid(xlsx(rows, qbHeader('General Ledger', 'As of December 31, 2025', 'Accrual Basis')), 'GL.xlsx');
    expect(grid.sheets[0].titleRows).toBe(6);
    const report = parseGlSheets(grid.sheets);
    expect(report.errors.join(' ')).toMatch(/^Row 3: "1\.234,56"/);
    expect(report.period.end).toBe('2025-12-31');
  });

  it('finds a General Ledger dated "As of" and its basis', async () => {
    const gl = await identifyFile({ name: 'GL.xlsx', bytes: xlsx(GL_ROWS, qbHeader('General Ledger', 'As of December 31, 2025', 'Accrual Basis')) });
    expect(gl.kind).toBe('general-ledger');
    expect(gl.label).toBe('General Ledger through Dec 31, 2025');
    expect(gl.basis).toBe('accrual');
    expect(gl.problems).toEqual([]);
    // Without any title block the dates really are missing.
    const bare = await identifyFile({ name: 'GL.xlsx', bytes: xlsx(GL_ROWS) });
    expect(bare.problems.join(' ')).toMatch(/dates were not found/);
  });

  it("does not take the company's name for the report's side", async () => {
    // The report's name wins over the company's name.
    const named = await identifyFile({ name: 'OI.xlsx', bytes: xlsx(OPEN_INVOICE_ROWS, apCompanyHeader('Open Invoices')) });
    expect(named.kind).toBe('open-invoices');
    // A renamed report: the transaction types win over wider words in the title block.
    const renamed = await identifyFile({ name: 'OI.xlsx', bytes: xlsx(OPEN_INVOICE_ROWS, apCompanyHeader('Customer Balance Detail')) });
    expect(renamed.kind).toBe('open-invoices');
  });

  it("finds a Trial Balance's date, and a cash basis one is refused", async () => {
    const tb = await identifyFile({ name: 'TB.xlsx', bytes: xlsx(TB_ROWS, qbHeader('Trial Balance', 'As of December 31, 2025', 'Accrual Basis')) });
    expect(tb.kind).toBe('trial-balance');
    expect(tb.dates.asOf).toBe('2025-12-31');
    expect(tb.problems).toEqual([]);
    const cash = await identifyFile({ name: 'TB.xlsx', bytes: xlsx(TB_ROWS, qbHeader('Trial Balance', 'As of December 31, 2025', 'Cash Basis')) });
    expect(cash.problems.join(' ')).toMatch(/cash basis/);
  });
});

describe('Conversion plan: files it does not use', () => {
  it('a General Ledger and an Account Listing never block it, and the listing is not a Trial Balance', async () => {
    const plan = await planConversion([
      { name: 'GL2025.xlsx', bytes: xlsx(GL_ROWS, qbHeader('General Ledger', 'As of December 31, 2025', 'Cash Basis')) },
      { name: 'ChartofAccounts.xlsx', bytes: xlsx(LISTING_ROWS, qbHeader('Account Listing', 'November 27, 2026', '')) },
    ]);
    expect(plan.files.map((f) => [f.kind, f.notUsed, f.problems.length])).toEqual([
      ['general-ledger', true, 0],
      ['account-list', true, 0],
    ]);
    expect(plan.problems).toEqual([
      'Add the Trial Balance as of the day before you start in Ironbooks (Reports → Accountant & Taxes → Trial Balance). ChartofAccounts.xlsx is an Account Listing, which has no "As of" date, so it cannot stand in for it.',
    ]);
    const notes = plan.notes.join(' ');
    expect(notes).toMatch(/ChartofAccounts\.xlsx: an Account Listing is not used; it is left out\. To bring the chart of accounts, add the lists IIF/);
    expect(notes).not.toMatch(/not needed when the lists IIF has the chart/);
    // Said once: not again by the closing "No lists IIF" note.
    expect(notes).not.toMatch(/No lists IIF/);
  });

  it('an IIF without the chart of accounts is not taken to bring it', async () => {
    const custIif = new TextEncoder().encode('!CUST\tNAME\r\nCUST\tAcme\r\n');
    const plan = await planConversion([
      { name: 'customers.iif', bytes: custIif },
      { name: 'ChartofAccounts.xlsx', bytes: xlsx(LISTING_ROWS, qbHeader('Account Listing', 'November 27, 2026', '')) },
      { name: 'TB.xlsx', bytes: xlsx(TB_ROWS, qbHeader('Trial Balance', 'As of December 31, 2025', 'Accrual Basis')) },
    ]);
    expect(plan.files[0].kind).toBe('iif-lists');
    const notes = plan.notes.join(' ');
    expect(notes).not.toMatch(/not needed when the lists IIF has the chart/);
    expect(notes).toMatch(/To bring the chart of accounts, add the lists IIF/);
  });

  it('with the Trial Balance added, the plan is ready', async () => {
    const plan = await planConversion([
      { name: 'GL2025.xlsx', bytes: xlsx(GL_ROWS, qbHeader('General Ledger', 'As of December 31, 2025', 'Cash Basis')) },
      { name: 'TB.xlsx', bytes: xlsx(TB_ROWS, qbHeader('Trial Balance', 'As of December 31, 2025', 'Accrual Basis')) },
    ]);
    expect(plan.problems).toEqual([]);
    expect(plan.balancesAsOf).toBe('2025-12-31');
    expect(plan.steps.map((s) => s.key)).toEqual(['opening']);
  });
});
