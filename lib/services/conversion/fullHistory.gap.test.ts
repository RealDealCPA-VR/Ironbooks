/**
 * Conversion Assistant, "Full history" (run.ts, gap audit F03-01 / F16-03 / F43-03): the person
 * can pick every transaction from the General Ledger instead of balances on one day. The plan
 * orders lists → history → open invoices → unpaid bills, needs the Trial Balance as of the
 * ledger's last day, a rehearsal saves nothing, the real run brings every transaction and ties to
 * the Trial Balance to the penny on a saved report card, and running it again changes nothing.
 * A ledger that crosses into a new fiscal year is compared the way QuickBooks prints its Trial
 * Balance (earlier years' income and expenses in Retained Earnings).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, like, sql } from 'drizzle-orm';
import type Decimal from 'decimal.js';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, bills, companies, conversionRuns, invoices, journalEntries, journalEntryLines, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from '../_base';
import { createCompany } from '../company';
import { SAMPLE_GL, fmtMoney, fxByNumber, fxFullName, glCsv, trialBalanceCsv } from '@/test/fixtures/qbGlFixtures';
import { SAMPLE_ENDING, SAMPLE_OPEN_INVOICES, SAMPLE_UNPAID_BILLS, sampleListsIif } from '@/test/fixtures/conversionSample';
import { afterConversionChecklist } from './afterChecklist';
import { accountRef, previewTbOpening } from './trialBalanceOpening';
import { planConversion, runConversion, type ConversionFile, type ConversionPlan, type ConversionResult } from './run';

let routeCtx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => routeCtx) }));
import { POST } from '@/app/api/conversion/route';

/** POST /api/conversion as the screen sends it. */
async function post(body: unknown) {
  const req = { headers: new Headers({ 'content-type': 'application/json' }), json: async () => body, nextUrl: new URL('http://localhost/api/conversion') };
  const res = await POST(req as never);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}
const upload = (f: ConversionFile) => ({ name: f.name, data: Buffer.from(f.bytes).toString('base64') });

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B010-fullhistory');
const enc = (s: string) => new TextEncoder().encode(s);

const GL: ConversionFile = { name: 'General Ledger.csv', bytes: enc(glCsv(SAMPLE_GL)) };
const TB: ConversionFile = { name: 'Trial Balance.csv', bytes: enc(trialBalanceCsv(SAMPLE_GL)) };
const LISTS: ConversionFile = { name: 'Lists.IIF', bytes: enc(sampleListsIif()) };
const INVOICES: ConversionFile = { name: 'Open Invoices.csv', bytes: enc(SAMPLE_OPEN_INVOICES) };
const BILLS: ConversionFile = { name: 'Unpaid Bills.csv', bytes: enc(SAMPLE_UNPAID_BILLS) };
// Dropped in any order: the plan sorts them.
const FILES = [BILLS, GL, INVOICES, TB, LISTS];

let db: DB;
let userId: string;
let n = 0;

async function newCompany(): Promise<ServiceContext> {
  const company = await createCompany(db, { name: `Full History Co ${++n}`, ownerId: userId });
  return { db, companyId: company.id, userId };
}

async function balanceByCode(ctx: ServiceContext): Promise<Map<string, string>> {
  const rows = await db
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

const count = async (table: typeof accounts | typeof invoices | typeof bills | typeof journalEntries | typeof conversionRuns, companyId: string) =>
  (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.companyId, companyId)))[0].n;

/** A QuickBooks Trial Balance as of March 31, 2024 with these balances (debit-positive, by account number). */
function tbCsv(end: Map<string, Decimal>): string {
  const lines = ['"Rock Castle Test Co"', '"Trial Balance"', '"As of March 31, 2024"', ',"Mar 31, 24",', ',Debit,Credit'];
  for (const a of SAMPLE_GL.accounts) {
    const b = end.get(a.number)!;
    if (b.isZero()) continue;
    lines.push(`"${fxFullName(SAMPLE_GL, a.number, true)}",${b.isPositive() ? `"${fmtMoney(b)}"` : ''},${b.isNegative() ? `"${fmtMoney(b.negated())}"` : ''}`);
  }
  lines.push('TOTAL,,');
  return lines.join('\n');
}

const historyEntries = async (companyId: string) =>
  (
    await db
      .select({ n: sql<number>`count(*)::int` })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, companyId), like(journalEntries.sourceRef, 'qbgl:%')))
  )[0].n;

describe('Full history: one conversion from the General Ledger', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    db = await getDb(TEST_DIR);
    const [user] = await db.insert(users).values({ email: 'gf-b010@test.local', name: 'Full', passwordHash: 'x' }).returning();
    userId = user.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  it('plans lists, history, open invoices and unpaid bills in order, the Trial Balance being the check', async () => {
    const plan = await planConversion(FILES, 'full-history');
    expect(plan.problems).toEqual([]);
    expect(plan.path).toBe('full-history');
    expect(plan.steps.map((s) => [s.key, s.file])).toEqual([
      ['lists', 'Lists.IIF'],
      ['history', 'General Ledger.csv'],
      ['open-invoices', 'Open Invoices.csv'],
      ['unpaid-bills', 'Unpaid Bills.csv'],
    ]);
    expect(plan.balancesAsOf).toBe('2024-03-31');
    // Used, not left out: the General Ledger is the history, the Trial Balance the check.
    expect(plan.files.filter((f) => f.notUsed)).toEqual([]);

    // Starting fresh, the same General Ledger is still left out, with the way to bring it.
    const fresh = await planConversion(FILES);
    expect(fresh.steps.map((s) => s.key)).toEqual(['lists', 'opening', 'open-invoices', 'unpaid-bills']);
    expect(fresh.notes.join(' ')).toMatch(/not needed to start fresh.*choose Full history/);
  });

  it('says what is missing or does not fit', async () => {
    const noGl = await planConversion(FILES.filter((f) => f !== GL), 'full-history');
    expect(noGl.problems.join(' ')).toMatch(/Add the General Ledger/);
    const noTb = await planConversion(FILES.filter((f) => f !== TB), 'full-history');
    expect(noTb.problems.join(' ')).toMatch(/Add the Trial Balance as of the General Ledger's last day \(2024-03-31\)/);
    const lateTb = { ...TB, bytes: enc(trialBalanceCsv(SAMPLE_GL).replace('As of March 31, 2024', 'As of April 30, 2024')) };
    const mismatch = await planConversion([GL, lateTb], 'full-history');
    expect(mismatch.problems.join(' ')).toMatch(/is as of 2024-04-30, and the General Ledger ends on 2024-03-31/);
    const lateInvoices = { ...INVOICES, bytes: enc(SAMPLE_OPEN_INVOICES.replace('As of March 31, 2024', 'As of April 30, 2024')) };
    const invoicesOff = await planConversion([GL, TB, lateInvoices], 'full-history');
    expect(invoicesOff.problems.join(' ')).toMatch(/Open Invoices\.csv is as of 2024-04-30, and the General Ledger ends on 2024-03-31/);
    // Without a chart: accounts the company does not have are added, typed from the ledger.
    expect(invoicesOff.notes.join(' ')).toMatch(/No lists IIF with the chart of accounts/);
    await expect(planConversion([GL, TB], 'everything' as never)).rejects.toThrow(/Start fresh or Full history/);
  });

  it('a rehearsal brings the whole history and saves nothing', async () => {
    const ctx = await newCompany();
    const accountsBefore = await count(accounts, ctx.companyId);
    const r = await runConversion(ctx, FILES, { path: 'full-history', rehearse: true });
    expect(r.rehearsal).toBe(true);
    expect(r.steps.map((s) => s.key)).toEqual(['lists', 'history', 'open-invoices', 'unpaid-bills']);
    expect(r.steps[1].history?.ok).toBe(true);
    expect(r.steps[1].summary).toBe(`${SAMPLE_GL.txns.length} transactions from 2024-01-01 to 2024-03-31, and the balances of 2023-12-31 they start from`);
    expect(r.card.matches).toBe(true);
    expect(r.card.trialBalance.differences).toBe(0);
    expect(await count(accounts, ctx.companyId)).toBe(accountsBefore);
    expect(await count(journalEntries, ctx.companyId)).toBe(0);
    expect(await count(conversionRuns, ctx.companyId)).toBe(0);
  });

  it('the real run posts every transaction, ties to the Trial Balance on a saved card; again changes nothing', async () => {
    const ctx = await newCompany();
    const r = await runConversion(ctx, FILES, { path: 'full-history' });
    expect(r.rehearsal).toBe(false);
    const bal = await balanceByCode(ctx);
    for (const [num, end] of SAMPLE_ENDING) {
      expect([num, bal.get(num) ?? '0.00']).toEqual([num, end.toFixed(2)]);
    }
    // Every transaction is in the books as its own entry, not one opening balance per account.
    expect(await historyEntries(ctx.companyId)).toBeGreaterThanOrEqual(SAMPLE_GL.txns.length);
    expect(await count(invoices, ctx.companyId)).toBe(1);
    expect(await count(bills, ctx.companyId)).toBe(1);
    expect(bal.get('QB-CONV') ?? '0.00').toBe('0.00');
    // The card is saved with the path it was made by.
    expect(r.card.matches).toBe(true);
    expect(r.card.receivables.ties && r.card.payables.ties).toBe(true);
    const [saved] = await db.select().from(conversionRuns).where(eq(conversionRuns.companyId, ctx.companyId));
    expect([saved.id, saved.path, saved.balancesAsOf]).toEqual([r.runId, 'full-history', '2024-03-31']);
    // What is left to do says where the earlier bank activity is.
    const left = await afterConversionChecklist(ctx);
    expect(left?.steps.find((s) => s.key === 'bank')?.detail).toMatch(/already in the history from QuickBooks/);

    const entries = await count(journalEntries, ctx.companyId);
    const again = await runConversion(ctx, FILES, { path: 'full-history' });
    expect(again.steps[1].summary).toMatch(/^0 transactions from 2024-01-01 to 2024-03-31, \d+ already in the books/);
    expect(await balanceByCode(ctx)).toEqual(bal);
    expect(await count(journalEntries, ctx.companyId)).toBe(entries);
    expect(await count(invoices, ctx.companyId)).toBe(1);
  });

  it('a choice of account made for a start fresh does not move a Trial Balance line on the full-history card', async () => {
    const ctx = await newCompany();
    // The screen keeps the start fresh's choices when the person switches to Full history, and
    // sends them: here the Trial Balance's Checking line was put on Savings.
    const preview = await previewTbOpening(ctx, { file: TB });
    const checking = preview.lines.find((l) => /checking/i.test(l.label))!;
    expect(checking).toBeTruthy();
    const r = await runConversion(ctx, FILES, { path: 'full-history', rehearse: true, accounts: { [checking.key]: accountRef('10200') } });
    expect(r.card.differences).toEqual([]);
    expect(r.card.matches).toBe(true);
  });

  it('a General Ledger that does not reconcile stops the conversion, saves nothing, and says where the choices are', async () => {
    const ctx = await newCompany();
    // The Trial Balance shows 100.00 more in Checking and 100.00 less in Savings than the ledger
    // brings: it still balances, so it is the ledger that does not tie.
    const end = new Map(SAMPLE_ENDING);
    end.set('10100', end.get('10100')!.plus('100.00'));
    end.set('10200', end.get('10200')!.minus('100.00'));
    const files = [LISTS, GL, { ...TB, bytes: enc(tbCsv(end)) }];
    const err = await runConversion(ctx, files, { path: 'full-history', rehearse: true }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^General Ledger\.csv: Nothing was saved/);
    expect((err as Error).message).toMatch(/Import one file at a time \(advanced\)/);
    expect(await count(journalEntries, ctx.companyId)).toBe(0);
  });

  it('POST /api/conversion follows the path the screen sends: plan and rehearse', async () => {
    routeCtx = await newCompany();
    const files = FILES.map(upload);
    const planned = await post({ action: 'plan', path: 'full-history', files });
    expect(planned.status).toBe(200);
    expect((planned.body as unknown as ConversionPlan).steps.map((s) => s.key)).toEqual(['lists', 'history', 'open-invoices', 'unpaid-bills']);
    // Without a path it is a start fresh, as before.
    const fresh = await post({ action: 'plan', files });
    expect((fresh.body as unknown as ConversionPlan).path).toBe('start-fresh');
    const rehearsed = await post({ action: 'rehearse', path: 'full-history', files });
    expect(rehearsed.status).toBe(200);
    const r = rehearsed.body as unknown as ConversionResult;
    expect([r.rehearsal, r.plan.path, r.card.matches]).toEqual([true, 'full-history', true]);
    expect(await count(journalEntries, routeCtx.companyId)).toBe(0);
    const wrong = await post({ action: 'plan', path: 'everything', files });
    expect(wrong.status).toBe(400);
  });

  it('a ledger that crosses into a new fiscal year ties the way QuickBooks prints the Trial Balance', async () => {
    const ctx = await newCompany();
    // The fiscal year starts on February 1: January's income and expenses are an earlier year's,
    // which QuickBooks' Trial Balance shows in Retained Earnings, not on their own accounts.
    const [row] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
    await db
      .update(companies)
      .set({ settings: { ...(row.settings ?? {}), fiscalYearEnd: '01-31' } as typeof row.settings })
      .where(eq(companies.id, ctx.companyId));
    const by = fxByNumber(SAMPLE_GL);
    const pnl = (num: string) => ['Income', 'Cost of Goods Sold', 'Expense', 'Other Income', 'Other Expense'].includes(by.get(num)!.type);
    const tb = new Map(SAMPLE_ENDING);
    let january = Money.zero();
    for (const t of SAMPLE_GL.txns) {
      if (!t.date.startsWith('01/')) continue;
      for (const l of t.lines) {
        if (!pnl(l.acct)) continue;
        tb.set(l.acct, tb.get(l.acct)!.minus(l.amount));
        january = january.plus(l.amount);
      }
    }
    expect(january.isZero()).toBe(false);
    tb.set('32000', tb.get('32000')!.plus(january));
    const files = [LISTS, GL, { ...TB, bytes: enc(tbCsv(tb)) }, INVOICES, BILLS];

    const r = await runConversion(ctx, files, { path: 'full-history' });
    expect(r.card.differences).toEqual([]);
    expect(r.card.matches).toBe(true);
    const re = r.card.trialBalance.lines.find((l) => l.account.startsWith('32000'))!;
    expect([re.quickbooks, re.ironbooks]).toEqual([tb.get('32000')!.toFixed(2), tb.get('32000')!.toFixed(2)]);
    // The ledger itself keeps January on its own accounts (nothing was posted to close it): the
    // card reads it the way QuickBooks prints it, it does not change it.
    const bal = await balanceByCode(ctx);
    expect(bal.get('32000')).toBe(SAMPLE_ENDING.get('32000')!.toFixed(2));
    expect(bal.get('32000')).not.toBe(tb.get('32000')!.toFixed(2));
  });
});
