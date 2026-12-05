/**
 * Import fixes for the QuickBooks General Ledger import (lib/services/qbGlImport.ts).
 *
 * 1. A General Ledger for the next fiscal year wiped out the prior year's Profit & Loss.
 *    QuickBooks starts every income and expense account at zero on the first day of a fiscal year
 *    and shows the earlier years' net income in Retained Earnings. The opening step compared those
 *    beginning balances with the plain running balances in the books, so it posted an entry that
 *    took last year's income and expenses off their accounts (and, when some of those accounts
 *    were not in the new report, refused it as "out of balance").
 *
 *    The rule now: Ironbooks' own ledger workbook is read with running balances; any other file
 *    the QuickBooks way, with the company's fiscal year. The tests cover what that rule must not
 *    get wrong: a fiscal year set differently from QuickBooks' (refused, with the setting to
 *    change), an account QuickBooks does not close, Retained Earnings under another name, a gap
 *    inside a fiscal year, and ledgers with running balances.
 *
 * 20. Account matching ignored the chart's sub-account paths: 'Payroll Expenses:Wages' and
 *    'Cost of Labor:Wages' were both created again beside a chart that had both, or both put into
 *    the one 'Wages' a chart had.
 *
 * Phase 6: a class under an inactive parent class stopped the whole import; periods imported out
 *    of order got no hint; the route read a request of any size and decoded a damaged upload.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import Papa from 'papaparse';
import { and, eq, like, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, classes, companies, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { buildXlsxWorkbook, type XlsxCell } from '@/lib/export/xlsx';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { createAccount, updateAccount } from './accounts';
import { createClass, deactivateClass } from './dimensions';
import { balanceSheet, profitAndLoss } from './reports';
import { previewGlImport, runGlImport, suggestMatch, type ExistingAccount, type GlImportInput } from './qbGlImport';
import { fmtMoney, fxEnding, fxFullName, glCsv, SAMPLE_GL, upload, type FxAccount, type FxTxn, type GlFixture } from '@/test/fixtures/qbGlFixtures';

// The route reads the signed-in company from the session; here it is the test's company.
let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import { POST as glPOST } from '@/app/api/qb-import/gl/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-importfix-qbglimport');

let db: DB;
let userId: string;

async function newCompany(name: string, fiscalYearEnd?: string): Promise<ServiceContext> {
  const [company] = await db
    .insert(companies)
    .values({ name, ownerId: userId, ...(fiscalYearEnd ? { settings: { fiscalYearEnd } } : {}) })
    .returning();
  return { db, companyId: company.id, userId };
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'qbgl-importfix@test.local', name: 'ImportFix', passwordHash: 'x' }).returning();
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

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Debit-positive balance per account code, from the journal (posted entries only). */
async function balancesByCode(ctx: ServiceContext): Promise<Map<string, string>> {
  const rows = await ctx.db
    .select({
      code: accounts.code,
      dr: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      cr: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')))
    .groupBy(accounts.code);
  return new Map(rows.map((r) => [r.code, Money.of(r.dr).minus(Money.of(r.cr)).toFixed(2)]));
}

/** Every line of the import's opening entries: date, account code, account type, debit-positive amount. */
async function openingLines(ctx: ServiceContext) {
  const rows = await ctx.db
    .select({
      date: journalEntries.date,
      code: accounts.code,
      type: accounts.type,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), like(journalEntries.sourceRef, 'qbgl:open:%')));
  return rows.map((r) => ({
    date: r.date.toISOString().slice(0, 10),
    code: r.code,
    type: String(r.type),
    amount: Money.of(r.debit ?? 0).minus(Money.of(r.credit ?? 0)).toFixed(2),
  }));
}

const pnlLines = (lines: Awaited<ReturnType<typeof openingLines>>) => lines.filter((l) => l.type === 'revenue' || l.type === 'expense');

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

async function netIncome(ctx: ServiceContext, from: string, to: string): Promise<string> {
  return (await profitAndLoss(ctx, { from: day(from), to: day(to) })).netIncome;
}

async function setFiscalYearEnd(ctx: ServiceContext, fiscalYearEnd: string) {
  await ctx.db.update(companies).set({ settings: { fiscalYearEnd } }).where(eq(companies.id, ctx.companyId));
}

async function accountByCode(ctx: ServiceContext, code: string) {
  const [row] = await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code)));
  return row;
}

/**
 * The same report once more: it is already in the books, so nothing is posted (no transaction, no
 * opening entry) and no balance moves. An opening entry that came back on every import was the
 * mark of a reading that does not hold from one import to the next.
 */
async function expectNothingNewOnReimport(ctx: ServiceContext, input: GlImportInput) {
  const before = await balancesByCode(ctx);
  const opened = (await openingLines(ctx)).length;
  const again = await runGlImport(ctx, input);
  expect(again.ok).toBe(true);
  expect(again.counts.entriesPosted).toBe(0);
  expect(again.counts.openingEntryPosted).toBe(false);
  expect(again.proof.allMatch).toBe(true);
  expect((await openingLines(ctx)).length).toBe(opened);
  expect(await balancesByCode(ctx)).toEqual(before);
}

const PNL_TYPES = new Set(['Income', 'Cost of Goods Sold', 'Expense', 'Other Income', 'Other Expense']);

/**
 * The next period's report as QuickBooks prints it: every balance carried forward, except that
 * income and expense activity dated before `fyStart` (MM/DD/YYYY-comparable ISO day) is left out
 * of its account and sits in Retained Earnings (`retained` account number) instead.
 */
function nextPeriod(prev: GlFixture[], periodLabel: string, fyStart: string, retained: string, txns: FxTxn[], keep?: (a: FxAccount) => boolean): GlFixture {
  const accountsOf = prev[0].accounts;
  const begin = new Map(accountsOf.map((a) => [a.number, Money.of(a.begin)]));
  const iso = (d: string) => `${d.slice(6)}-${d.slice(0, 2)}-${d.slice(3, 5)}`;
  for (const fx of prev) {
    for (const t of fx.txns) {
      for (const l of t.lines) {
        const acct = accountsOf.find((a) => a.number === l.acct)!;
        const to = PNL_TYPES.has(acct.type) && iso(t.date) < fyStart ? retained : l.acct;
        begin.set(to, begin.get(to)!.plus(l.amount));
      }
    }
  }
  return {
    company: prev[0].company,
    periodLabel,
    accounts: accountsOf.filter((a) => !keep || keep(a)).map((a) => ({ ...a, begin: begin.get(a.number)!.toFixed(2) })),
    txns,
  };
}

/** A QuickBooks Trial Balance as of the end of `fx` (CSV). */
function trialBalanceCsv(fx: GlFixture, asOfLabel: string): string {
  const end = fxEnding(fx);
  const rows: string[][] = [[fx.company], ['Trial Balance'], [`As of ${asOfLabel}`], ['', asOfLabel, ''], ['', 'Debit', 'Credit']];
  for (const a of fx.accounts) {
    const b = end.get(a.number)!;
    if (b.isZero()) continue;
    rows.push([fxFullName(fx, a.number, true), b.isPositive() ? fmtMoney(b) : '', b.isNegative() ? fmtMoney(b.negated()) : '']);
  }
  rows.push(['TOTAL', '', '']);
  return Papa.unparse(rows);
}

// ---------------------------------------------------------------------------
// Item 1 fixtures: a small company, calendar fiscal year
// ---------------------------------------------------------------------------

const CHART: FxAccount[] = [
  { number: '10100', name: 'Checking', type: 'Bank', begin: '5000.00' },
  { number: '30000', name: 'Opening Balance Equity', type: 'Equity', begin: '-4000.00' },
  { number: '32000', name: 'Retained Earnings', type: 'Equity', begin: '-1000.00' },
  { number: '40000', name: 'Sales', type: 'Income', begin: '0.00' },
  { number: '62000', name: 'Rent Expense', type: 'Expense', begin: '0.00' },
  { number: '64000', name: 'Office Supplies', type: 'Expense', begin: '0.00' },
];

const sale = (date: string, num: string, amount: string): FxTxn => ({
  type: 'Sales Receipt', date, num, name: 'Walk-in Customer',
  lines: [{ acct: '10100', amount }, { acct: '40000', amount: `-${amount}` }],
});
const check = (date: string, num: string, acct: string, amount: string): FxTxn => ({
  type: 'Check', date, num, name: acct === '62000' ? 'Landlord LLC' : 'Staples',
  lines: [{ acct: '10100', amount: `-${amount}` }, { acct, amount }],
});

/** 2024: income 3,000.00, rent 1,200.00, supplies 300.00: net income 1,500.00. */
const FY2024: GlFixture = {
  company: 'Two Fiscal Years Co',
  periodLabel: 'January 1 through December 31, 2024',
  accounts: CHART,
  txns: [sale('03/01/2024', '101', '3000.00'), check('04/01/2024', '201', '62000', '1200.00'), check('05/01/2024', '202', '64000', '300.00')],
};

/** 2025: income 2,000.00, rent 1,300.00: net income 700.00. */
const TXNS_2025: FxTxn[] = [sale('02/01/2025', '102', '2000.00'), check('03/01/2025', '203', '62000', '1300.00')];
const SUPPLIES_2025 = check('04/15/2025', '204', '64000', '50.00');

/** The 2025 General Ledger as QuickBooks prints it: income and expenses from zero, 2024's net income in Retained Earnings. */
const FY2025 = nextPeriod([FY2024], 'January 1 through December 31, 2025', '2025-01-01', '32000', [...TXNS_2025, SUPPLIES_2025]);

describe('item 1: the next fiscal year\'s General Ledger leaves the prior year\'s Profit & Loss alone', () => {
  it('the 2025 report is written as QuickBooks writes it (a check of the fixture)', () => {
    const begin = new Map(FY2025.accounts.map((a) => [a.number, a.begin]));
    expect(begin.get('40000')).toBe('0.00');
    expect(begin.get('62000')).toBe('0.00');
    expect(begin.get('64000')).toBe('0.00');
    expect(begin.get('32000')).toBe('-2500.00');
    expect(begin.get('10100')).toBe('6500.00');
  });

  it('FY2024 then FY2025: nothing is posted to income, expense or Retained Earnings, and 2024 keeps its net income', async () => {
    const ctx = await newCompany('Next Year Co');
    const first = await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) });
    expect(first.ok).toBe(true);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');

    const second = await runGlImport(ctx, {
      file: upload('gl-2025.csv', glCsv(FY2025)),
      references: [upload('tb-2025.csv', trialBalanceCsv(FY2025, 'December 31, 2025'))],
    });
    expect(second.message).toMatch(/Imported 3 transaction/);
    expect(second.ok).toBe(true);
    expect(second.proof.allMatch).toBe(true);
    expect(second.proof.trialBalanceCompared).toBe(true);
    expect(second.proof.trialBalanceMatches).toBe(true);

    // 2024's Profit & Loss is what it was; 2025 has its own.
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('650.00');

    // The only opening entry is the first report's, dated the day before 2024.
    expect(second.counts.openingEntryPosted).toBe(false);
    const open = await openingLines(ctx);
    expect([...new Set(open.map((l) => l.date))]).toEqual(['2023-12-31']);
    expect(pnlLines(open)).toEqual([]);

    const pnl2024 = await profitAndLoss(ctx, { from: day('2024-01-01'), to: day('2024-12-31') });
    expect(pnl2024.totalIncome).toBe('3000.00');
    expect(pnl2024.totalExpenses).toBe('1500.00');

    // The books hold every entry on its own account; the Balance Sheet shows 2024 as earlier years' earnings.
    const bal = await balancesByCode(ctx);
    expect(bal.get('40000')).toBe('-5000.00');
    expect(bal.get('62000')).toBe('2500.00');
    expect(bal.get('64000')).toBe('350.00');
    expect(bal.get('32000')).toBe('-1000.00');
    expect(bal.get('10100')).toBe('7150.00');
    const bs = await balanceSheet(ctx, day('2025-12-31'));
    expect(bs.balanced).toBe(true);
    expect(bs.priorYearsEarnings).toBe('1500.00');
    expect(bs.currentYearNetIncome).toBe('650.00');

    // The proof shows each account as the report does: 2025 only.
    const sales = second.proof.rows.find((r) => r.code === '40000')!;
    expect([sales.expected, sales.actual, sales.difference]).toEqual(['-2000.00', '-2000.00', '0.00']);
    const retained = second.proof.rows.find((r) => r.code === '32000')!;
    expect([retained.expected, retained.actual, retained.difference]).toEqual(['-2500.00', '-2500.00', '0.00']);

    // The same report again: nothing new, still proven.
    const again = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(FY2025)) });
    expect(again.ok).toBe(true);
    expect(again.counts.entriesPosted).toBe(0);
    expect(again.counts.openingEntryPosted).toBe(false);
    expect(again.proof.allMatch).toBe(true);
    expect(await balancesByCode(ctx)).toEqual(bal);
  });

  it('a 2025 report without some of 2024\'s income and expense accounts imports cleanly', async () => {
    const ctx = await newCompany('Quiet Account Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    // Office Supplies had nothing in 2025, so QuickBooks leaves it out of the report.
    const fy2025 = nextPeriod([FY2024], 'January 1 through December 31, 2025', '2025-01-01', '32000', TXNS_2025, (a) => a.number !== '64000');
    expect(fy2025.accounts.map((a) => a.number)).not.toContain('64000');

    const r = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(fy2025)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('700.00');
    expect((await balancesByCode(ctx)).get('64000')).toBe('300.00');
  });

  it('one report covering 2023 and 2024, then the 2025 report', async () => {
    const ctx = await newCompany('Several Years Co');
    const twoYears: GlFixture = {
      ...FY2024,
      periodLabel: 'January 1, 2023 through December 31, 2024',
      txns: [sale('06/01/2023', '090', '900.00'), check('07/01/2023', '190', '62000', '400.00'), ...FY2024.txns],
    };
    expect((await runGlImport(ctx, { file: upload('gl-2023-2024.csv', glCsv(twoYears)) })).ok).toBe(true);
    expect(await netIncome(ctx, '2023-01-01', '2023-12-31')).toBe('500.00');

    const fy2025 = nextPeriod([twoYears], 'January 1 through December 31, 2025', '2025-01-01', '32000', TXNS_2025);
    expect(fy2025.accounts.find((a) => a.number === '32000')!.begin).toBe('-3000.00');
    const r = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(fy2025)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2023-01-01', '2023-12-31')).toBe('500.00');
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('700.00');
  });

  it('a second period in the middle of the next fiscal year (year to date carried forward) posts nothing either', async () => {
    const ctx = await newCompany('Quarters Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const q1 = nextPeriod([FY2024], 'January 1 through March 31, 2025', '2025-01-01', '32000', TXNS_2025);
    const r1 = await runGlImport(ctx, { file: upload('gl-2025-q1.csv', glCsv(q1)) });
    expect(r1.ok).toBe(true);
    expect(r1.counts.openingEntryPosted).toBe(false);
    // Q2 begins with 2025's income and expenses to date, and 2024's net income in Retained Earnings.
    const q2 = nextPeriod([FY2024, q1], 'April 1 through June 30, 2025', '2025-01-01', '32000', [SUPPLIES_2025]);
    expect(q2.accounts.find((a) => a.number === '40000')!.begin).toBe('-2000.00');
    expect(q2.accounts.find((a) => a.number === '32000')!.begin).toBe('-2500.00');
    const r2 = await runGlImport(ctx, { file: upload('gl-2025-q2.csv', glCsv(q2)) });
    expect(r2.ok).toBe(true);
    expect(r2.proof.allMatch).toBe(true);
    expect(r2.counts.openingEntryPosted).toBe(false);
    expect(r2.counts.entriesPosted).toBe(1);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-06-30')).toBe('650.00');
  });

  // A company whose fiscal year runs July to June.
  const FY_JUN_2024: GlFixture = {
    company: 'July Fiscal Year Co',
    periodLabel: 'July 1, 2023 through June 30, 2024',
    accounts: CHART,
    txns: [sale('09/01/2023', '101', '3000.00'), check('02/01/2024', '201', '62000', '1200.00'), check('05/01/2024', '202', '64000', '300.00')],
  };
  const TXNS_FY_JUN_2025: FxTxn[] = [sale('08/01/2024', '102', '2000.00'), check('02/01/2025', '203', '62000', '1300.00')];
  const FY_JUN_2025 = nextPeriod([FY_JUN_2024], 'July 1, 2024 through June 30, 2025', '2024-07-01', '32000', TXNS_FY_JUN_2025);

  it('a fiscal year that starts in July: the next year (July to June) leaves the year before alone', async () => {
    const ctx = await newCompany('July Year Co', '06-30');
    expect((await runGlImport(ctx, { file: upload('gl-fy24.csv', glCsv(FY_JUN_2024)) })).ok).toBe(true);
    expect(FY_JUN_2025.accounts.find((a) => a.number === '62000')!.begin).toBe('0.00');
    const r = await runGlImport(ctx, { file: upload('gl-fy25.csv', glCsv(FY_JUN_2025)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2023-07-01', '2024-06-30')).toBe('1500.00');
    expect(await netIncome(ctx, '2024-07-01', '2025-06-30')).toBe('700.00');

    // A later period inside that fiscal year: income and expenses since July 1 carried forward.
    const next = nextPeriod([FY_JUN_2024, FY_JUN_2025], 'July 1 through September 30, 2025', '2025-07-01', '32000', [sale('08/01/2025', '103', '100.00')]);
    expect((await runGlImport(ctx, { file: upload('gl-fy26-q1.csv', glCsv(next)) })).ok).toBe(true);
    const q2 = nextPeriod([FY_JUN_2024, FY_JUN_2025, next], 'October 1 through December 31, 2025', '2025-07-01', '32000', [check('11/01/2025', '205', '62000', '40.00')]);
    expect(q2.accounts.find((a) => a.number === '40000')!.begin).toBe('-100.00');
    const r2 = await runGlImport(ctx, { file: upload('gl-fy26-q2.csv', glCsv(q2)) });
    expect(r2.ok).toBe(true);
    expect(r2.counts.openingEntryPosted).toBe(false);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2024-07-01', '2025-06-30')).toBe('700.00');
    expect(await netIncome(ctx, '2025-07-01', '2025-12-31')).toBe('60.00');
  });

  it('QuickBooks\' fiscal year runs July to June and the company here is still set to a calendar year: refused with the setting to change, then all three reports import', async () => {
    const ctx = await newCompany('July Year, Calendar Setting Co');
    expect((await runGlImport(ctx, { file: upload('gl-fy24.csv', glCsv(FY_JUN_2024)) })).ok).toBe(true);
    // July to September 2024: income 2,000.00, rent 1,800.00, so 200.00 of net income.
    const q1 = nextPeriod([FY_JUN_2024], 'July 1 through September 30, 2024', '2024-07-01', '32000', [
      sale('08/01/2024', '102', '2000.00'),
      check('09/01/2024', '203', '62000', '1800.00'),
    ]);
    const q2 = nextPeriod([FY_JUN_2024, q1], 'October 1 through December 31, 2024', '2024-07-01', '32000', [check('11/01/2024', '204', '62000', '40.00')]);
    expect(q1.accounts.find((a) => a.number === '40000')!.begin).toBe('0.00');
    expect(q2.accounts.find((a) => a.number === '40000')!.begin).toBe('-2000.00');

    // The first report that shows it: income and expenses at zero on July 1, with January to June in the books.
    const before = await balancesByCode(ctx);
    const refused = await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) }).catch((e: Error) => e);
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe(
      'Nothing was saved. Every income and expense account in this report starts from zero on July 1, 2024, while Ironbooks holds 1200.00 on "Rent Expense", 300.00 on "Office Supplies" from earlier in this fiscal year. ' +
        "The usual cause: QuickBooks' fiscal year starts on July 1 (check the first month of the fiscal year in QuickBooks' company information). If it does, set Fiscal Year End to 06-30 under Preferences > Accounting, where the fiscal year now starts on January 1, and import this report again. " +
        "The other cause: those amounts were removed or moved to other accounts in QuickBooks after the earlier period was imported. Then export the earlier period's General Ledger from QuickBooks again and import it first: its practice run shows the differences and lets you bring them in. After that this report imports.",
    );
    await expect(runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) }, { dryRun: true })).rejects.toThrow(/set Fiscal Year End to 06-30/);
    expect(await balancesByCode(ctx)).toEqual(before);

    // Skipping the refused report and trying the next one with the setting unchanged: that report
    // does not start from zero, so it is not refused, but its opening balances would take January
    // to June off the books. The practice run says so.
    const skipped = await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) }, { dryRun: true });
    expect(skipped.warnings).toContain(
      'The opening balances of this report take amounts off this fiscal year\'s "Office Supplies" in the books and change Retained Earnings. QuickBooks does that on the first day of its fiscal year, so its fiscal year may not start on January 1, where Ironbooks has it. ' +
        "Check the first month of the fiscal year in QuickBooks' company information before importing this report: if it is another month, set Fiscal Year End under Preferences > Accounting first.",
    );
    expect(await balancesByCode(ctx)).toEqual(before);

    await setFiscalYearEnd(ctx, '06-30');
    const r1 = await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) });
    expect(r1.ok).toBe(true);
    expect(r1.counts.openingEntryPosted).toBe(false);
    const r2 = await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) });
    expect(r2.ok).toBe(true);
    expect(r2.proof.allMatch).toBe(true);
    expect(r2.counts.openingEntryPosted).toBe(false);
    expect([...r1.warnings, ...r2.warnings].filter((w) => /fiscal year/i.test(w))).toEqual([]);
    expect([...new Set((await openingLines(ctx)).map((l) => l.date))]).toEqual(['2023-06-30']);
    expect(await netIncome(ctx, '2024-07-01', '2024-09-30')).toBe('200.00');
    expect(await netIncome(ctx, '2023-07-01', '2024-06-30')).toBe('1500.00');
    expect(await netIncome(ctx, '2024-10-01', '2024-12-31')).toBe('-40.00');
  });

  it('an account that is an expense here but equity in QuickBooks ("Owner Draw") keeps its balance into the new year, on every import', async () => {
    const ctx = await newCompany('Owner Draw Co');
    await createAccount(ctx, { code: '33000', name: 'Owner Draw', type: 'expense', subtype: 'operating_expenses' });
    const chart: FxAccount[] = [...CHART, { number: '33000', name: 'Owner Draw', type: 'Equity', begin: '0.00' }];
    const fy2024: GlFixture = { ...FY2024, accounts: chart, txns: [...FY2024.txns, check('06/01/2024', '210', '33000', '250.00')] };
    // More draws in 2025: with lines of its own, the account's balance reads as QuickBooks means it.
    const fy2025 = nextPeriod([fy2024], 'January 1 through December 31, 2025', '2025-01-01', '32000', [...TXNS_2025, check('06/01/2025', '215', '33000', '100.00')]);
    // QuickBooks does not close an equity account: it begins 2025 with the draw, and Retained Earnings takes 1,500.00.
    expect(fy2025.accounts.find((a) => a.number === '33000')!.begin).toBe('250.00');
    expect(fy2025.accounts.find((a) => a.number === '32000')!.begin).toBe('-2500.00');

    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(fy2024)) })).ok).toBe(true);
    expect((await accountByCode(ctx, '33000')).type).toBe('expense');
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1250.00');

    const file = upload('gl-2025.csv', glCsv(fy2025));
    for (const time of ['first', 'second', 'third']) {
      const r = await runGlImport(ctx, { file });
      expect([time, r.ok, r.proof.allMatch, r.counts.openingEntryPosted]).toEqual([time, true, true, false]);
      expect([time, [...new Set((await openingLines(ctx)).map((l) => l.date))]]).toEqual([time, ['2023-12-31']]);
      expect([time, await netIncome(ctx, '2024-01-01', '2024-12-31')]).toEqual([time, '1250.00']);
      // It is imported, and the person is told what was seen: it may be the account's type, or the fiscal year.
      expect(r.warnings).toContain(
        'QuickBooks starts every income and expense account from zero on the first day of its fiscal year. In this report "Owner Draw" carries a balance across January 1, 2025, the first day of the fiscal year as it is set in Ironbooks. ' +
          "So either QuickBooks' fiscal year does not start on January 1 (then set Fiscal Year End under Preferences > Accounting before importing more), or QuickBooks does not treat that account as income or expense.",
      );
    }
    const bal = await balancesByCode(ctx);
    expect(bal.get('33000')).toBe('350.00');
    expect(bal.get('32000')).toBe('-1000.00');
  });

  const renameRetained = (fx: GlFixture): GlFixture => ({
    ...fx,
    accounts: fx.accounts.map((a) => (a.number === '32000' ? { ...a, name: 'Owners Equity' } : a)),
  });

  it('Retained Earnings under another name ("Owners Equity"), beside the chart\'s own unused Retained Earnings: imported, and the person is told which account was taken', async () => {
    const ctx = await newCompany('Sole Proprietor Co');
    await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' });
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(renameRetained(FY2024))) })).ok).toBe(true);
    const input = {
      file: upload('gl-2025.csv', glCsv(renameRetained(FY2025))),
      references: [upload('tb-2025.csv', trialBalanceCsv(renameRetained(FY2025), 'December 31, 2025'))],
    };
    const r = await runGlImport(ctx, input);
    expect(r.message).toMatch(/Imported 3 transaction/);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.proof.trialBalanceMatches).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect(pnlLines(await openingLines(ctx))).toEqual([]);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect((await balancesByCode(ctx)).get('32000')).toBe('-1000.00');
    expect(r.warnings.filter((w) => /Retained Earnings account/.test(w))).toEqual([
      'QuickBooks keeps the earlier years\' net income of 1500.00 in "Owners Equity". Ironbooks leaves it on the income and expense accounts and shows it as Retained Earnings on its reports; total equity is the same. Ironbooks took "Owners Equity" for QuickBooks\' Retained Earnings account because its beginning balance fits that amount. If QuickBooks\' Retained Earnings is another account, open Chart of Accounts, edit that account, set its Detail type to Retained Earnings, and import this report again.',
    ]);
    // The row says that its Ironbooks figure is more than the account's own ledger balance (-1,000.00).
    const row = r.proof.rows.find((x) => x.code === '32000')!;
    expect([row.expected, row.actual]).toEqual(['-2500.00', '-2500.00']);
    expect(row.note).toBe(
      "Includes the earlier years' net income of 1500.00. Ironbooks keeps that on the income and expense accounts and shows it as Retained Earnings on its reports.",
    );
    expect(r.proof.rows.filter((x) => x.note).length).toBe(1);
    await expectNothingNewOnReimport(ctx, input);
  });

  it('a year-end entry made in QuickBooks can make another equity account look like Retained Earnings: the person is told which account was taken, and naming the right one puts it right', async () => {
    // A sole proprietor's file: QuickBooks' Retained Earnings is "Owners Equity". After 2024 was
    // imported, 2024's profit was moved in QuickBooks: Dr Owners Equity 1,500 / Cr Owner Capital 1,500.
    const ctx = await newCompany('Year End Entry Co');
    const chart: FxAccount[] = [...renameRetained(FY2024).accounts, { number: '31000', name: 'Owner Capital', type: 'Equity', begin: '0.00' }];
    const fy2024: GlFixture = { ...FY2024, accounts: chart };
    const yearEnd: GlFixture = {
      ...fy2024,
      txns: [{ type: 'General Journal', date: '12/31/2024', num: 'YE', name: '', lines: [{ acct: '32000', amount: '1500.00' }, { acct: '31000', amount: '-1500.00' }] }],
    };
    const fy2025 = nextPeriod([fy2024, yearEnd], 'January 1 through December 31, 2025', '2025-01-01', '32000', TXNS_2025);
    expect(fy2025.accounts.find((a) => a.number === '31000')!.begin).toBe('-1500.00');
    expect(fy2025.accounts.find((a) => a.number === '32000')!.begin).toBe('-1000.00');

    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(fy2024)) })).ok).toBe(true);
    const input = { file: upload('gl-2025.csv', glCsv(fy2025)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    // Not silently: the warning names the account, and its proof row says what the figure holds.
    expect(r.warnings.some((w) => w.startsWith('QuickBooks keeps the earlier years\' net income of 1500.00 in "Owner Capital".') && /set its Detail type to Retained Earnings/.test(w))).toBe(true);
    const capital = r.proof.rows.find((x) => x.code === '31000')!;
    expect([capital.expected, capital.actual]).toEqual(['-1500.00', '-1500.00']);
    expect(capital.note).toMatch(/^Includes the earlier years' net income of 1500\.00\./);
    expect(r.proof.rows.find((x) => x.code === '32000')!.note).toBeUndefined();
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');

    // What the warning says to do: name the account that really is QuickBooks' Retained Earnings.
    await updateAccount(ctx, (await accountByCode(ctx, '32000')).id, { subtype: 'retained_earnings' });
    const fixed = await runGlImport(ctx, input);
    expect(fixed.ok).toBe(true);
    expect(fixed.proof.allMatch).toBe(true);
    expect(fixed.warnings.filter((w) => /Retained Earnings account/.test(w))).toEqual([]);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['31000', '-1500.00'], ['32000', '1500.00']]);
    expect(fixed.proof.rows.find((x) => x.code === '32000')!.note).toMatch(/^Includes the earlier years' net income of 1500\.00\./);
    expect(fixed.proof.rows.find((x) => x.code === '31000')!.note).toBeUndefined();
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('700.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  /** A sale dated in 2024 that was entered in QuickBooks after 2024 had been imported here. */
  const LATE_SALE = sale('12/15/2024', '150', '100.00');

  it('Retained Earnings under another name and a prior-year change made afterwards: the message says what to set, and setting it lets the report in', async () => {
    const ctx = await newCompany('Owners Equity Late Sale Co');
    const chartRetained = await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' });
    const fy2024 = renameRetained(FY2024);
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(fy2024)) })).ok).toBe(true);
    const fy2025 = nextPeriod([fy2024, { ...fy2024, txns: [LATE_SALE] }], 'January 1 through December 31, 2025', '2025-01-01', '32000', TXNS_2025);
    expect(fy2025.accounts.find((a) => a.number === '32000')!.begin).toBe('-2600.00');
    const input: GlImportInput = { file: upload('gl-2025.csv', glCsv(fy2025)) };

    const before = await balancesByCode(ctx);
    const refused = await runGlImport(ctx, input).catch((e: Error) => e);
    expect((refused as Error).message).toBe(
      "The opening balances would be out of balance by -1500.00. Earlier fiscal years are already imported, and Ironbooks could not tell which account in this report is QuickBooks' Retained Earnings (the account where QuickBooks keeps earlier years' profit). Open Chart of Accounts, edit that account, set its Detail type to Retained Earnings, and import this report again. If the report has no such account, the books may already contain a General Ledger import that overlaps this period: import periods in date order, starting with the earliest.",
    );
    expect(await balancesByCode(ctx)).toEqual(before);

    // Putting "Owners Equity" into the chart's Retained Earnings on the account step does not do
    // it: what 2024 left on Owners Equity stays behind there.
    const preview = await previewGlImport(ctx, input);
    const key = preview.accounts.find((a) => a.fullName === 'Owners Equity')!.key;
    await expect(runGlImport(ctx, { ...input, accounts: { [key]: { mapTo: chartRetained.id } } })).rejects.toThrow(/out of balance by -1000\.00/);
    expect(await balancesByCode(ctx)).toEqual(before);

    // What the message says to do.
    await updateAccount(ctx, (await accountByCode(ctx, '32000')).id, { subtype: 'retained_earnings' });
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '100.00'], ['32000', '-100.00']]);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  it('QuickBooks\' own Retained Earnings kept as a new account beside the chart\'s unused one: it is the one the report lists that counts', async () => {
    const ctx = await newCompany('Two Retained Earnings Co');
    await createAccount(ctx, { code: '3900', name: 'Retained Earnings', type: 'equity', subtype: 'retained_earnings' });
    const first: GlImportInput = { file: upload('gl-2024.csv', glCsv(FY2024)) };
    const key = (await previewGlImport(ctx, first)).accounts.find((a) => a.fullName === 'Retained Earnings')!.key;
    expect((await runGlImport(ctx, { ...first, accounts: { [key]: { mapTo: 'new' } } })).ok).toBe(true);
    expect((await balancesByCode(ctx)).get('32000')).toBe('-1000.00');

    const fy2025 = nextPeriod([FY2024, { ...FY2024, txns: [LATE_SALE] }], 'January 1 through December 31, 2025', '2025-01-01', '32000', TXNS_2025);
    const input: GlImportInput = { file: upload('gl-2025.csv', glCsv(fy2025)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.warnings.filter((w) => /Retained Earnings account/.test(w))).toEqual([]);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '100.00'], ['32000', '-100.00']]);
    expect((await balancesByCode(ctx)).get('3900')).toBeUndefined();
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  // ---- A gap inside a fiscal year: 2024 is imported, then July to December 2025 ----------------
  // January to June 2025 never came in, so its income and expenses arrive as the second report's
  // beginning balances. The yearly insurance and software bills are the same amount both years, so
  // those two accounts begin July 2025 with exactly the balance the books hold from 2024.
  function gapScenario(opts: { software: boolean; rename: boolean }) {
    const chart: FxAccount[] = [
      ...CHART,
      { number: '63000', name: 'Insurance', type: 'Expense', begin: '0.00' },
      ...(opts.software ? [{ number: '65000', name: 'Software', type: 'Expense', begin: '0.00' } as FxAccount] : []),
    ];
    const bills = (year: string, n: string): FxTxn[] => [
      check(`02/01/${year}`, `${n}1`, '63000', '2400.00'),
      ...(opts.software ? [check(`02/15/${year}`, `${n}2`, '65000', '600.00')] : []),
    ];
    const wrap = (fx: GlFixture) => (opts.rename ? renameRetained(fx) : fx);
    const fy2024 = wrap({ ...FY2024, accounts: chart, txns: [sale('03/01/2024', '101', '3000.00'), check('04/01/2024', '201', '62000', '1200.00'), ...bills('2024', '24')] });
    const firstHalf: GlFixture = { ...fy2024, txns: [sale('03/01/2025', '111', '1100.00'), check('04/01/2025', '211', '62000', '500.00'), ...bills('2025', '25')] };
    const secondHalf = nextPeriod([fy2024, firstHalf], 'July 1 through December 31, 2025', '2025-01-01', '32000', [sale('08/01/2025', '301', '900.00')]);
    const yearlyBills = opts.software ? 3000 : 2400;
    return {
      fy2024,
      secondHalf,
      net2024: (3000 - 1200 - yearlyBills).toFixed(2),
      netFirstHalf: (1100 - 500 - yearlyBills).toFixed(2),
      opening: [
        ['10100', (1100 - 500 - yearlyBills).toFixed(2)],
        ['40000', '-1100.00'],
        ['62000', '500.00'],
        ['63000', '2400.00'],
        ...(opts.software ? [['65000', '600.00']] : []),
      ].sort(),
    };
  }

  for (const [title, opts] of [
    ['two accounts coincide', { software: true, rename: false }],
    ['one account coincides', { software: false, rename: false }],
    ['one account coincides and Retained Earnings is under another name', { software: false, rename: true }],
  ] as const) {
    it(`a gap inside a fiscal year, where a yearly bill makes an account begin with last year's balance (${title}): the missing months come in as they were`, async () => {
      const ctx = await newCompany(`Gap Co (${title})`);
      const s = gapScenario(opts);
      expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(s.fy2024)) })).ok).toBe(true);
      expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe(s.net2024);
      // The coincidence: Insurance begins July 2025 at 2,400.00, which is also what the books hold.
      expect(s.secondHalf.accounts.find((a) => a.number === '63000')!.begin).toBe('2400.00');
      expect((await balancesByCode(ctx)).get('63000')).toBe('2400.00');

      const input = { file: upload('gl-2025-h2.csv', glCsv(s.secondHalf)) };
      const r = await runGlImport(ctx, input);
      expect(r.ok).toBe(true);
      expect(r.proof.allMatch).toBe(true);
      expect(r.counts.openingEntryPosted).toBe(true);
      const open = (await openingLines(ctx)).filter((l) => l.date === '2025-06-30');
      expect(open.map((l) => [l.code, l.amount]).sort()).toEqual(s.opening);
      expect(await netIncome(ctx, '2025-01-01', '2025-06-30')).toBe(s.netFirstHalf);
      expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe(s.net2024);
      expect((await balancesByCode(ctx)).get('32000')).toBe('-1000.00');
      expect(r.warnings.some((w) => /in "Owners Equity"/.test(w))).toBe(opts.rename);
      await expectNothingNewOnReimport(ctx, input);
    });
  }

  it('a year-end entry plus a gap plus a coinciding account: Retained Earnings begins where the books have it because the loss was moved to Owner Capital, and the report is still read the QuickBooks way', async () => {
    // 2024 (a loss of 1,200.00) is imported. Then, in QuickBooks, a 12/31/2024 entry moves the loss:
    // Dr Owner Capital 1,200.00 / Cr Retained Earnings 1,200.00. January to June 2025 never comes
    // in. Insurance is 2,400.00 in both years. So in the July to December 2025 report Retained
    // Earnings begins at -1,000.00, the same as the books, and Insurance at the books' 2,400.00:
    // everything a ledger with running balances would show, in a report that is not one.
    const ctx = await newCompany('Year End Entry And Gap Co');
    const chart: FxAccount[] = [
      ...CHART,
      { number: '31000', name: 'Owner Capital', type: 'Equity', begin: '0.00' },
      { number: '63000', name: 'Insurance', type: 'Expense', begin: '0.00' },
      { number: '65000', name: 'Software', type: 'Expense', begin: '0.00' },
    ];
    const fy2024: GlFixture = {
      ...FY2024,
      accounts: chart,
      txns: [sale('03/01/2024', '101', '3000.00'), check('04/01/2024', '201', '62000', '1000.00'), check('02/01/2024', '241', '63000', '2400.00'), check('02/15/2024', '242', '65000', '800.00')],
    };
    const yearEnd: GlFixture = {
      ...fy2024,
      txns: [{ type: 'General Journal', date: '12/31/2024', num: 'YE', name: '', lines: [{ acct: '31000', amount: '1200.00' }, { acct: '32000', amount: '-1200.00' }] }],
    };
    const firstHalf: GlFixture = {
      ...fy2024,
      txns: [sale('03/01/2025', '111', '1800.00'), check('04/01/2025', '211', '62000', '500.00'), check('02/01/2025', '251', '63000', '2400.00'), check('02/15/2025', '252', '65000', '850.00')],
    };
    const secondHalf = nextPeriod([fy2024, yearEnd, firstHalf], 'July 1 through December 31, 2025', '2025-01-01', '32000', [sale('08/01/2025', '301', '900.00')]);
    const begins = new Map(secondHalf.accounts.map((a) => [a.number, a.begin]));
    expect([begins.get('32000'), begins.get('31000'), begins.get('63000')]).toEqual(['-1000.00', '1200.00', '2400.00']);

    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(fy2024)) })).ok).toBe(true);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('-1200.00');
    const booksBefore = await balancesByCode(ctx);
    expect([booksBefore.get('32000'), booksBefore.get('63000')]).toEqual(['-1000.00', '2400.00']);

    const input = { file: upload('gl-2025-h2.csv', glCsv(secondHalf)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(true);
    // The opening entry, dated the day before the report: the six months that never came in, as
    // they were, and the year-end entry (Dr Owner Capital / Cr Retained Earnings).
    const open = (await openingLines(ctx)).filter((l) => l.date === '2025-06-30');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([
      ['10100', '-1950.00'],
      ['31000', '1200.00'],
      ['32000', '-1200.00'],
      ['40000', '-1800.00'],
      ['62000', '500.00'],
      ['63000', '2400.00'],
      ['65000', '850.00'],
    ]);
    // That is the only opening entry besides the one the 2024 report brought (dated 2023-12-31).
    expect((await openingLines(ctx)).filter((l) => l.date > '2024-01-01').length).toBe(open.length);
    expect(await netIncome(ctx, '2025-01-01', '2025-06-30')).toBe('-1950.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('-1050.00');
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('-1200.00');
    // Retained Earnings as QuickBooks shows it at the end of the report: -1,000.00.
    const retained = r.proof.rows.find((x) => x.code === '32000')!;
    expect([retained.expected, retained.actual]).toEqual(['-1000.00', '-1000.00']);
    expect((await balancesByCode(ctx)).get('31000')).toBe('1200.00');
    // Nothing here is about the fiscal year, and no account was guessed at: no warning says so.
    expect(r.warnings.filter((w) => /fiscal year|Retained Earnings|Owner Capital/.test(w))).toEqual([]);
    await expectNothingNewOnReimport(ctx, input);
  });

  // ---- Ledgers that carry running balances across years --------------------------------------

  /** Ironbooks' own ledger workbook: one row per line, a running balance, opening and closing rows. */
  function ironbooksWorkbook(rows: XlsxCell[][]) {
    const bytes = buildXlsxWorkbook([
      {
        sheetName: 'General Ledger',
        title: 'General Ledger',
        subtitle: 'Posted entries, running balance per account (debit-normal for assets/expenses)',
        columns: [
          { header: 'Account' }, { header: 'Date' }, { header: 'Entry #' }, { header: 'Description' },
          { header: 'Reference' }, { header: 'Name' }, { header: 'Debit', numeric: true }, { header: 'Credit', numeric: true },
          { header: 'Balance', numeric: true },
        ],
        rows,
      },
    ]);
    return upload('ironbooks-ledger.xlsx', bytes);
  }

  it('Ironbooks\' own ledger workbook with a year never imported in between: the gap year is posted, as on 1.8.12', async () => {
    const ctx = await newCompany('Ironbooks Workbook Gap Co');
    const y2023 = ironbooksWorkbook([
      ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '0.00'],
      ['1000 · Checking', '2023-06-01', 'JE-1', 'Sale', '', '', '900.00', '', '900.00'],
      ['1000 · Checking', '2023-07-01', 'JE-2', 'Rent', '', '', '', '400.00', '500.00'],
      ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '500.00'],
      ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '0.00'],
      ['4000 · Sales', '2023-06-01', 'JE-1', 'Sale', '', '', '', '900.00', '900.00'],
      ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '900.00'],
      ['6200 · Rent Expense', '', '', 'Opening balance', '', '', '', '', '0.00'],
      ['6200 · Rent Expense', '2023-07-01', 'JE-2', 'Rent', '', '', '400.00', '', '400.00'],
      ['6200 · Rent Expense', '', '', 'Closing balance', '', '', '', '', '400.00'],
    ]);
    // 2024 (income 3,000.00, rent 1,200.00) is only in the 2025 workbook's opening balances.
    const y2025 = ironbooksWorkbook([
      ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '2300.00'],
      ['1000 · Checking', '2025-02-01', 'JE-9', 'Sale', '', '', '2000.00', '', '4300.00'],
      ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '4300.00'],
      ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '3900.00'],
      ['4000 · Sales', '2025-02-01', 'JE-9', 'Sale', '', '', '', '2000.00', '5900.00'],
      ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '5900.00'],
      ['6200 · Rent Expense', '', '', 'Opening balance', '', '', '', '', '1600.00'],
      ['6200 · Rent Expense', '', '', 'Closing balance', '', '', '', '', '1600.00'],
    ]);
    const first = await runGlImport(ctx, { file: y2023, periodStart: '2023-01-01', periodEnd: '2023-12-31' });
    expect(first.ok).toBe(true);
    expect((await accountByCode(ctx, '4000')).type).toBe('revenue');
    expect((await accountByCode(ctx, '6200')).type).toBe('expense');

    const input: GlImportInput = { file: y2025, periodStart: '2025-01-01', periodEnd: '2025-12-31' };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['1000', '1800.00'], ['4000', '-3000.00'], ['6200', '1200.00']]);
    expect(await netIncome(ctx, '2023-01-01', '2023-12-31')).toBe('500.00');
    expect((await balancesByCode(ctx)).get('4000')).toBe('-5900.00');
    await expectNothingNewOnReimport(ctx, input);

    // The same workbook for a period that begins inside a fiscal year: still running balances.
    const midYear = ironbooksWorkbook([
      ['1000 · Checking', '', '', 'Opening balance', '', '', '', '', '4300.00'],
      ['1000 · Checking', '2026-08-01', 'JE-12', 'Sale', '', '', '50.00', '', '4350.00'],
      ['1000 · Checking', '', '', 'Closing balance', '', '', '', '', '4350.00'],
      ['4000 · Sales', '', '', 'Opening balance', '', '', '', '', '5900.00'],
      ['4000 · Sales', '2026-08-01', 'JE-12', 'Sale', '', '', '', '50.00', '5950.00'],
      ['4000 · Sales', '', '', 'Closing balance', '', '', '', '', '5950.00'],
      ['6200 · Rent Expense', '', '', 'Opening balance', '', '', '', '', '1600.00'],
      ['6200 · Rent Expense', '', '', 'Closing balance', '', '', '', '', '1600.00'],
    ]);
    const later = await runGlImport(ctx, { file: midYear, periodStart: '2026-07-01', periodEnd: '2026-12-31' });
    expect(later.ok).toBe(true);
    expect(later.counts.openingEntryPosted).toBe(false);
    expect((await balancesByCode(ctx)).get('4000')).toBe('-5950.00');
  });

  it('a hand-built report with running balances (not an Ironbooks workbook) that starts on the first day of a fiscal year, a year missing in between: as on 1.8.12', async () => {
    const ctx = await newCompany('Hand Built Running Gap Co');
    const chart: FxAccount[] = [
      { number: '10100', name: 'Checking', type: 'Bank', begin: '0.00' },
      { number: '40000', name: 'Sales', type: 'Income', begin: '0.00' },
      { number: '62000', name: 'Rent Expense', type: 'Expense', begin: '0.00' },
    ];
    const y2023: GlFixture = { company: 'Hand Built Co', periodLabel: 'January 1 through December 31, 2023', accounts: chart, txns: [sale('06/01/2023', '090', '900.00'), check('07/01/2023', '190', '62000', '400.00')] };
    expect((await runGlImport(ctx, { file: upload('gl-2023.csv', glCsv(y2023)) })).ok).toBe(true);
    const begin: Record<string, string> = { '10100': '2300.00', '40000': '-3900.00', '62000': '1600.00' };
    const y2025: GlFixture = { ...y2023, periodLabel: 'January 1 through December 31, 2025', accounts: chart.map((a) => ({ ...a, begin: begin[a.number] })), txns: [sale('02/01/2025', '102', '2000.00')] };
    const input = { file: upload('gl-2025.csv', glCsv(y2025)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '1800.00'], ['40000', '-3000.00'], ['62000', '1200.00']]);
    expect(await netIncome(ctx, '2023-01-01', '2023-12-31')).toBe('500.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  it('a hand-built report with running balances that begins inside a fiscal year: every income, expense and Retained Earnings balance agrees, so nothing is posted or doubled', async () => {
    const ctx = await newCompany('Hand Built Running Mid Year Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const running = (prev: GlFixture, periodLabel: string, txns: FxTxn[]): GlFixture => {
      const end = fxEnding(prev);
      return { ...prev, periodLabel, accounts: prev.accounts.map((a) => ({ ...a, begin: end.get(a.number)!.toFixed(2) })), txns };
    };
    const h1 = running(FY2024, 'January 1 through June 30, 2025', TXNS_2025);
    expect((await runGlImport(ctx, { file: upload('gl-2025-h1.csv', glCsv(h1)) })).ok).toBe(true);
    const h2 = running(h1, 'July 1 through December 31, 2025', [sale('08/01/2025', '301', '900.00')]);
    expect(h2.accounts.find((a) => a.number === '40000')!.begin).toBe('-5000.00');
    expect(h2.accounts.find((a) => a.number === '32000')!.begin).toBe('-1000.00');
    const input = { file: upload('gl-2025-h2.csv', glCsv(h2)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect([...new Set((await openingLines(ctx)).map((l) => l.date))]).toEqual(['2023-12-31']);
    expect((await balancesByCode(ctx)).get('40000')).toBe('-5900.00');
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('1600.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  it('the same hand-built reports with one sale added to the first half afterwards: only that sale is posted, as on 1.8.12', async () => {
    const ctx = await newCompany('Hand Built Running Late Sale Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const running = (prev: GlFixture, periodLabel: string, txns: FxTxn[]): GlFixture => {
      const end = fxEnding(prev);
      return { ...prev, periodLabel, accounts: prev.accounts.map((a) => ({ ...a, begin: end.get(a.number)!.toFixed(2) })), txns };
    };
    const h1 = running(FY2024, 'January 1 through June 30, 2025', TXNS_2025);
    expect((await runGlImport(ctx, { file: upload('gl-2025-h1.csv', glCsv(h1)) })).ok).toBe(true);
    // Entered in the ledger after the first half was imported here.
    const h1Later: GlFixture = { ...h1, txns: [...h1.txns, sale('05/15/2025', '120', '100.00')] };
    const h2 = running(h1Later, 'July 1 through December 31, 2025', [sale('08/01/2025', '301', '900.00')]);
    expect(h2.accounts.find((a) => a.number === '40000')!.begin).toBe('-5100.00');
    const input = { file: upload('gl-2025-h2.csv', glCsv(h2)) };
    const r = await runGlImport(ctx, input);
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2025-06-30');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '100.00'], ['40000', '-100.00']]);
    const bal = await balancesByCode(ctx);
    expect([bal.get('40000'), bal.get('62000'), bal.get('64000'), bal.get('32000')]).toEqual(['-6000.00', '2500.00', '300.00', '-1000.00']);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('1700.00');
    await expectNothingNewOnReimport(ctx, input);
  });

  // ---- QuickBooks' fiscal year runs July to June; the company here is on the default calendar year,
  // and the reports are for calendar periods, so they begin on Ironbooks' fiscal-year start with
  // July to December still on the income and expense accounts.
  /** July to December 2023 in QuickBooks: income 900.00, rent 400.00. Never imported itself. */
  const H2_2023: GlFixture = {
    company: 'July Year, Calendar Reports Co',
    periodLabel: 'July 1 through December 31, 2023',
    accounts: CHART,
    txns: [sale('09/01/2023', '090', '900.00'), check('10/01/2023', '190', '62000', '400.00')],
  };
  const Q1_2024 = nextPeriod([H2_2023], 'January 1 through March 31, 2024', '2023-07-01', '32000', [sale('02/01/2024', '110', '300.00')]);
  const Q2_TXNS = [check('05/01/2024', '210', '62000', '50.00')];

  for (const late of [false, true]) {
    it(`calendar-quarter reports from a July-to-June QuickBooks file, ${late ? 'with one sale added to the first quarter afterwards: only that sale is posted' : 'nothing changed in between: nothing is posted'} (as on 1.8.12)`, async () => {
      const ctx = await newCompany(`July Year Quarters Co ${late ? 'late sale' : 'unchanged'}`);
      // Retained Earnings, Sales, Rent Expense: July to December 2023 is still on Sales and Rent.
      expect(Q1_2024.accounts.filter((a) => ['32000', '40000', '62000'].includes(a.number)).map((a) => a.begin)).toEqual(['-1000.00', '-900.00', '400.00']);
      expect((await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(Q1_2024)) })).ok).toBe(true);
      const prev = late ? [H2_2023, Q1_2024, { ...Q1_2024, txns: [sale('03/15/2024', '115', '100.00')] }] : [H2_2023, Q1_2024];
      const q2 = nextPeriod(prev, 'April 1 through June 30, 2024', '2023-07-01', '32000', Q2_TXNS);
      expect(q2.accounts.find((a) => a.number === '40000')!.begin).toBe(late ? '-1300.00' : '-1200.00');
      expect(q2.accounts.find((a) => a.number === '32000')!.begin).toBe('-1000.00');
      const input = { file: upload('gl-q2.csv', glCsv(q2)) };
      const r = await runGlImport(ctx, input);
      expect(r.ok).toBe(true);
      expect(r.proof.allMatch).toBe(true);
      const open = (await openingLines(ctx)).filter((l) => l.date === '2024-03-31');
      expect(open.map((l) => [l.code, l.amount]).sort()).toEqual(late ? [['10100', '100.00'], ['40000', '-100.00']] : []);
      expect(await netIncome(ctx, '2024-01-01', '2024-03-31')).toBe(late ? '400.00' : '300.00');
      const bal = await balancesByCode(ctx);
      expect([bal.get('40000'), bal.get('62000'), bal.get('32000')]).toEqual([late ? '-1300.00' : '-1200.00', '450.00', '-1000.00']);
      await expectNothingNewOnReimport(ctx, input);
      // New (the lines above hold on 1.8.12 too): the person is told what the report shows.
      expect(r.warnings.some((w) => w.includes('In this report "Sales", "Rent Expense" carry a balance across January 1, 2024, the first day of the fiscal year as it is set in Ironbooks.'))).toBe(true);
    });
  }

  it('calendar-year reports from a July-to-June QuickBooks file: the first import already says that the fiscal year may be set differently', async () => {
    const ctx = await newCompany('July Year Calendar Reports Co');
    const y2024 = nextPeriod([H2_2023], 'January 1 through December 31, 2024', '2023-07-01', '32000', [sale('02/01/2024', '110', '300.00'), sale('09/01/2024', '120', '250.00')]);
    expect(y2024.accounts.find((a) => a.number === '40000')!.begin).toBe('-900.00');
    const warning =
      'QuickBooks starts every income and expense account from zero on the first day of its fiscal year. In this report "Sales", "Rent Expense" carry a balance across January 1, 2024, the first day of the fiscal year as it is set in Ironbooks. ' +
      "So either QuickBooks' fiscal year does not start on January 1 (then set Fiscal Year End under Preferences > Accounting before importing more), or QuickBooks does not treat those accounts as income or expense.";
    // On the practice run, before anything is saved, and again on the import.
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(y2024)) }, { dryRun: true })).warnings).toContain(warning);
    const first = await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(y2024)) });
    expect(first.ok).toBe(true);
    expect(first.warnings).toContain(warning);

    // The next calendar year begins with July to December 2024 on Sales: the same warning, for 2025.
    const y2025 = nextPeriod([H2_2023, y2024], 'January 1 through December 31, 2025', '2024-07-01', '32000', [sale('03/01/2025', '130', '75.00')]);
    expect(y2025.accounts.find((a) => a.number === '40000')!.begin).toBe('-250.00');
    const second = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(y2025)) }, { dryRun: true });
    expect(second.warnings.some((w) => w.includes('In this report "Sales" carries a balance across January 1, 2025'))).toBe(true);
  });

  it('income moved to another account in QuickBooks after its quarter was imported: the next quarter is refused without blaming the fiscal year alone, and importing the earlier quarter again first puts it right', async () => {
    const ctx = await newCompany('Recoded Sale Co');
    const chart: FxAccount[] = [...CHART, { number: '31000', name: 'Owner Capital', type: 'Equity', begin: '0.00' }];
    const q1: GlFixture = { company: 'Recoded Sale Co', periodLabel: 'January 1 through March 31, 2025', accounts: chart, txns: [sale('02/01/2025', '102', '500.00')] };
    // The same receipt after it was recoded in QuickBooks: it was the owner's money, not a sale.
    const q1Recoded: GlFixture = { ...q1, txns: [{ ...q1.txns[0], lines: [{ acct: '10100', amount: '500.00' }, { acct: '31000', amount: '-500.00' }] }] };
    const q2 = nextPeriod([q1Recoded], 'April 1 through June 30, 2025', '2025-01-01', '32000', [check('05/01/2025', '203', '62000', '40.00')]);
    expect(q2.accounts.filter((a) => ['40000', '62000', '64000'].includes(a.number)).map((a) => a.begin)).toEqual(['0.00', '0.00', '0.00']);

    expect((await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) })).ok).toBe(true);
    const before = await balancesByCode(ctx);
    const refused = await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) }).catch((e: Error) => e);
    expect((refused as Error).message).toBe(
      'Nothing was saved. Every income and expense account in this report starts from zero on April 1, 2025, while Ironbooks holds 500.00 on "Sales" from earlier in this fiscal year. ' +
        "The usual cause: QuickBooks' fiscal year starts on April 1 (check the first month of the fiscal year in QuickBooks' company information). If it does, set Fiscal Year End to 03-31 under Preferences > Accounting, where the fiscal year now starts on January 1, and import this report again. " +
        "The other cause: those amounts were removed or moved to other accounts in QuickBooks after the earlier period was imported. Then export the earlier period's General Ledger from QuickBooks again and import it first: its practice run shows the differences and lets you bring them in. After that this report imports.",
    );
    expect(await balancesByCode(ctx)).toEqual(before);

    // The way forward the message gives for the second cause.
    const again = { file: upload('gl-q1.csv', glCsv(q1Recoded)) };
    const practice = await runGlImport(ctx, again, { dryRun: true });
    expect(practice.ok).toBe(false);
    expect(practice.proof.rows.filter((row) => row.difference !== '0.00').map((row) => row.code).sort()).toContain('40000');
    const brought = await runGlImport(ctx, { ...again, acceptVariance: true });
    expect(brought.ok).toBe(true);
    const mid = await balancesByCode(ctx);
    expect([mid.get('10100'), mid.get('40000') ?? '0.00', mid.get('31000')]).toEqual(['5500.00', '0.00', '-500.00']);

    const r = await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    const bal = await balancesByCode(ctx);
    expect([bal.get('10100'), bal.get('40000') ?? '0.00', bal.get('31000'), bal.get('62000')]).toEqual(['5460.00', '0.00', '-500.00', '40.00']);
    expect(await netIncome(ctx, '2025-01-01', '2025-06-30')).toBe('-40.00');
  });

  it('a ledger that carries running balances across years (as Ironbooks\' own ledger workbook does) still imports as before', async () => {
    // Not a QuickBooks report: income and expense accounts begin 2025 with their 2024 balances and
    // Retained Earnings is untouched. Nothing is posted for the opening, and nothing is doubled.
    const ctx = await newCompany('Running Balances Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const end2024 = fxEnding(FY2024);
    const running: GlFixture = {
      ...FY2024,
      periodLabel: 'January 1 through December 31, 2025',
      accounts: CHART.map((a) => ({ ...a, begin: end2024.get(a.number)!.toFixed(2) })),
      txns: TXNS_2025,
    };
    expect(running.accounts.find((a) => a.number === '40000')!.begin).toBe('-3000.00');
    const r = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(running)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(false);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    expect(await netIncome(ctx, '2025-01-01', '2025-12-31')).toBe('700.00');
    const bal = await balancesByCode(ctx);
    expect(bal.get('40000')).toBe('-5000.00');
    expect(bal.get('32000')).toBe('-1000.00');
    const sales = r.proof.rows.find((row) => row.code === '40000')!;
    expect([sales.expected, sales.actual]).toEqual(['-5000.00', '-5000.00']);
  });

  it('a real difference in the next year\'s beginning balances is still posted (and only that)', async () => {
    // Checking begins 2025 100.00 higher than the books hold, against Opening Balance Equity.
    const ctx = await newCompany('Real Difference Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const fy2025: GlFixture = {
      ...FY2025,
      accounts: FY2025.accounts.map((a) =>
        a.number === '10100' ? { ...a, begin: '6600.00' } : a.number === '30000' ? { ...a, begin: '-4100.00' } : a,
      ),
    };
    const r = await runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(fy2025)) });
    expect(r.ok).toBe(true);
    expect(r.proof.allMatch).toBe(true);
    expect(r.counts.openingEntryPosted).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-12-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '100.00'], ['30000', '-100.00']]);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
    await expectNothingNewOnReimport(ctx, { file: upload('gl-2025.csv', glCsv(fy2025)) });
  });

  it('beginning balances that cannot be reached from the books are still refused, and nothing is saved', async () => {
    // The 2025 report carries the 4,000.00 of Opening Balance Equity on another account; the books
    // still hold it on Opening Balance Equity, which the report no longer lists.
    const ctx = await newCompany('Out Of Balance Co');
    expect((await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(FY2024)) })).ok).toBe(true);
    const before = await balancesByCode(ctx);
    const fy2025: GlFixture = {
      ...FY2025,
      accounts: FY2025.accounts.map((a) => (a.number === '30000' ? { ...a, number: '31000', name: 'Owner Capital' } : a)),
    };
    await expect(runGlImport(ctx, { file: upload('gl-2025.csv', glCsv(fy2025)) })).rejects.toThrow(/out of balance by -4000\.00/);
    expect(await balancesByCode(ctx)).toEqual(before);
    expect(await netIncome(ctx, '2024-01-01', '2024-12-31')).toBe('1500.00');
  });
});

// ---------------------------------------------------------------------------
// Item 20: sub-account paths
// ---------------------------------------------------------------------------

/** Two 'Wages' accounts under different parents, both expenses. */
const WAGES_GL: GlFixture = {
  company: 'Two Wages Co',
  periodLabel: 'January 1 through January 31, 2024',
  accounts: [
    { number: '10100', name: 'Checking', type: 'Bank', begin: '0.00' },
    { number: '51000', name: 'Cost of Labor', type: 'Expense', begin: '0.00' },
    { number: '51100', name: 'Wages', type: 'Expense', parent: '51000', begin: '0.00' },
    { number: '61000', name: 'Payroll Expenses', type: 'Expense', begin: '0.00' },
    { number: '61100', name: 'Wages', type: 'Expense', parent: '61000', begin: '0.00' },
  ],
  txns: [
    { type: 'Check', date: '01/10/2024', num: '1', name: 'Crew', lines: [{ acct: '10100', amount: '-400.00' }, { acct: '51100', amount: '400.00' }] },
    { type: 'Check', date: '01/15/2024', num: '2', name: 'Office Staff', lines: [{ acct: '10100', amount: '-1000.00' }, { acct: '61100', amount: '1000.00' }] },
  ],
};
/** Printed without account numbers, so only the names can match. */
const wagesFile = () => upload('gl.csv', glCsv(WAGES_GL, { numbers: false }));

describe('item 20: General Ledger accounts are matched to the chart by their full sub-account name', () => {
  it('a chart with Payroll Expenses:Wages and Cost of Labor:Wages: each report account goes to its own', async () => {
    const ctx = await newCompany('Both Wages In Chart Co');
    await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' });
    const labor = await createAccount(ctx, { code: '5100', name: 'Cost of Labor', type: 'expense', subtype: 'operating_expenses' });
    const laborWages = await createAccount(ctx, { code: '5110', name: 'Wages', type: 'expense', subtype: 'operating_expenses', parentId: labor.id });
    const payroll = await createAccount(ctx, { code: '6100', name: 'Payroll Expenses', type: 'expense', subtype: 'operating_expenses' });
    const payrollWages = await createAccount(ctx, { code: '6110', name: 'Wages', type: 'expense', subtype: 'operating_expenses', parentId: payroll.id });

    const preview = await previewGlImport(ctx, { file: wagesFile() });
    expect(preview.errors).toEqual([]);
    const map = new Map(preview.accounts.map((a) => [a.fullName, a.mapTo]));
    expect(map.get('Cost of Labor:Wages')).toBe(laborWages.id);
    expect(map.get('Payroll Expenses:Wages')).toBe(payrollWages.id);
    expect(map.get('Cost of Labor')).toBe(labor.id);
    expect(map.get('Payroll Expenses')).toBe(payroll.id);

    const r = await runGlImport(ctx, { file: wagesFile() });
    expect(r.ok).toBe(true);
    expect(r.counts.accountsCreated).toBe(0);
    const bal = await balancesByCode(ctx);
    expect(bal.get('5110')).toBe('400.00');
    expect(bal.get('6110')).toBe('1000.00');
    expect((await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId))).length).toBe(5);
  });

  it('a chart with one Wages and a report with two: the second is created, not merged into the first', async () => {
    const ctx = await newCompany('One Wages In Chart Co');
    await createAccount(ctx, { code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' });
    const payroll = await createAccount(ctx, { code: '6100', name: 'Payroll Expenses', type: 'expense', subtype: 'operating_expenses' });
    const payrollWages = await createAccount(ctx, { code: '6110', name: 'Wages', type: 'expense', subtype: 'operating_expenses', parentId: payroll.id });

    const preview = await previewGlImport(ctx, { file: wagesFile() });
    const map = new Map(preview.accounts.map((a) => [a.fullName, a.mapTo]));
    expect(map.get('Payroll Expenses:Wages')).toBe(payrollWages.id);
    expect(map.get('Cost of Labor:Wages')).toBe('new');

    const r = await runGlImport(ctx, { file: wagesFile() });
    expect(r.ok).toBe(true);
    expect(r.counts.accountsCreated).toBe(2); // Cost of Labor and its Wages
    const bal = await balancesByCode(ctx);
    expect(bal.get('6110')).toBe('1000.00');
    const all = await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId));
    const labor = all.find((a) => a.name === 'Cost of Labor')!;
    const laborWages = all.find((a) => a.name === 'Wages' && a.parentId === labor.id)!;
    expect(bal.get(laborWages.code)).toBe('400.00');
  });

  const acct = (id: string, code: string, name: string, type: string, parentId: string | null = null): ExistingAccount => ({
    id, code, name, type, subtype: '', parentId,
  });

  it('suggestMatch: the full name first, then the name alone only when it is one account\'s on both sides', () => {
    const chart = [
      acct('p', '6100', 'Payroll Expenses', 'expense'),
      acct('pw', '6110', 'Wages', 'expense', 'p'),
      acct('c', '5100', 'Cost of Labor', 'expense'),
      acct('cw', '5110', 'Wages', 'expense', 'c'),
    ];
    const payrollWages = { name: 'Wages', fullName: 'Payroll Expenses:Wages' };
    const laborWages = { name: 'Wages', fullName: 'Cost of Labor:Wages' };
    expect(suggestMatch(payrollWages, 'expense', chart)?.accountId).toBe('pw');
    expect(suggestMatch(laborWages, 'expense', chart)?.accountId).toBe('cw');
    // A number typed in front of a name is not part of it.
    expect(suggestMatch({ name: '6110 Wages', fullName: '6100 Payroll Expenses:6110 Wages' }, 'expense', [chart[2], chart[3], chart[0], acct('pw', 'X', 'Wages', 'expense', 'p')])?.accountId).toBe('pw');

    const oneWages = [chart[0], chart[1]];
    const peers = [
      { ...payrollWages, bkType: 'expense' },
      { ...laborWages, bkType: 'expense' },
    ];
    expect(suggestMatch(payrollWages, 'expense', oneWages, peers)?.accountId).toBe('pw');
    expect(suggestMatch(laborWages, 'expense', oneWages, peers)).toBeNull();
  });

  it('suggestMatch: what matched before still matches', () => {
    // A sub-account in the report, a flat account in the chart: the only 'Wages' on both sides.
    const flat = [acct('w', '6110', 'Wages', 'expense'), acct('k', '1000', 'Checking', 'asset')];
    const wages = { name: 'Wages', fullName: 'Payroll Expenses:Wages' };
    expect(suggestMatch(wages, 'expense', flat, [{ ...wages, bkType: 'expense' }])).toMatchObject({ accountId: 'w', reason: 'same name and type' });
    expect(suggestMatch({ name: 'Checking', fullName: 'Checking' }, 'asset', flat)).toMatchObject({ accountId: 'k', reason: 'same name and type' });
    // The chart flattened the name its own way.
    expect(suggestMatch(wages, 'expense', [acct('f', '6110', 'Payroll Expenses - Wages', 'expense')])?.accountId).toBe('f');
    // The same name on an expense and on a liability, in the report and in a flat chart: the type tells them apart.
    const federal = [acct('fe', '6200', 'Federal', 'expense'), acct('fl', '2200', 'Federal', 'liability')];
    const exp = { name: 'Federal', fullName: 'Payroll Expenses:Federal' };
    const liab = { name: 'Federal', fullName: 'Payroll Liabilities:Federal' };
    const both = [
      { ...exp, bkType: 'expense' },
      { ...liab, bkType: 'liability' },
    ];
    expect(suggestMatch(exp, 'expense', federal, both)?.accountId).toBe('fe');
    expect(suggestMatch(liab, 'liability', federal, both)?.accountId).toBe('fl');
    // Numbers still come first, and a number alone still never matches.
    const numbered = [acct('n', '42155', 'Payroll', 'expense'), acct('adv', '62000', 'Advertising', 'expense')];
    expect(suggestMatch({ number: '42155', name: 'Payroll', fullName: 'Payroll' }, 'revenue', numbered)).toMatchObject({ accountId: 'n', reason: 'same number and name' });
    expect(suggestMatch({ number: '62000', name: 'Rent Expense', fullName: 'Rent Expense' }, 'expense', numbered)).toBeNull();
  });

  it('suggestMatch: a full name is compared as written before a number in front of a part is left out', () => {
    const chart = [
      acct('p', '7000', 'Projects', 'expense'),
      acct('j23', '7100', '2023 Jobs', 'expense', 'p'),
      acct('m23', '7110', 'Materials', 'expense', 'j23'),
      acct('j24', '7200', '2024 Jobs', 'expense', 'p'),
      acct('m24', '7210', 'Materials', 'expense', 'j24'),
    ];
    const m24 = { name: 'Materials', fullName: 'Projects:2024 Jobs:Materials' };
    const m23 = { name: 'Materials', fullName: 'Projects:2023 Jobs:Materials' };
    const peers = [
      { ...m23, bkType: 'expense' },
      { ...m24, bkType: 'expense' },
    ];
    expect(suggestMatch(m24, 'expense', chart, peers)).toMatchObject({ accountId: 'm24', reason: 'same name and type' });
    expect(suggestMatch(m23, 'expense', chart, peers)).toMatchObject({ accountId: 'm23', reason: 'same name and type' });
    expect(suggestMatch({ name: '2024 Jobs', fullName: 'Projects:2024 Jobs' }, 'expense', chart)?.accountId).toBe('j24');
  });

  it('suggestMatch: an account of another type with the same full name does not take what the same type and name would have (as on 1.8.12)', () => {
    // 'Federal' at the top level in the report is an expense; the chart has a liability 'Federal'
    // at the top level and an expense 'Federal' under Payroll Expenses.
    const chart = [
      acct('fl', '2200', 'Federal', 'liability'),
      acct('pe', '6100', 'Payroll Expenses', 'expense'),
      acct('fe', '6110', 'Federal', 'expense', 'pe'),
    ];
    const federal = { name: 'Federal', fullName: 'Federal' };
    expect(suggestMatch(federal, 'expense', chart, [{ ...federal, bkType: 'expense' }])).toMatchObject({ accountId: 'fe', reason: 'same name and type' });
    expect(suggestMatch(federal, 'liability', chart, [{ ...federal, bkType: 'liability' }])).toMatchObject({ accountId: 'fl', reason: 'same name and type' });
    // With no account of the guessed type, the one with the same full name is taken.
    expect(suggestMatch(federal, 'equity', [chart[0], chart[1]])).toMatchObject({ accountId: 'fl', reason: 'same name' });
  });

  it('suggestMatch: a flat "Payroll Wages" is not the sub-account Payroll:Wages (as on 1.8.12)', () => {
    const chart = [acct('p', '6000', 'Payroll', 'expense'), acct('w', '6010', 'Wages', 'expense', 'p')];
    expect(suggestMatch({ name: 'Payroll Wages', fullName: 'Payroll Wages' }, 'expense', chart)).toBeNull();
    expect(suggestMatch({ name: 'Wages', fullName: 'Payroll:Wages' }, 'expense', chart)?.accountId).toBe('w');
  });
});

// ---------------------------------------------------------------------------
// Phase 6: small guards
// ---------------------------------------------------------------------------

describe('phase 6: General Ledger import guards', () => {
  it('a class under a parent class that was made inactive: the parent is made active again and the import goes through', async () => {
    const ctx = await newCompany('Inactive Parent Class Co');
    const parent = await createClass(ctx, { name: 'Admin' });
    await deactivateClass(ctx, parent.id);
    const sub: GlFixture = {
      ...FY2024,
      txns: [
        sale('03/01/2024', '101', '3000.00'),
        { type: 'Check', date: '04/01/2024', num: '201', name: 'Landlord LLC', lines: [{ acct: '10100', amount: '-1200.00' }, { acct: '62000', amount: '1200.00', cls: 'Admin:Office' }] },
      ],
    };
    const r = await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(sub)) });
    expect(r.ok).toBe(true);
    expect(r.counts.classesCreated).toBe(1);
    expect(r.warnings).toContain('Class "Admin" was inactive. It is active again, because this report uses "Admin:Office" under it.');
    const rows = await db.select().from(classes).where(eq(classes.companyId, ctx.companyId));
    expect(rows.map((c) => [c.name, c.isActive, c.parentId === parent.id]).sort()).toEqual([['Admin', true, false], ['Office', true, true]]);
  });

  it('an inactive class the report uses as it is stays inactive and is used', async () => {
    const ctx = await newCompany('Inactive Class Co');
    const cls = await createClass(ctx, { name: 'Admin' });
    await deactivateClass(ctx, cls.id);
    const flat: GlFixture = {
      ...FY2024,
      txns: [{ type: 'Check', date: '04/01/2024', num: '201', name: 'Landlord LLC', lines: [{ acct: '10100', amount: '-1200.00' }, { acct: '62000', amount: '1200.00', cls: 'Admin' }] }],
    };
    const r = await runGlImport(ctx, { file: upload('gl-2024.csv', glCsv(flat)) });
    expect(r.ok).toBe(true);
    expect(r.counts.classesCreated).toBe(0);
    const rows = await db.select().from(classes).where(eq(classes.companyId, ctx.companyId));
    expect(rows.map((c) => [c.name, c.isActive])).toEqual([['Admin', false]]);
    const [line] = await db
      .select({ classId: journalEntryLines.classId })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), eq(journalEntryLines.classId, cls.id)));
    expect(line?.classId).toBe(cls.id);
  });

  it('a later period imported first: the "don\'t match" message says to import in date order', async () => {
    const ctx = await newCompany('Out Of Order Co');
    const q1: GlFixture = { ...FY2024, periodLabel: 'January 1 through March 31, 2024', txns: [sale('03/01/2024', '101', '3000.00')] };
    const q2 = nextPeriod([q1], 'April 1 through June 30, 2024', '2024-01-01', '32000', [check('04/01/2024', '201', '62000', '1200.00')]);
    expect((await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) })).ok).toBe(true);
    const before = await balancesByCode(ctx);
    const r = await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) });
    expect(r.ok).toBe(false);
    expect(r.rolledBack).toBe(true);
    expect(r.message).toMatch(/^Nothing was saved: \d+ account\(s\) don't match the report\. The books already hold opening balances dated 2024-03-31 from the General Ledger import of a later period, so this period's amounts are counted twice\. Import periods in date order, starting with the earliest\. Review the differences/);
    expect(await balancesByCode(ctx)).toEqual(before);
  });

  it('periods imported in order, a change the later period already brought in, then the earlier report again: the message does not say "date order"', async () => {
    const ctx = await newCompany('In Order Late Change Co');
    const q1: GlFixture = { ...FY2024, periodLabel: 'January 1 through March 31, 2024', txns: [sale('03/01/2024', '101', '3000.00')] };
    // A sale dated in the first quarter, entered in QuickBooks after that quarter was imported.
    const q1Later: GlFixture = { ...q1, txns: [...q1.txns, sale('03/15/2024', '115', '100.00')] };
    const q2 = nextPeriod([q1Later], 'April 1 through June 30, 2024', '2024-01-01', '32000', [check('04/01/2024', '201', '62000', '1200.00')]);
    expect((await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1)) })).ok).toBe(true);
    expect((await runGlImport(ctx, { file: upload('gl-q2.csv', glCsv(q2)) })).ok).toBe(true);
    const open = (await openingLines(ctx)).filter((l) => l.date === '2024-03-31');
    expect(open.map((l) => [l.code, l.amount]).sort()).toEqual([['10100', '100.00'], ['40000', '-100.00']]);

    const r = await runGlImport(ctx, { file: upload('gl-q1.csv', glCsv(q1Later)) });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^Nothing was saved: 2 account\(s\) don't match the report\. The General Ledger import of a later period already posted opening balances dated 2024-03-31 to bring the books in line with QuickBooks as of that day\. If this report was exported again after a change in QuickBooks, that change is now counted twice\. Review the differences/);
    expect(r.message).not.toMatch(/date order/);
  });

  it('a difference with no later period in the books keeps the message it had', async () => {
    // One line of a transaction is missing from the report, so an account differs; no period is out of order.
    const ctx = await newCompany('Plain Difference Co');
    const idx = SAMPLE_GL.txns.findIndex((t) => t.memo === 'Interest');
    const r = await runGlImport(ctx, { file: upload('gl.csv', glCsv(SAMPLE_GL, { dropLine: { txn: idx, line: 1 } })) });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/^Nothing was saved: 1 account\(s\) don't match the report\. Review the differences/);
    expect(r.message).not.toMatch(/date order/);
  });

  const post = (body: unknown, headers: Record<string, string> = {}) => {
    const json = vi.fn(async () => body);
    const req = { headers: new Headers({ 'content-type': 'application/json', ...headers }), json, nextUrl: new URL('http://localhost/api/qb-import/gl') };
    return { req: req as never, json };
  };

  it('POST /api/qb-import/gl: a request larger than the import routes accept is refused before its body is read', async () => {
    routeCtx = await newCompany('GL Route Size Co');
    const { req, json } = post({ action: 'preview', file: upload('gl.csv', glCsv(SAMPLE_GL)) }, { 'content-length': String(90 * 1024 * 1024) });
    const res = await glPOST(req);
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'The upload is larger than 60 MB (the report and any reference files together).', code: 'VALIDATION' });
    expect(json).not.toHaveBeenCalled();
  });

  it('POST /api/qb-import/gl: a file that did not arrive whole is refused by name; a whole one is read', async () => {
    routeCtx = await newCompany('GL Route Base64 Co');
    const good = upload('gl.csv', glCsv(SAMPLE_GL));
    const damaged = { name: 'gl.csv', data: `${good.data.slice(0, 40)}*${good.data.slice(40)}` };
    const res = await glPOST(post({ action: 'preview', file: damaged }).req);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: '"gl.csv" did not arrive whole, so it can\'t be read. Choose the file again.', code: 'VALIDATION' });

    const cut = { name: 'accounts.csv', data: `${good.data.replace(/=+$/, '').slice(0, 41)}` };
    expect(cut.data.length % 4).toBe(1);
    const ref = await glPOST(post({ action: 'preview', file: good, references: [cut] }).req);
    expect(ref.status).toBe(400);
    expect((await ref.json()).error).toBe('"accounts.csv" did not arrive whole, so it can\'t be read. Choose the file again.');

    // Whole files: as sent by the wizard, with a data: prefix, with line breaks, and in the
    // URL-safe alphabet (- and _ for + and /), which the decoder has always read.
    const padded = upload('gl.csv', `${glCsv(SAMPLE_GL)}\n\n`.replace(/\n\n$/, '\n???>>>\n'));
    const urlSafe = padded.data.replace(/\+/g, '-').replace(/\//g, '_');
    expect(urlSafe).toMatch(/[-_]/);
    const asUrlSafe = await glPOST(post({ action: 'preview', file: { name: 'gl.csv', data: urlSafe } }).req);
    expect(asUrlSafe.status).toBe(200);
    expect(await asUrlSafe.json()).toEqual(await (await glPOST(post({ action: 'preview', file: padded }).req)).json());
    for (const data of [good.data, `data:text/csv;base64,${good.data}`, good.data.replace(/(.{76})/g, '$1\r\n')]) {
      const ok = await glPOST(post({ action: 'preview', file: { name: 'gl.csv', data } }).req);
      expect(ok.status).toBe(200);
      expect((await ok.json()).errors).toEqual([]);
    }
  });
});
