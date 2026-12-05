/**
 * A General Ledger exported from QuickBooks Online is read (since 1.8.15; 1.8.14 refused it with
 * one message). Its layout, from real QuickBooks Online exports:
 *  - columns Date, Transaction Type, Num, Name, Memo/Description, Split, Amount, Balance;
 *  - each account a heading row, an undated "Beginning Balance" row (in the Date column), its rows;
 *  - Amount and Balance in the account's own direction (positive raises the account);
 *  - "Total for X" closes X, "Total for X with sub-accounts" closes a parent; neither prints an
 *    ending balance, so each account's is worked out from its own rows (its last running balance).
 *
 * The checks that make a misread report stop rather than post: each Total row's amount must equal
 * the rows read under it, and the beginning and the ending balances must each net to zero.
 * QuickBooks Desktop reports read as before (qbGlParse.importfix2.test.ts keeps those).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import Papa from 'papaparse';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, companies, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { readCsv } from './qbGlFiles';
import { analyzeGl, parseGlGrid, type GlReport } from './qbGlParse';
import { previewGlImport, runGlImport } from './qbGlImport';
import { upload } from '@/test/fixtures/qbGlFixtures';

const parse = (rows: string[][]): GlReport => parseGlGrid(readCsv(Papa.unparse(rows)));
const TITLE = [['Online Fix Co'], ['General Ledger'], ['January 2024']];
const HEADER = ['', 'Date', 'Transaction Type', 'Num', 'Name', 'Memo/Description', 'Split', 'Amount', 'Balance'];
const blank = (label: string) => [label, '', '', '', '', '', '', '', ''];
const begin = (balance: string) => ['', 'Beginning Balance', '', '', '', '', '', '', balance];
const txn = (date: string, type: string, num: string, name: string, split: string, amount: string, balance: string) =>
  ['', date, type, num, name, '', split, amount, balance];
const total = (label: string, amount: string) => [label, '', '', '', '', '', '', amount, ''];

/** The small ledger 1.8.14 refused (qbGlParse.importfix2.test.ts, point 2). */
const SMALL: string[][] = [
  ...TITLE,
  HEADER,
  blank('Checking'),
  begin('1,000.00'),
  txn('01/03/2024', 'Expense', '7', 'Gas Co', 'Fuel Expense', '-40.00', '960.00'),
  txn('01/05/2024', 'Deposit', '', '', 'Sales', '500.00', '1,460.00'),
  total('Total for Checking', '$460.00'),
  blank('Opening Balance Equity'),
  begin('1,000.00'),
  total('Total for Opening Balance Equity', ''),
  blank('Sales'),
  txn('01/05/2024', 'Deposit', '', '', 'Checking', '500.00', '500.00'),
  total('Total for Sales', '$500.00'),
  blank('Automobile'),
  blank('   Fuel Expense'),
  txn('01/03/2024', 'Expense', '7', 'Gas Co', 'Checking', '40.00', '40.00'),
  total('   Total for Fuel Expense', '$40.00'),
  total('Total for Automobile with sub-accounts', '$40.00'),
  total('TOTAL', '$1,000.00'),
];

/**
 * A fuller one: A/R and an invoice, a credit card (credit-normal), and a parent with rows of its
 * own besides a sub-account (its own "Total for X", then "Total for X with sub-accounts").
 */
const FULL: string[][] = [
  ...TITLE,
  HEADER,
  blank('Checking'),
  begin('5,000.00'),
  txn('01/10/2024', 'Payment', '', 'Acme', 'Accounts Receivable', '300.00', '5,300.00'),
  txn('01/12/2024', 'Expense', '101', 'Office Depot', 'Office Expenses:Supplies', '-120.00', '5,180.00'),
  txn('01/20/2024', 'Expense', '102', 'Staples', 'Office Expenses', '-30.00', '5,150.00'),
  total('Total for Checking', '$150.00'),
  blank('Accounts Receivable'),
  txn('01/05/2024', 'Invoice', '1001', 'Acme', 'Sales', '300.00', '300.00'),
  txn('01/10/2024', 'Payment', '', 'Acme', 'Checking', '-300.00', '0.00'),
  total('Total for Accounts Receivable', '$0.00'),
  blank('Visa Credit Card'),
  begin('200.00'),
  txn('01/15/2024', 'Expense', '', 'Corner Cafe', 'Meals', '45.00', '245.00'),
  total('Total for Visa Credit Card', '$45.00'),
  blank('Opening Balance Equity'),
  begin('4,800.00'),
  total('Total for Opening Balance Equity', ''),
  blank('Sales'),
  txn('01/05/2024', 'Invoice', '1001', 'Acme', 'Accounts Receivable', '300.00', '300.00'),
  total('Total for Sales', '$300.00'),
  blank('Meals'),
  txn('01/15/2024', 'Expense', '', 'Corner Cafe', 'Visa Credit Card', '45.00', '45.00'),
  total('Total for Meals', '$45.00'),
  blank('Office Expenses'),
  blank('   Supplies'),
  txn('01/12/2024', 'Expense', '101', 'Office Depot', 'Checking', '120.00', '120.00'),
  total('   Total for Supplies', '$120.00'),
  txn('01/20/2024', 'Expense', '102', 'Staples', 'Checking', '30.00', '30.00'),
  total('Total for Office Expenses', '$30.00'),
  total('Total for Office Expenses with sub-accounts', '$150.00'),
  total('TOTAL', '$5,520.00'),
];

describe('reading a QuickBooks Online General Ledger', () => {
  it('the small ledger: every account closes, with its ending balance worked out from its rows', () => {
    const report = parse(SMALL);
    expect(report.errors).toEqual([]);
    expect(report.source).toBe('quickbooks-online');
    expect(report.accounts.map((a) => [a.fullName, a.beginningRow, a.total?.balance ?? null, a.lines.length])).toEqual([
      ['Checking', '1000.00', '1460.00', 2],
      ['Opening Balance Equity', '1000.00', '1000.00', 0],
      ['Sales', null, '500.00', 1],
      // The parent's balance as a Desktop parent Total row prints it: with its sub-account's.
      ['Automobile', null, '40.00', 0],
      ['Automobile:Fuel Expense', null, '40.00', 1],
    ]);
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.review).toEqual([]);
    expect(a.transactions).toHaveLength(2);
    expect(a.accounts.map((x) => [x.fullName, x.beginning, x.ending])).toEqual([
      ['Checking', '1000.00', '1460.00'],
      ['Opening Balance Equity', '-1000.00', '-1000.00'],
      ['Sales', '0.00', '-500.00'],
      ['Automobile', '0.00', '0.00'],
      ['Automobile:Fuel Expense', '0.00', '40.00'],
    ]);
  });

  it('the fuller ledger: A/R, a credit card, a parent with rows of its own', () => {
    const report = parse(FULL);
    expect(report.errors).toEqual([]);
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.review).toEqual([]);
    expect(a.transactions).toHaveLength(5);
    expect(Object.fromEntries(a.accounts.map((x) => [x.fullName, [x.beginning, x.ending]]))).toEqual({
      Checking: ['5000.00', '5150.00'],
      'Accounts Receivable': ['0.00', '0.00'],
      'Visa Credit Card': ['-200.00', '-245.00'],
      'Opening Balance Equity': ['-4800.00', '-4800.00'],
      Sales: ['0.00', '-300.00'],
      Meals: ['0.00', '45.00'],
      'Office Expenses': ['0.00', '30.00'],
      'Office Expenses:Supplies': ['0.00', '120.00'],
    });
    // Every rebuilt entry balances and pairs the right accounts.
    const pairs = a.transactions.map((t) => t.lines.map((l) => `${l.accountKey}:${l.debit}/${l.credit}`).sort().join(' '));
    expect(pairs).toHaveLength(5);
    for (const t of a.transactions) {
      const dr = t.lines.reduce((s, l) => s.plus(Money.of(l.debit)), Money.zero());
      const cr = t.lines.reduce((s, l) => s.plus(Money.of(l.credit)), Money.zero());
      expect(dr.equals(cr)).toBe(true);
    }
  });

  it('a row missing under an account: its Total row does not match, and the report is stopped', () => {
    const rows = SMALL.filter((r) => !(r[1] === '01/05/2024' && r[6] === 'Checking'));
    const report = parse(rows);
    expect(report.errors).toEqual([
      'Row 14: the rows of "Sales" add up to 0.00, but its Total row shows 500.00. Some rows may be missing or misread.',
    ]);
  });

  it('a "with sub-accounts" total that does not match its sub-accounts is stopped too', () => {
    const rows = SMALL.map((r) => (r[0] === 'Total for Automobile with sub-accounts' ? total(r[0], '$45.00') : r));
    expect(parse(rows).errors).toEqual([
      'Row 20: the rows of "Automobile" and its sub-accounts add up to 40.00, but its Total row shows 45.00. Some rows may be missing or misread.',
    ]);
  });

  it('a wrong running balance shows as an ending that does not net to zero (never posted silently)', () => {
    const rows = SMALL.map((r) => (r[1] === '01/05/2024' && r[6] === 'Sales' ? txn('01/05/2024', 'Deposit', '', '', 'Sales', '500.00', '1,560.00') : r));
    const a = analyzeGl(parse(rows));
    expect(a.errors.length).toBeGreaterThan(0);
  });

  it('a balance printed on a Total row is checked against the one the rows end at', () => {
    const withBalance = (b: string) => SMALL.map((r) => (r[0] === 'Total for Checking' ? [...total(r[0], '$460.00').slice(0, 8), b] : r));
    expect(parse(withBalance('1,460.00')).errors).toEqual([]);
    expect(parse(withBalance('1,470.00')).errors).toEqual([
      'Row 9: the Total row of "Checking" shows a balance of 1470.00, but its rows end at 1460.00. Some rows may be missing or misread.',
    ]);
  });

  /** The small ledger with Debit and Credit columns in place of Amount (a QuickBooks Online option). */
  const DC_HEADER = ['', 'Date', 'Transaction Type', 'Num', 'Name', 'Memo/Description', 'Split', 'Debit', 'Credit', 'Balance'];
  const dcBlank = (label: string) => [label, '', '', '', '', '', '', '', '', ''];
  const dcBegin = (balance: string) => ['', 'Beginning Balance', '', '', '', '', '', '', '', balance];
  const dcTxn = (date: string, type: string, name: string, split: string, debit: string, credit: string, balance: string) =>
    ['', date, type, '', name, '', split, debit, credit, balance];
  const dcTotal = (label: string, debit: string, credit: string) => [label, '', '', '', '', '', '', debit, credit, ''];
  const DC: string[][] = [
    ...TITLE,
    DC_HEADER,
    dcBlank('Checking'),
    dcBegin('1,000.00'),
    dcTxn('01/03/2024', 'Expense', 'Gas Co', 'Fuel Expense', '', '40.00', '960.00'),
    dcTxn('01/05/2024', 'Deposit', '', 'Sales', '500.00', '', '1,460.00'),
    dcTotal('Total for Checking', '$500.00', '$40.00'),
    dcBlank('Opening Balance Equity'),
    dcBegin('1,000.00'),
    dcTotal('Total for Opening Balance Equity', '', ''),
    dcBlank('Sales'),
    dcTxn('01/05/2024', 'Deposit', '', 'Checking', '', '500.00', '500.00'),
    dcTotal('Total for Sales', '', '$500.00'),
    dcBlank('Automobile'),
    dcBlank('   Fuel Expense'),
    dcTxn('01/03/2024', 'Expense', 'Gas Co', 'Checking', '40.00', '', '40.00'),
    dcTotal('   Total for Fuel Expense', '$40.00', ''),
    dcTotal('Total for Automobile with sub-accounts', '$40.00', ''),
    dcTotal('TOTAL', '$540.00', '$540.00'),
  ];

  it('with Debit and Credit columns: the debits and credits of each Total row are kept and the ledger reads', () => {
    const report = parse(DC);
    expect(report.errors).toEqual([]);
    expect(report.source).toBe('quickbooks-online');
    expect(report.accounts.find((a) => a.fullName === 'Checking')!.total).toMatchObject({ debit: '500.00', credit: '40.00', balance: '1460.00' });
    const a = analyzeGl(report);
    expect(a.errors).toEqual([]);
    expect(a.transactions).toHaveLength(2);
    expect(Object.fromEntries(a.accounts.map((x) => [x.fullName, x.ending]))).toMatchObject({
      Checking: '1460.00',
      'Opening Balance Equity': '-1000.00',
      Sales: '-500.00',
      'Automobile:Fuel Expense': '40.00',
    });
  });

  it('with Debit and Credit columns: a Total row whose debits the rows do not reach is stopped', () => {
    const rows = DC.map((r) => (r[0] === 'Total for Checking' ? dcTotal(r[0], '$510.00', '$40.00') : r));
    expect(analyzeGl(parse(rows)).errors).toEqual([
      '"Checking": its rows add up to debits 500.00 / credits 40.00, but the Total row shows 510.00 / 40.00. Some rows may be missing or misread.',
    ]);
  });

  it('a "Total for X" row with nothing open by that name is not made into an account', () => {
    const rows = [...SMALL.slice(0, -1), total('Total for Storage', ''), SMALL[SMALL.length - 1]];
    const report = parse(rows);
    expect(report.errors).toEqual([]);
    expect(report.accounts.map((a) => a.name)).not.toContain('Total for Storage');
    expect(report.warnings.some((w) => /"Total for Storage" does not match/.test(w))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Through the import, into a new company
// ---------------------------------------------------------------------------

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix3-online-gl');
let db: DB;
let userId: string;

describe('importing a QuickBooks Online General Ledger', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'online-gl@test.local', name: 'Online GL', passwordHash: 'x' }).returning();
    userId = user.id;
  }, 180_000);

  afterAll(async () => {
    await closeDb(TEST_DIR).catch(() => undefined);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle; the next run wipes the dir first. */
    }
  });

  async function balances(ctx: ServiceContext) {
    const rows = await ctx.db
      .select({
        name: accounts.name,
        dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
        cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
      .groupBy(accounts.name);
    return Object.fromEntries(rows.map((r) => [r.name, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]).filter(([, v]) => v !== '0.00'));
  }

  it('posts the opening balances and the activity, the proof matches, and a second import adds nothing', async () => {
    const [company] = await db.insert(companies).values({ name: 'Online GL Co', ownerId: userId }).returning();
    const ctx: ServiceContext = { db, companyId: company.id, userId };
    const file = { file: upload('gl.csv', Papa.unparse(FULL)) };

    const preview = await previewGlImport(ctx, file);
    expect(preview.errors).toEqual([]);

    const r = await runGlImport(ctx, file);
    expect([r.ok, r.message]).toEqual([true, r.message]);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.entriesPosted).toBe(5);
    expect(await balances(ctx)).toEqual({
      Checking: '5150.00',
      'Visa Credit Card': '-245.00',
      'Opening Balance Equity': '-4800.00',
      Sales: '-300.00',
      Meals: '45.00',
      'Office Expenses': '30.00',
      Supplies: '120.00',
    });

    const again = await runGlImport(ctx, file);
    expect(again.ok).toBe(true);
    expect(again.counts.entriesPosted).toBe(0);
    expect(again.counts.entriesAlreadyImported).toBe(5);
  });
});
