/**
 * Regression tests for the 1.8.13 import fixes in the General Ledger reader
 * (lib/services/qbGlParse.ts, lib/services/qbGlFiles.ts). Pure: no database.
 *
 *  - Item 3: a dated journal entry whose memo is "Beginning Balance" was taken for the account's
 *    beginning-balance row and dropped.
 *  - Item 16: a report with a Debit column but no Credit column was accepted (every credit read
 *    as 0).
 *  - Item 17: amount cells that could not be read ("−1,234.56", "CA$1,234.56", "12abc") were
 *    treated as blank.
 *  - Item 7 ("also check"): an account whose name starts with "Total".
 *  - Round 2: the unreadable-amount error only on rows that are used; Debit + Amount without
 *    Credit; exponents and amounts past the ledger's limit; double negatives; the period label
 *    (within-month ranges, single months, em dash, impossible dates); the Total-row activity check
 *    with one side blank; QuickBooks Online "Total for X" rows (left refused).
 */
import { describe, it, expect } from 'vitest';
import Papa from 'papaparse';
import { isGlHeaderCells, pdfLinesToGrid, readCsv } from './qbGlFiles';
import { analyzeGl, parseAmount, parseGlGrid, parsePeriodLabel, type AnalyzeOptions, type GlAnalysis, type GlReport } from './qbGlParse';

const DC_HEADER = ['', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Credit', 'Balance'];
const AMOUNT_HEADER = ['', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Amount', 'Balance'];
const TITLE = [['Import Fix Co'], ['General Ledger'], ['January 1 through January 31, 2024']];

/** Through CSV text, the way an uploaded file arrives. */
function parse(rows: string[][]): GlReport {
  return parseGlGrid(readCsv(Papa.unparse(rows)));
}
function analyze(rows: string[][], opts: AnalyzeOptions = {}): GlAnalysis {
  return analyzeGl(parse(rows), opts);
}
const account = (a: GlAnalysis, name: string) => a.accounts.find((x) => x.name === name)!;

// ---------------------------------------------------------------------------
// Item 3
// ---------------------------------------------------------------------------

/**
 * Opening entry booked as a journal entry on 01/01 with memo "Beginning Balance", then a check
 * and a deposit.
 */
const OPENING_JOURNAL_DC: string[][] = [
  ...TITLE,
  DC_HEADER,
  ['10100 · Checking', '', '', '', '', '', '', '', '', '0.00'],
  ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '30000 · Opening Balance Equity', '5,000.00', '', '5,000.00'],
  ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '60100 · Fuel Expense', '', '40.00', '4,960.00'],
  ['', 'Deposit', '01/05/2024', '', 'Acme Corp', '', '40000 · Sales', '200.00', '', '5,160.00'],
  ['Total 10100 · Checking', '', '', '', '', '', '', '5,200.00', '40.00', '5,160.00'],
  ['30000 · Opening Balance Equity', '', '', '', '', '', '', '', '', '0.00'],
  ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '10100 · Checking', '', '5,000.00', '5,000.00'],
  ['Total 30000 · Opening Balance Equity', '', '', '', '', '', '', '0.00', '5,000.00', '5,000.00'],
  ['40000 · Sales', '', '', '', '', '', '', '', '', '0.00'],
  ['', 'Deposit', '01/05/2024', '', 'Acme Corp', '', '10100 · Checking', '', '200.00', '200.00'],
  ['Total 40000 · Sales', '', '', '', '', '', '', '0.00', '200.00', '200.00'],
  ['60100 · Fuel Expense', '', '', '', '', '', '', '', '', '0.00'],
  ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '10100 · Checking', '40.00', '', '40.00'],
  ['Total 60100 · Fuel Expense', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
  ['TOTAL', '', '', '', '', '', '', '5,240.00', '5,240.00', '0.00'],
];

/** The same books in the single "Amount" column layout (amounts in each account's natural sign). */
const OPENING_JOURNAL_AMOUNT: string[][] = [
  ...TITLE,
  AMOUNT_HEADER,
  ['10100 · Checking', '', '', '', '', '', '', '', '0.00'],
  ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '30000 · Opening Balance Equity', '5,000.00', '5,000.00'],
  ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '60100 · Fuel Expense', '-40.00', '4,960.00'],
  ['', 'Deposit', '01/05/2024', '', 'Acme Corp', '', '40000 · Sales', '200.00', '5,160.00'],
  ['Total 10100 · Checking', '', '', '', '', '', '', '5,160.00', '5,160.00'],
  ['30000 · Opening Balance Equity', '', '', '', '', '', '', '', '0.00'],
  ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '10100 · Checking', '5,000.00', '5,000.00'],
  ['Total 30000 · Opening Balance Equity', '', '', '', '', '', '', '5,000.00', '5,000.00'],
  ['40000 · Sales', '', '', '', '', '', '', '', '0.00'],
  ['', 'Deposit', '01/05/2024', '', 'Acme Corp', '', '10100 · Checking', '200.00', '200.00'],
  ['Total 40000 · Sales', '', '', '', '', '', '', '200.00', '200.00'],
  ['60100 · Fuel Expense', '', '', '', '', '', '', '', '0.00'],
  ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '10100 · Checking', '40.00', '40.00'],
  ['Total 60100 · Fuel Expense', '', '', '', '', '', '', '40.00', '40.00'],
  ['TOTAL', '', '', '', '', '', '', '0.00', '0.00'],
];

function expectOpeningJournalKept(a: GlAnalysis, memo = 'Beginning Balance') {
  expect(a.errors).toEqual([]);
  expect(a.review).toEqual([]);
  // Nothing was turned into an opening balance: every account starts the period at zero.
  expect(a.accounts.map((x) => [x.name, x.beginning])).toEqual([
    ['Checking', '0.00'],
    ['Opening Balance Equity', '0.00'],
    ['Sales', '0.00'],
    ['Fuel Expense', '0.00'],
  ]);
  expect(a.transactions.map((t) => t.type)).toEqual(['General Journal', 'Check', 'Deposit']);
  const gj = a.transactions[0];
  expect(gj).toMatchObject({ date: '2024-01-01', num: 'OB', memo });
  const checking = account(a, 'Checking');
  const equity = account(a, 'Opening Balance Equity');
  expect(gj.lines.map((l) => [l.accountKey, l.debit, l.credit]).sort()).toEqual(
    [
      [checking.key, '5000.00', '0.00'],
      [equity.key, '0.00', '5000.00'],
    ].sort(),
  );
  expect(checking.ending).toBe('5160.00');
  expect(equity.ending).toBe('-5000.00');
  expect(checking.lineCount).toBe(3);
}

describe('item 3: a dated transaction whose memo is "Beginning Balance"', () => {
  it('stays a normal transaction in a Debit/Credit export (the report used to be refused)', () => {
    const report = parse(OPENING_JOURNAL_DC);
    expectOpeningJournalKept(analyzeGl(report));
    expect(report.accounts.map((x) => x.beginningRow)).toEqual([null, null, null, null]);
  });

  it('stays a normal transaction in an Amount-column export (it used to become an opening balance)', () => {
    const report = parse(OPENING_JOURNAL_AMOUNT);
    const a = analyzeGl(report);
    expectOpeningJournalKept(a);
    expect(a.meta.convention).toBe('natural');
    expect(report.accounts.map((x) => x.beginningRow)).toEqual([null, null, null, null]);
  });

  it('an undated "Beginning Balance" row still sets the beginning balance (label, Type or Memo column)', () => {
    for (const where of ['label', 'type', 'memo'] as const) {
      const begin = (balance: string) => {
        const row = ['', '', '', '', '', '', '', '', '', balance];
        row[where === 'label' ? 0 : where === 'type' ? 1 : 5] = 'Beginning Balance';
        return row;
      };
      const a = analyze([
        ...TITLE,
        DC_HEADER,
        ['10100 · Checking'],
        begin('5,000.00'),
        ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '60100 · Fuel Expense', '', '40.00', '4,960.00'],
        ['Total 10100 · Checking', '', '', '', '', '', '', '0.00', '40.00', '4,960.00'],
        ['30000 · Opening Balance Equity'],
        begin('5,000.00'),
        ['Total 30000 · Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '5,000.00'],
        ['60100 · Fuel Expense'],
        begin('0.00'),
        ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '10100 · Checking', '40.00', '', '40.00'],
        ['Total 60100 · Fuel Expense', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
        ['TOTAL', '', '', '', '', '', '', '40.00', '40.00', '0.00'],
      ]);
      expect([where, a.errors]).toEqual([where, []]);
      expect(a.transactions).toHaveLength(1);
      expect(a.accounts.map((x) => [x.name, x.beginning])).toEqual([
        ['Checking', '5000.00'],
        ['Opening Balance Equity', '-5000.00'],
        ['Fuel Expense', '0.00'],
      ]);
    }
  });

  it('keeps both when an account has an undated Beginning Balance row and a dated entry with that memo', () => {
    const a = analyze([
      ...TITLE,
      DC_HEADER,
      ['10100 · Checking'],
      ['Beginning Balance', '', '', '', '', '', '', '', '', '1,000.00'],
      ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '30000 · Opening Balance Equity', '5,000.00', '', '6,000.00'],
      ['Total 10100 · Checking', '', '', '', '', '', '', '5,000.00', '0.00', '6,000.00'],
      ['30000 · Opening Balance Equity'],
      ['Beginning Balance', '', '', '', '', '', '', '', '', '1,000.00'],
      ['', 'General Journal', '01/01/2024', 'OB', '', 'Beginning Balance', '10100 · Checking', '', '5,000.00', '6,000.00'],
      ['Total 30000 · Opening Balance Equity', '', '', '', '', '', '', '0.00', '5,000.00', '6,000.00'],
      ['TOTAL', '', '', '', '', '', '', '5,000.00', '5,000.00', '0.00'],
    ]);
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(a.transactions[0]).toMatchObject({ type: 'General Journal', date: '2024-01-01', memo: 'Beginning Balance' });
    expect(a.accounts.map((x) => [x.name, x.beginning, x.ending])).toEqual([
      ['Checking', '1000.00', '6000.00'],
      ['Opening Balance Equity', '-1000.00', '-6000.00'],
    ]);
  });
});

// ---------------------------------------------------------------------------
// Item 16
// ---------------------------------------------------------------------------

describe('item 16: a report with a Debit column but no Credit column', () => {
  const withoutCredit = OPENING_JOURNAL_DC.map((r) => (r.length === DC_HEADER.length ? [...r.slice(0, 8), r[9]] : r));

  it('is refused, saying which column is missing and how to add it', () => {
    expect(withoutCredit[3]).toEqual(['', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Balance']);
    expect(() => parse(withoutCredit)).toThrow(
      'The report has a Debit column but no Credit column. In QuickBooks, Customize Report → Display: tick Credit, then export it again.',
    );
  });

  it('the Debit/Credit and the Amount layouts are still read', () => {
    expect(parse(OPENING_JOURNAL_DC).columns).toMatchObject({ debitCredit: true, amount: false });
    expect(parse(OPENING_JOURNAL_AMOUNT).columns).toMatchObject({ debitCredit: false, amount: true });
  });
});

// ---------------------------------------------------------------------------
// Item 17
// ---------------------------------------------------------------------------

describe('item 17: amount cells', () => {
  it('reads a Unicode minus and currency marks around the number', () => {
    const read = (s: string) => parseAmount(s)?.toFixed(2) ?? null;
    expect(read('−1,234.56')).toBe('-1234.56');
    expect(read('CA$1,234.56')).toBe('1234.56');
    expect(read('US$10')).toBe('10.00');
    expect(read('A$ 5.00')).toBe('5.00');
    expect(read('€5.00')).toBe('5.00');
    expect(read('£1,000.00')).toBe('1000.00');
    expect(read('1,234.56 USD')).toBe('1234.56');
    expect(read('USD 1,234.56')).toBe('1234.56');
    expect(read('1,234.56 €')).toBe('1234.56');
    // The sign or the brackets on either side of the mark.
    expect(read('-CA$25.00')).toBe('-25.00');
    expect(read('CA$-25.00')).toBe('-25.00');
    expect(read('(CA$25.00)')).toBe('-25.00');
    expect(read('CA$(25.00)')).toBe('-25.00');
    expect(read('−€25.00')).toBe('-25.00');
    expect(read('(25.00) USD')).toBe('-25.00');
    expect(read('(25.00 USD)')).toBe('-25.00');
    expect(read('25.00- CAD')).toBe('-25.00');
    expect(read('−£0.01')).toBe('-0.01');
  });

  it('still does not read text, document numbers or dates as amounts', () => {
    const notAmounts = [
      'Checking', '12abc', '1001A', 'A1001', 'INV 1001', 'INV-1001', 'CHK1001', 'ACH 500', 'DEP 12', 'EFT1',
      'USD', 'CAD', 'CA$', '€', '−', '--5', '−−5', '1.2.3', '01/02/2024', '2024-01-02', 'Total', 'N/A', 'x5',
      'usd 5.00', '5.00 usd', 'USDA 5', 'EURO 5', '5 EUROS', 'CAD CAD 5', 'CA$ CA$5', '€€5', '5 USD USD',
      'Net 30', '2 700,00', '12,50', '1.234,56 €', '#1001', 'No. 5', 'Q1 2024',
    ];
    expect(notAmounts.filter((s) => parseAmount(s) !== null)).toEqual([]);
  });

  it('reads every form it read before exactly as before', () => {
    const read = (s: string) => parseAmount(s)?.toFixed(2) ?? null;
    expect(read('1,234.56')).toBe('1234.56');
    expect(read('(1,234.56)')).toBe('-1234.56');
    expect(read('-50')).toBe('-50.00');
    expect(read('75.10-')).toBe('-75.10');
    expect(read('$5.00')).toBe('5.00');
    expect(read('$(1,234.56)')).toBe('-1234.56');
    expect(read('-$5.00')).toBe('-5.00');
    expect(read(' (0.01) ')).toBe('-0.01');
    expect(read('+12')).toBe('12.00');
    expect(read('.5')).toBe('0.50');
    expect(read('1234.5599999999999')).toBe('1234.56');
    expect(read('4.5474735088646412E-13')).toBe('0.00');
    expect(read('1E3')).toBe('1000.00');
    expect(read('1 234.56')).toBe('1234.56');
    expect(read('')).toBeNull();
    expect(read('   ')).toBeNull();
    expect(parseAmount(null)).toBeNull();
    expect(parseAmount(undefined)).toBeNull();
  });

  it('a General Ledger written with a Unicode minus and a currency prefix is read in full', () => {
    const a = analyze([
      ...TITLE,
      DC_HEADER,
      ['10100 · Checking', '', '', '', '', '', '', '', '', 'CA$100.00'],
      ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '60100 · Fuel Expense', '', 'CA$1,234.56', '−CA$1,134.56'],
      ['Total 10100 · Checking', '', '', '', '', '', '', 'CA$0.00', 'CA$1,234.56', '−1,134.56'],
      ['30000 · Opening Balance Equity', '', '', '', '', '', '', '', '', '100.00 CAD'],
      ['Total 30000 · Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '100.00 CAD'],
      ['60100 · Fuel Expense', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '10100 · Checking', 'CA$1,234.56', '', 'CA$1,234.56'],
      ['Total 60100 · Fuel Expense', '', '', '', '', '', '', '1,234.56', '0.00', '1,234.56'],
      ['TOTAL', '', '', '', '', '', '', '1,234.56', '1,234.56', '0.00'],
    ]);
    expect(a.errors).toEqual([]);
    expect(a.review).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(a.transactions[0].lines.map((l) => [l.debit, l.credit]).sort()).toEqual([
      ['0.00', '1234.56'],
      ['1234.56', '0.00'],
    ]);
    expect(a.accounts.map((x) => [x.name, x.beginning, x.ending])).toEqual([
      ['Checking', '100.00', '-1134.56'],
      ['Opening Balance Equity', '-100.00', '-100.00'],
      ['Fuel Expense', '0.00', '1234.56'],
    ]);
  });

  const withCell = (rowIdx: number, colIdx: number, text: string) =>
    OPENING_JOURNAL_DC.map((r, i) => (i === rowIdx ? r.map((c, j) => (j === colIdx ? text : c)) : r));

  it('an amount cell that cannot be read is a row error naming the row and the cell', () => {
    // Row 6 of the file is the opening journal's Checking line; column 7 is Debit.
    const report = parse(withCell(5, 7, '12abc'));
    const hits = report.errors.filter((e) => e.includes('"12abc"'));
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/^Row 6: "12abc" in the Debit column /);
    // On a Total row and in the Balance column too.
    expect(parse(withCell(8, 9, '5,160.00 approx')).errors.filter((e) => e.includes('approx'))).toEqual([
      expect.stringMatching(/^Row 9: "5,160\.00 approx" in the Balance column /),
    ]);
    // The whole report is blocked, not only that row.
    expect(analyzeGl(report).errors.some((e) => e.includes('"12abc"'))).toBe(true);
  });

  it('an amount written with a decimal comma keeps its own message', () => {
    const report = parse(withCell(5, 7, '5 000,00'));
    expect(report.errors.filter((e) => e.includes('5 000,00'))).toEqual([expect.stringMatching(/^Row 6: "5 000,00" is written with a decimal comma/)]);
  });

  it('a dash or a bare currency sign in an amount cell is an empty cell, as before', () => {
    // Excel's accounting format prints a zero as "-" (" $ -   " in a CSV saved from Excel).
    // (The same books with another memo, so this does not depend on item 3.)
    let rows = OPENING_JOURNAL_DC.map((r) => r.map((c) => (c === 'Beginning Balance' ? 'Opening entry' : c)));
    // Empty cells of: the journal's Checking line (Credit), the check (Debit), the journal's equity
    // line (Debit), the check's expense line (Credit), the Checking heading (Debit); and the zero
    // Debit on the equity Total row.
    for (const [r, c, text] of [[5, 8, '-'], [6, 7, ' $ -   '], [10, 7, '—'], [16, 8, '–'], [4, 7, '$'], [11, 7, '−']] as const) {
      expect([r, c, ['', '0.00'].includes(rows[r][c])]).toEqual([r, c, true]);
      rows = rows.map((row, i) => (i === r ? row.map((cell, j) => (j === c ? text : cell)) : row));
    }
    expectOpeningJournalKept(analyze(rows), 'Opening entry');
  });

  it('a report full of unreadable amounts lists the first rows and counts the rest', () => {
    const rows: string[][] = [...TITLE, DC_HEADER, ['10100 · Checking', '', '', '', '', '', '', '', '', '0.00']];
    for (let i = 0; i < 40; i++) rows.push(['', 'Check', '01/03/2024', String(i), 'Gas Co', '', 'Fuel', '', `R ${i + 1}.00`, '']);
    const errors = parse(rows).errors.filter((e) => /can't be read as an amount|amounts that can't be read/.test(e));
    expect(errors.length).toBeLessThanOrEqual(11);
    expect(errors[0]).toMatch(/^Row 6: "R 1\.00" in the Credit column /);
    expect(errors[errors.length - 1]).toMatch(/30 more row/);
  });

  it('a PDF amount with a currency prefix or a Unicode minus goes to its own column', () => {
    // A right-aligned amount is placed by its right edge. Before, "CA$1,234,567.89" was not seen
    // as an amount and was placed by its left edge, which put a wide Credit under Debit.
    const size = 7;
    const item = (str: string, x: number, right: number, y: number) => ({ str, x, right, y, size });
    const header = (y: number) => [
      item('Type', 70, 86, y), item('Date', 135, 151, y), item('Num', 176, 190, y), item('Name', 222, 240, y),
      item('Memo', 302, 322, y), item('Split', 446, 460, y), item('Debit', 603, 620, y), item('Credit', 660, 682, y),
      item('Balance', 725, 752, y),
    ];
    const pages = [[
      { y: 580, items: [item('Import Fix Co', 350, 420, 580)] },
      { y: 530, items: header(530) },
      { y: 516, items: [item('Checking', 20, 50, 516)] },
      { y: 502, items: [
        item('Check', 70, 90, 502), item('01/03/2024', 135, 170, 502), item('7', 176, 180, 502), item('Gas Co', 222, 245, 502),
        item('Fuel', 446, 460, 502), item('CA$1,234,567.89', 626, 682, 502), item('−1,234,567.89', 702, 752, 502),
      ] },
      { y: 488, items: [
        item('Deposit', 70, 95, 488), item('01/04/2024', 135, 170, 488), item('Sales', 446, 465, 488),
        item('€1,234,567.89', 568, 620, 488), item('(£1,000,000.00)', 696, 752, 488),
      ] },
    ]];
    const grid = pdfLinesToGrid(pages, isGlHeaderCells);
    const head = grid.find((r) => r.cells.includes('Debit'))!.cells;
    const at = (row: number, name: string) => grid[row].cells[head.indexOf(name)];
    const check = grid.findIndex((r) => r.cells.includes('Check'));
    expect([at(check, 'Debit'), at(check, 'Credit'), at(check, 'Balance')]).toEqual(['', 'CA$1,234,567.89', '−1,234,567.89']);
    const deposit = grid.findIndex((r) => r.cells.includes('Deposit'));
    expect([at(deposit, 'Debit'), at(deposit, 'Credit'), at(deposit, 'Balance')]).toEqual(['€1,234,567.89', '', '(£1,000,000.00)']);
  });
});

// ---------------------------------------------------------------------------
// Item 7, "also check": accounts whose names start with "Total"
// ---------------------------------------------------------------------------

describe('item 7 (also check): an account named "Total …"', () => {
  // The account type is given, as the person would on the mapping step: "Total Wine" alone says
  // nothing about its type, and these tests are about how the rows are read, not about that guess.
  it('"Total Wine" and its closing row "Total Total Wine" (Debit/Credit, balance on the heading)', () => {
    const a = analyze([
      ...TITLE,
      DC_HEADER,
      ['Checking', '', '', '', '', '', '', '', '', '100.00'],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Total Wine', '', '40.00', '60.00'],
      ['Total Checking', '', '', '', '', '', '', '0.00', '40.00', '60.00'],
      ['Opening Balance Equity', '', '', '', '', '', '', '', '', '100.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '100.00'],
      ['Total Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Checking', '40.00', '', '40.00'],
      ['Total Total Wine', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['TOTAL', '', '', '', '', '', '', '40.00', '40.00', '0.00'],
    ], { typeOverrides: { 'total wine': 'Expense' } });
    expect(a.errors).toEqual([]);
    expect(a.warnings.filter((w) => /Total row/.test(w))).toEqual([]);
    expect(a.accounts.map((x) => [x.fullName, x.beginning, x.ending, x.lineCount])).toEqual([
      ['Checking', '100.00', '60.00', 1],
      ['Opening Balance Equity', '-100.00', '-100.00', 0],
      ['Total Wine', '0.00', '40.00', 1],
    ]);
    expect(a.transactions).toHaveLength(1);
    expect(a.review).toEqual([]);
  });

  it('the same in an Amount-column export with Beginning Balance rows, and Total rows left blank where nothing moved', () => {
    // Amounts and balances printed debit-positive (equity shows as a negative balance).
    const report = parse([
      ...TITLE,
      AMOUNT_HEADER,
      ['Checking'],
      ['Beginning Balance', '', '', '', '', '', '', '', '100.00'],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Total Wine', '-40.00', '60.00'],
      ['Total Checking', '', '', '', '', '', '', '-40.00', '60.00'],
      ['Opening Balance Equity'],
      ['Beginning Balance', '', '', '', '', '', '', '', '-100.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '', '-100.00'],
      ['Total Wine'],
      ['Beginning Balance', '', '', '', '', '', '', '', ''],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Checking', '40.00', '40.00'],
      ['Total Total Wine', '', '', '', '', '', '', '40.00', '40.00'],
      // An account that starts with "Total" and has no activity: only a balance on its rows.
      ['Total Care Insurance'],
      ['Total Total Care Insurance', '', '', '', '', '', '', '', ''],
      ['TOTAL', '', '', '', '', '', '', '0.00', '0.00'],
    ]);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((x) => [x.fullName, x.lines.length, x.total !== null])).toEqual([
      ['Checking', 1, true],
      ['Opening Balance Equity', 0, true],
      ['Total Wine', 1, true],
      ['Total Care Insurance', 0, true],
    ]);
    expect(report.grandTotal).not.toBeNull();
    const a = analyzeGl(report, { typeOverrides: { 'total wine': 'Expense', 'total care insurance': 'Expense' } });
    expect(a.errors).toEqual([]);
    expect(a.meta.convention).toBe('debit-positive');
    expect(a.transactions).toHaveLength(1);
    expect(a.accounts.map((x) => [x.fullName, x.beginning, x.ending])).toEqual([
      ['Checking', '100.00', '60.00'],
      ['Opening Balance Equity', '-100.00', '-100.00'],
      ['Total Wine', '0.00', '40.00'],
      ['Total Care Insurance', '0.00', '0.00'],
    ]);
  });

  it('a sub-account named "Total …" under another parent, with indentation', () => {
    const report = parse([
      ...TITLE,
      ['', '', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Credit', 'Balance'],
      ['Checking', '', '', '', '', '', '', '', '', '', '100.00'],
      ['', '', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Beverages:Total Wine', '', '40.00', '60.00'],
      ['Total Checking', '', '', '', '', '', '', '', '0.00', '40.00', '60.00'],
      ['Opening Balance Equity', '', '', '', '', '', '', '', '', '', '100.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '', '0.00', '0.00', '100.00'],
      ['Beverages', '', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Total Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['', '', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Checking', '40.00', '', '40.00'],
      ['', 'Total Total Wine', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['Total Beverages', '', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['TOTAL', '', '', '', '', '', '', '', '40.00', '40.00', '0.00'],
    ]);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((x) => x.fullName)).toEqual(['Checking', 'Opening Balance Equity', 'Beverages', 'Beverages:Total Wine']);
    const a = analyzeGl(report, { typeOverrides: { beverages: 'Expense' } });
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(a.accounts.map((x) => [x.fullName, x.ending])).toEqual([
      ['Checking', '60.00'],
      ['Opening Balance Equity', '-100.00'],
      ['Beverages', '0.00'],
      ['Beverages:Total Wine', '40.00'],
    ]);
  });

  it('a sub-account named "Total" plus its parent\'s own name ("Wine" → "Total Wine")', () => {
    const report = parse([
      ...TITLE,
      ['', '', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Credit', 'Balance'],
      ['Checking', '', '', '', '', '', '', '', '', '', '100.00'],
      ['', '', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Wine:Total Wine', '', '40.00', '60.00'],
      ['Total Checking', '', '', '', '', '', '', '', '0.00', '40.00', '60.00'],
      ['Opening Balance Equity', '', '', '', '', '', '', '', '', '', '100.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '', '0.00', '0.00', '100.00'],
      ['Wine', '', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Total Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['', '', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Checking', '40.00', '', '40.00'],
      ['', 'Total Total Wine', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['Total Wine', '', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['TOTAL', '', '', '', '', '', '', '', '40.00', '40.00', '0.00'],
    ]);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((x) => x.fullName)).toEqual(['Checking', 'Opening Balance Equity', 'Wine', 'Wine:Total Wine']);
    const a = analyzeGl(report, { typeOverrides: { wine: 'Expense' } });
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(a.accounts.map((x) => [x.fullName, x.ending])).toEqual([
      ['Checking', '60.00'],
      ['Opening Balance Equity', '-100.00'],
      ['Wine', '0.00'],
      ['Wine:Total Wine', '40.00'],
    ]);
  });

  it('"Wine" with nothing in it, followed by a separate account "Total Wine": two accounts side by side', () => {
    // The first "Total Wine" row is the Total row of "Wine" (blank, nothing moved); the second is
    // the heading of the account "Total Wine". Neither is a sub-account of the other.
    const report = parse([
      ...TITLE,
      DC_HEADER,
      ['Checking', '', '', '', '', '', '', '', '', '100.00'],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Total Wine', '', '40.00', '60.00'],
      ['Total Checking', '', '', '', '', '', '', '0.00', '40.00', '60.00'],
      ['Opening Balance Equity', '', '', '', '', '', '', '', '', '100.00'],
      ['Total Opening Balance Equity', '', '', '', '', '', '', '0.00', '0.00', '100.00'],
      ['Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['Total Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['Total Wine', '', '', '', '', '', '', '', '', '0.00'],
      ['', 'Check', '01/03/2024', '7', 'Wine Co', '', 'Checking', '40.00', '', '40.00'],
      ['Total Total Wine', '', '', '', '', '', '', '40.00', '0.00', '40.00'],
      ['TOTAL', '', '', '', '', '', '', '40.00', '40.00', '0.00'],
    ]);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((x) => [x.fullName, x.lines.length, x.total !== null])).toEqual([
      ['Checking', 1, true],
      ['Opening Balance Equity', 0, true],
      ['Wine', 0, true],
      ['Total Wine', 1, true],
    ]);
    const a = analyzeGl(report, { typeOverrides: { wine: 'Expense', 'total wine': 'Expense' } });
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(1);
    expect(account(a, 'Total Wine').ending).toBe('40.00');
  });
});

// ---------------------------------------------------------------------------
// Round 2
// ---------------------------------------------------------------------------

/** OPENING_JOURNAL_DC with another memo, so these tests do not depend on item 3. */
const PLAIN_DC = OPENING_JOURNAL_DC.map((r) => r.map((c) => (c === 'Beginning Balance' ? 'Opening entry' : c)));
const setCell = (rows: string[][], rowIdx: number, colIdx: number, text: string) =>
  rows.map((r, i) => (i === rowIdx ? r.map((c, j) => (j === colIdx ? text : c)) : r));
const UNREADABLE = /can't be read as an amount/;

describe('item 17, round 2: an unreadable amount cell blocks the report only on a row that is used', () => {
  it('a note under an amount column after the TOTAL row is ignored with a warning, as before', () => {
    const report = parse([
      ...PLAIN_DC,
      ['', '', '', '', '', '', '', '', '', 'Unaudited'],
      ['', '', '', '', '', '', '', 'Prepared by JS', '', ''],
    ]);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual(['Row 20 ignored: "Unaudited".', 'Row 21 ignored: "Prepared by JS".']);
    expectOpeningJournalKept(analyzeGl(report), 'Opening entry');
  });

  it('a PDF footer line whose page number falls under Balance is ignored with a warning, as before', () => {
    const footer = (page: string) => ['', '', '', '', '', 'Prepared for the bank', 'by the bookkeeper', '', '', page];
    // After the Total row of the first account (a page break) and after the TOTAL row.
    const report = parse([...PLAIN_DC.slice(0, 9), footer('Page 1'), ...PLAIN_DC.slice(9), footer('Page 2 of 2')]);
    expect(report.errors).toEqual([]);
    expect(report.warnings).toEqual([
      'Row 10 ignored: "Prepared for the bank by the bookkeeper Page 1".',
      'Row 21 ignored: "Prepared for the bank by the bookkeeper Page 2 of 2".',
    ]);
    expectOpeningJournalKept(analyzeGl(report), 'Opening entry');
  });

  it('a footer note at the left margin with its page number under Balance does not block the report either', () => {
    // The note reads like an account heading (as it did before); the page number is not an amount
    // that failed to read.
    const report = parse([...PLAIN_DC, ['Prepared for the bank', '', '', '', '', '', '', '', '', 'Page 1']]);
    expect(report.errors).toEqual([]);
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(3);
    expect(account(a, 'Checking').ending).toBe('5160.00');
  });

  it('a transaction row with an unreadable cell is still read, and reported', () => {
    // The check's running balance (row 7 of the file) cannot be read; its 40.00 credit can.
    const report = parse(setCell(PLAIN_DC, 6, 9, 'x4,960.00'));
    expect(report.errors).toEqual([expect.stringMatching(/^Row 7: "x4,960\.00" in the Balance column can't be read as an amount\./)]);
    const checking = report.accounts[0];
    expect(checking.lines.map((l) => [l.type, l.debit, l.credit, l.balance])).toEqual([
      ['General Journal', '5000.00', '0.00', '5000.00'],
      ['Check', '0.00', '40.00', null],
      ['Deposit', '200.00', '0.00', '5160.00'],
    ]);
    // Nothing else about the report changed: only this error stands in the way.
    const a = analyzeGl(report);
    expect(a.errors).toEqual(report.errors);
    expect(a.transactions).toHaveLength(3);
  });

  it('a heading, a Total row and a Beginning Balance row with an unreadable cell are still used, and reported', () => {
    const report = parse([
      ...TITLE,
      DC_HEADER,
      ['10100 · Checking', '', '', '', '', '', '', '', '', 'about 0.00'],
      // Ironbooks' own ledger workbook writes "Beginning Balance" in the Memo column, on a row with
      // no label and no date.
      ['', '', '', '', '', 'Beginning Balance', '', '', '', '5,000.00 approx'],
      ['', 'Check', '01/03/2024', '7', 'Gas Co', '', '60100 · Fuel Expense', '', '40.00', '4,960.00'],
      ['Total 10100 · Checking', '', '', '', '', '', '', 'n/a', '40.00', '4,960.00'],
    ]);
    expect(report.errors).toEqual([
      expect.stringMatching(/^Row 5: "about 0\.00" in the Balance column /),
      expect.stringMatching(/^Row 6: "5,000\.00 approx" in the Balance column /),
      expect.stringMatching(/^Row 8: "n\/a" in the Debit column /),
    ]);
    expect(report.accounts).toHaveLength(1);
    expect(report.accounts[0]).toMatchObject({
      name: 'Checking',
      headerBalance: null,
      beginningRow: '0.00',
      total: { debit: null, credit: '40.00', balance: '4960.00' },
    });
    expect(report.accounts[0].lines).toHaveLength(1);
  });
});

describe('item 16, round 2: Debit and Amount columns but no Credit column', () => {
  it('is refused with the same message (Amount is not read when there is a Debit column)', () => {
    const rows = OPENING_JOURNAL_DC.map((r) => (r.length === DC_HEADER.length ? r.map((c, j) => (j === 8 && c === 'Credit' ? 'Amount' : c)) : r));
    expect(rows[3]).toEqual(['', 'Type', 'Date', 'Num', 'Name', 'Memo', 'Split', 'Debit', 'Amount', 'Balance']);
    expect(() => parse(rows)).toThrow(
      'The report has a Debit column but no Credit column. In QuickBooks, Customize Report → Display: tick Credit, then export it again.',
    );
  });
});

describe('item 17, round 2: numbers no ledger can hold, and double negatives', () => {
  const read = (s: string) => parseAmount(s)?.toFixed(2) ?? null;

  it('an exponent of more than three digits is not an amount (it used to hang or run out of memory)', () => {
    // The mildest one first: on the released code this test must fail here, before the big ones.
    expect(read('1e1000')).toBeNull();
    expect(read('1E-1000')).toBeNull();
    expect(read('1e3000000')).toBeNull();
    expect(read('1e99999999999999999')).toBeNull();
    expect(read('-1e99999999999999999')).toBeNull();
    expect(read('(1e+99999999999999999)')).toBeNull();
    expect(read('1e-99999999999999999')).toBeNull();
  });

  it('a number larger than the ledger can hold is not an amount, and never throws', () => {
    expect(read('10000000000000.00')).toBeNull();
    expect(read('10,000,000,000,000.00')).toBeNull();
    expect(read('(10,000,000,000,000.00)')).toBeNull();
    expect(read('-9999999999999.995')).toBeNull();
    expect(read('1e13')).toBeNull();
    expect(read('1e308')).toBeNull();
    expect(read('1e999')).toBeNull();
    // Up to the limit, and spreadsheet numbers written with an exponent, read as before.
    expect(read('9999999999999.99')).toBe('9999999999999.99');
    expect(read('(9,999,999,999,999.99)')).toBe('-9999999999999.99');
    expect(read('1e12')).toBe('1000000000000.00');
    expect(read('1E3')).toBe('1000.00');
    expect(read('1.5e+2')).toBe('150.00');
    expect(read('4.5474735088646412E-13')).toBe('0.00');
    expect(read('-2.2737367544323206e-13')).toBe('0.00');
    expect(read('1e-400')).toBe('0.00');
  });

  it('such a cell in a General Ledger is a row error', () => {
    // Row 6 of the file is the opening journal's Checking line; column 7 is Debit.
    expect(parse(setCell(PLAIN_DC, 5, 7, '1e1000')).errors.filter((e) => UNREADABLE.test(e))).toEqual([
      expect.stringMatching(/^Row 6: "1e1000" in the Debit column /),
    ]);
    expect(parse(setCell(PLAIN_DC, 5, 7, '10,000,000,000,000.00')).errors.filter((e) => UNREADABLE.test(e))).toEqual([
      expect.stringMatching(/^Row 6: "10,000,000,000,000\.00" in the Debit column /),
    ]);
  });

  it('brackets around a minus, or a minus at both ends, is not an amount (it used to read as a positive)', () => {
    expect(['(-5)', '-5-', '(5-)', '(-1,234.56)', '-$5.00-', '($-5.00)', '(−5)', '−5−', '(5−)', '-5−'].filter((s) => parseAmount(s) !== null)).toEqual([]);
    // One negative mark still reads.
    expect(read('(5)')).toBe('-5.00');
    expect(read('-5')).toBe('-5.00');
    expect(read('5-')).toBe('-5.00');
    expect(read('−5')).toBe('-5.00');
    expect(read('5−')).toBe('-5.00');
  });

  it('a double negative in a General Ledger is a row error, not a debit turned into a credit', () => {
    // Row 7 of the file is the check; column 8 is Credit.
    const report = parse(setCell(PLAIN_DC, 6, 8, '(-40.00)'));
    expect(report.errors.filter((e) => UNREADABLE.test(e))).toEqual([expect.stringMatching(/^Row 7: "\(-40\.00\)" in the Credit column /)]);
  });
});

describe('phase 6: the report period in the title block', () => {
  it('days within one month: "December 1 - 15, 2028"', () => {
    const want = { start: '2028-12-01', end: '2028-12-15' };
    expect(parsePeriodLabel('December 1 - 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('December 1-15, 2028')).toEqual(want);
    expect(parsePeriodLabel('December 1 through 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('Dec 1 - 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('Dec. 1 to 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('December 1 – 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('December 1 — 15, 2028')).toEqual(want);
    expect(parsePeriodLabel('February 1 - 29, 2024')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    // Not a period: the days run backwards, or the word is not a month.
    expect(parsePeriodLabel('December 15 - 1, 2028')).toBeNull();
    expect(parsePeriodLabel('Suite 1 - 15, 2028')).toBeNull();
    expect(parsePeriodLabel('Decade 1 - 15, 2028')).toBeNull();
  });

  it('one whole month: "January 2024"', () => {
    expect(parsePeriodLabel('January 2024')).toEqual({ start: '2024-01-01', end: '2024-01-31' });
    expect(parsePeriodLabel('February 2024')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(parsePeriodLabel('February 2023')).toEqual({ start: '2023-02-01', end: '2023-02-28' });
    expect(parsePeriodLabel('Dec 2028')).toEqual({ start: '2028-12-01', end: '2028-12-31' });
    expect(parsePeriodLabel('Sept. 2025')).toEqual({ start: '2025-09-01', end: '2025-09-30' });
    // Only when the line is nothing else, and the word is a month: a company name is not a period.
    expect(parsePeriodLabel('Marchetti 2024')).toBeNull();
    expect(parsePeriodLabel('Mayfair 2024')).toBeNull();
    expect(parsePeriodLabel('June 2024 Holdings')).toBeNull();
    expect(parsePeriodLabel('Fiscal June 2024')).toBeNull();
  });

  it('an em dash separates the two dates like a hyphen or an en dash', () => {
    const year = { start: '2024-01-01', end: '2024-12-31' };
    expect(parsePeriodLabel('January 1 — December 31, 2024')).toEqual(year);
    expect(parsePeriodLabel('January — December 2024')).toEqual(year);
    expect(parsePeriodLabel('01/01/2024 — 12/31/2024')).toEqual(year);
    expect(parsePeriodLabel('01/01/2024—12/31/2024')).toEqual(year);
    expect(parsePeriodLabel('January 1 – December 31, 2024')).toEqual(year);
    expect(parsePeriodLabel('January – December 2024')).toEqual(year);
  });

  it('a day its month does not have is refused ("June 31" used to read as July 1)', () => {
    expect(parsePeriodLabel('January 1 through June 31, 2024')).toBeNull();
    expect(parsePeriodLabel('February 30 through March 31, 2024')).toBeNull();
    expect(parsePeriodLabel('January 1 through February 29, 2023')).toBeNull();
    expect(parsePeriodLabel('January 0 through June 30, 2024')).toBeNull();
    expect(parsePeriodLabel('As of June 31, 2024')).toBeNull();
    expect(parsePeriodLabel('As of February 29, 2023')).toBeNull();
    expect(parsePeriodLabel('June 1 - 31, 2024')).toBeNull();
  });

  it('every label read before reads the same', () => {
    expect(parsePeriodLabel('January 1 through December 31, 2024')).toEqual({ start: '2024-01-01', end: '2024-12-31' });
    expect(parsePeriodLabel('January 1, 2023 through June 30, 2024')).toEqual({ start: '2023-01-01', end: '2024-06-30' });
    expect(parsePeriodLabel('Jan 1 - Dec 31, 2024')).toEqual({ start: '2024-01-01', end: '2024-12-31' });
    expect(parsePeriodLabel('February 1 through February 29, 2024')).toEqual({ start: '2024-02-01', end: '2024-02-29' });
    expect(parsePeriodLabel('January through December 2024')).toEqual({ start: '2024-01-01', end: '2024-12-31' });
    expect(parsePeriodLabel('October 2023 through September 2024')).toEqual({ start: '2023-10-01', end: '2024-09-30' });
    expect(parsePeriodLabel('January - February 2024')).toEqual({ start: '2024-01-01', end: '2024-02-29' });
    expect(parsePeriodLabel('07/01/2024 - 12/31/2024')).toEqual({ start: '2024-07-01', end: '2024-12-31' });
    expect(parsePeriodLabel('7/1/24 to 12/31/24')).toEqual({ start: '2024-07-01', end: '2024-12-31' });
    expect(parsePeriodLabel('As of December 31, 2024')).toEqual({ end: '2024-12-31' });
    expect(parsePeriodLabel('As of 12/31/2024')).toEqual({ end: '2024-12-31' });
    expect(parsePeriodLabel('General Ledger')).toBeNull();
    expect(parsePeriodLabel('Accrual Basis')).toBeNull();
    expect(parsePeriodLabel('All Dates')).toBeNull();
    expect(parsePeriodLabel('Import Fix Co')).toBeNull();
    expect(parsePeriodLabel('')).toBeNull();
  });

  it('a General Ledger titled with a within-month range or a single month gets that period', () => {
    const titled = (label: string) => parse([['Import Fix Co'], ['General Ledger'], [label], ...OPENING_JOURNAL_DC.slice(3)]).period;
    expect(titled('January 1 - 15, 2024')).toEqual({ start: '2024-01-01', end: '2024-01-15', label: 'January 1 - 15, 2024' });
    expect(titled('January 2024')).toEqual({ start: '2024-01-01', end: '2024-01-31', label: 'January 2024' });
    expect(titled('January 1 — January 31, 2024')).toEqual({ start: '2024-01-01', end: '2024-01-31', label: 'January 1 — January 31, 2024' });
    // An impossible date gives no period (the dates of the transactions are used instead).
    expect(titled('January 1 through January 32, 2024')).toEqual({});
  });
});

describe("phase 6: an account's rows against the activity on its Total row", () => {
  const TOTAL_MISMATCH = /its rows add up to .* but the Total row shows/;

  it('is checked when one side of the Total row is blank (the blank side is zero)', () => {
    // Total 10100 · Checking (row 9 of the file): Debit 5,300.00 where the rows add up to 5,200.00,
    // Credit left blank where the rows hold a 40.00 check.
    const rows = setCell(setCell(PLAIN_DC, 8, 7, '5,300.00'), 8, 8, '');
    expect(analyze(rows).errors.filter((e) => TOTAL_MISMATCH.test(e))).toEqual([
      '"Checking": its rows add up to debits 5200.00 / credits 40.00, but the Total row shows 5300.00 / 0.00. Some rows may be missing or misread.',
    ]);
    // The debit side right, the credit side blank: the 40.00 credit is still unaccounted for.
    expect(analyze(setCell(PLAIN_DC, 8, 8, '')).errors.filter((e) => TOTAL_MISMATCH.test(e))).toEqual([
      '"Checking": its rows add up to debits 5200.00 / credits 40.00, but the Total row shows 5200.00 / 0.00. Some rows may be missing or misread.',
    ]);
  });

  it('a Total row that leaves the side with no activity blank passes, as before', () => {
    // Opening Balance Equity and Sales have no debits, Fuel Expense no credits.
    let rows = PLAIN_DC;
    for (const [r, c] of [[11, 7], [14, 7], [17, 8]] as const) {
      expect(rows[r][c]).toBe('0.00');
      rows = setCell(rows, r, c, '');
    }
    expectOpeningJournalKept(analyze(rows), 'Opening entry');
  });

  it('a Total row with both sides blank shows no activity to check, as before', () => {
    const rows = setCell(setCell(PLAIN_DC, 8, 7, ''), 8, 8, '');
    expectOpeningJournalKept(analyze(rows), 'Opening entry');
  });
});

describe('phase 6: QuickBooks Online "Total for X" rows (still refused, with one message)', () => {
  it('a ledger with "Total for X" rows is still refused, not read with every ending balance at zero', () => {
    // QuickBooks Online prints no ending balance on its Total rows, and the reader takes an
    // account's ending balance from its Total row (a blank there is zero). Closing "Checking" on
    // "Total for Checking" would accept this report with wrong balances, so it stays refused.
    const report = parse([
      ['Import Fix Co'],
      ['General Ledger'],
      ['January 2024'],
      ['', 'Date', 'Transaction Type', 'Num', 'Name', 'Memo/Description', 'Split', 'Amount', 'Balance'],
      ['Checking', '', '', '', '', '', '', '', ''],
      ['', 'Beginning Balance', '', '', '', '', '', '', '1,000.00'],
      ['', '01/03/2024', 'Expense', '7', 'Gas Co', '', 'Fuel Expense', '-40.00', '960.00'],
      ['Total for Checking', '', '', '', '', '', '', '$-40.00', ''],
      ['Fuel Expense', '', '', '', '', '', '', '', ''],
      ['', '01/03/2024', 'Expense', '7', 'Gas Co', '', 'Checking', '40.00', '40.00'],
      ['Total for Fuel Expense', '', '', '', '', '', '', '$40.00', ''],
    ]);
    // One message for the file since the release after 1.8.13 (qbGlParse.importfix2.test.ts). It was
    // 'Row 8: "Total for Checking" does not match any open account heading.' and the same for row 11.
    expect(report.errors).toEqual([
      'This General Ledger looks like it comes from QuickBooks Online (its total rows read "Total for …"). Ironbooks reads the General Ledger report of QuickBooks Desktop. It cannot read the one from QuickBooks Online, so this file cannot be imported.',
    ]);
  });
});
