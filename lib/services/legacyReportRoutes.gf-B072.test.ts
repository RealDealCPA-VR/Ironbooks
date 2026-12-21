/**
 * Gap audit 2026-12-20, batch B072 (F19-12): six report routes have no screen behind them since
 * the report screens moved to the standard report engine (StdReportView), but each is still an
 * agent read, so they stay (agent ids are stable: standing permissions and stored requests name
 * them). Their services (classReports, reportsComparative, balanceSheetClassified) work out the
 * numbers on their own, so they could drift from what the screens show. This runs each route, as
 * an agent calls it, against the standard report its screen runs, on accrual basis (the routes
 * have no basis; the screens follow the "Summary reports basis" preference), and checks:
 *   - every account's amount, every class's and every month's, and net income agree;
 *   - each route says in its header that no screen calls it, names its agent operation and the
 *     standard report to use instead, and no screen calls it.
 *
 *   GET /api/reports/pl-by-class             ↔ pl-by-class
 *   GET /api/reports/pl-comparative          ↔ profit-loss-prev-year (prior = the year before)
 *   GET /api/reports/pl-monthly              ↔ profit-loss-by-month
 *   GET /api/reports/pl-percent              ↔ profit-loss-percent
 *   GET /api/reports/balance-sheet-classified ↔ balance-sheet
 *   GET /api/reports/budget-vs-actual-class  ↔ budget-vs-actual-report (one class at a time)
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { closeDb, getDb, type DB } from '@/lib/db';
import { budgetLines, classes, companies, users } from '@/lib/db/schema';
import type { StdReport, StdRow } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createAccount } from './accounts';
import { createBudget } from './budgets';
import { postJournalEntry } from './posting';
import { runStandardReport } from './reportRegistry';
import { operationForRoute } from '@/lib/agent/operations/registry';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B072-legacy-reports');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const C: Record<string, string> = {};
let budgetId: string;

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));

import { GET as plByClassGET } from '@/app/api/reports/pl-by-class/route';
import { GET as plComparativeGET } from '@/app/api/reports/pl-comparative/route';
import { GET as plMonthlyGET } from '@/app/api/reports/pl-monthly/route';
import { GET as plPercentGET } from '@/app/api/reports/pl-percent/route';
import { GET as bsClassifiedGET } from '@/app/api/reports/balance-sheet-classified/route';
import { GET as bvaClassGET } from '@/app/api/reports/budget-vs-actual-class/route';

const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

/** Call a legacy route as an agent does and read its JSON. */
async function call<T>(handler: (req: NextRequest) => Promise<Response>, url: string): Promise<T> {
  const res = await handler(new NextRequest(`http://localhost${url}`));
  expect(res.status, url).toBe(200);
  return (await res.json()) as T;
}

const std = (key: string, params: Record<string, unknown>) => runStandardReport(ctx, key, { basis: 'accrual', ...params });
/** The data row of one account (its own amount; no account here has sub-accounts). */
function accountRow(r: StdReport, accountId: string): StdRow | undefined {
  return r.rows.find((x) => x.kind === 'data' && new RegExp(`:a:${accountId}(?::other)?$`).test(x.id));
}
function labelRow(r: StdReport, label: string): StdRow {
  const row = r.rows.find((x) => x.cells.label === label);
  if (!row) throw new Error(`no "${label}" row in ${r.key}: ${r.rows.map((x) => x.cells.label).join(' | ')}`);
  return row;
}
/** A money cell as the routes write amounts ("0.00" for nothing). */
const money = (v: unknown) => (v == null || v === '' ? '0.00' : String(v));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b072-rep@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const [company] = await db
    .insert(companies)
    .values({ name: 'Legacy Reports Co', ownerId: user.id, settings: { fiscalYearEnd: '12-31' } })
    .returning();
  ctx = { db, companyId: company.id, userId: user.id };

  const mk = async (key: string, code: string, name: string, type: string, subtype: string) => {
    A[key] = (await createAccount(ctx, { code, name, type: type as never, subtype })).id;
  };
  await mk('bank', '1000', 'Checking', 'asset', 'checking');
  await mk('prepaid', '1300', 'Prepaid Expenses', 'asset', 'other_current_asset');
  await mk('equip', '1500', 'Equipment', 'asset', 'fixed_assets');
  await mk('accrued', '2100', 'Accrued Expenses', 'liability', 'other_current_liability');
  await mk('loan', '2700', 'Bank Loan', 'liability', 'long_term_liability');
  await mk('equity', '3000', 'Owner Equity', 'equity', 'owners_equity');
  await mk('re', '3900', 'Retained Earnings', 'equity', 'retained_earnings');
  await mk('sales', '4000', 'Sales', 'revenue', 'sales');
  await mk('cogs', '5000', 'Cost of Goods Sold', 'expense', 'cost_of_goods_sold');
  await mk('rent', '6000', 'Rent', 'expense', 'operating_expenses');
  await mk('util', '6100', 'Utilities', 'expense', 'operating_expenses');
  await mk('interest', '7000', 'Interest Income', 'revenue', 'other_income');
  await mk('fees', '8000', 'Bank Fees', 'expense', 'other_expense');
  for (const name of ['East', 'West']) {
    const [c] = await db.insert(classes).values({ companyId: company.id, name }).returning();
    C[name] = c.id;
  }

  const post = (date: string, description: string, lines: { a: string; dr?: string; cr?: string; cls?: string }[]) =>
    postJournalEntry(ctx, {
      date: d(date),
      description,
      lines: lines.map((l) => ({ accountId: A[l.a], debit: l.dr, credit: l.cr, classId: l.cls ? C[l.cls] : undefined })),
    });

  // 2025: the prior year, with a loss so a change against it has a negative base.
  await post('2025-01-02', 'Owner investment', [{ a: 'bank', dr: '20000' }, { a: 'equity', cr: '20000' }]);
  await post('2025-03-10', 'Sale', [{ a: 'bank', dr: '1000' }, { a: 'sales', cr: '1000', cls: 'East' }]);
  await post('2025-03-15', 'Rent', [{ a: 'rent', dr: '1400', cls: 'East' }, { a: 'bank', cr: '1400' }]);
  await post('2025-07-01', 'Loan', [{ a: 'bank', dr: '5000' }, { a: 'loan', cr: '5000' }]);
  // 2026.
  await post('2026-01-01', 'Sale East', [{ a: 'prepaid', dr: '800' }, { a: 'sales', cr: '800', cls: 'East' }]);
  await post('2026-01-31', 'Sale West', [{ a: 'bank', dr: '300' }, { a: 'sales', cr: '300', cls: 'West' }]);
  await post('2026-02-10', 'COGS', [{ a: 'cogs', dr: '250', cls: 'East' }, { a: 'bank', cr: '250' }]);
  await post('2026-03-01', 'Rent West', [{ a: 'rent', dr: '600', cls: 'West' }, { a: 'accrued', cr: '600' }]);
  await post('2026-04-15', 'Interest', [{ a: 'bank', dr: '20' }, { a: 'interest', cr: '20' }]);
  await post('2026-05-20', 'Utilities', [{ a: 'util', dr: '150' }, { a: 'bank', cr: '150' }]);
  await post('2026-06-30', 'Bank fee', [{ a: 'fees', dr: '15' }, { a: 'bank', cr: '15' }]);
  await post('2026-08-01', 'Equipment', [{ a: 'equip', dr: '2000' }, { a: 'bank', cr: '2000' }]);
  await post('2026-11-30', 'Sale', [{ a: 'bank', dr: '500' }, { a: 'sales', cr: '500' }]);
  await post('2026-12-31', 'Rent East', [{ a: 'rent', dr: '600', cls: 'East' }, { a: 'accrued', cr: '600' }]);

  budgetId = (await createBudget(ctx, { name: 'Plan 2026', fiscalYear: 2026 })).id;
  await db.insert(budgetLines).values([
    { budgetId, accountId: A.sales, classId: C.East, month: 1, amount: '1000' },
    { budgetId, accountId: A.sales, classId: C.West, month: 1, amount: '500' },
    { budgetId, accountId: A.rent, classId: C.East, month: 12, amount: '500' },
    { budgetId, accountId: A.rent, classId: C.West, month: 3, amount: '700' },
    { budgetId, accountId: A.util, classId: null, month: 5, amount: '100' },
  ]);
}, 120_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

type Line = { accountId: string; amount: string };

describe('legacy report routes give the numbers of the standard report the screens run', () => {
  it('pl-percent ↔ Profit & Loss % of Income', async () => {
    type R = { income: (Line & { pctOfIncome: string | null })[]; expenses: (Line & { pctOfIncome: string | null })[]; netIncome: string; netIncomePct: string | null };
    const legacy = await call<R>(plPercentGET, '/api/reports/pl-percent?from=2026-01-01&to=2026-12-31');
    const screen = await std('profit-loss-percent', { from: '2026-01-01', to: '2026-12-31' });
    const lines = [...legacy.income, ...legacy.expenses];
    // Sales and Interest Income; Cost of Goods Sold, Rent, Utilities and Bank Fees.
    expect(lines.length).toBe(6);
    for (const l of lines) {
      const row = accountRow(screen, l.accountId);
      expect(row, l.accountId).toBeTruthy();
      expect(l.amount).toBe(money(row!.cells.total));
      expect(l.pctOfIncome, `% of income of ${l.accountId}`).toBe(row!.cells.total_pct);
    }
    const net = labelRow(screen, 'Net Income');
    expect(legacy.netIncome).toBe(money(net.cells.total));
    expect(legacy.netIncomePct).toBe(net.cells.total_pct);
  });

  it('pl-monthly ↔ Profit & Loss by Month', async () => {
    type R = { income: (Line & { months: string[]; total: string })[]; expenses: (Line & { months: string[]; total: string })[]; monthlyNetIncome: string[]; netIncome: string };
    const legacy = await call<R>(plMonthlyGET, '/api/reports/pl-monthly?year=2026');
    const screen = await std('profit-loss-by-month', { from: '2026-01-01', to: '2026-12-31', columns: 'month' });
    const months = screen.columns.slice(1, 13).map((c) => c.key);
    expect(months).toHaveLength(12);
    expect(screen.columns[13].key).toBe('total');
    for (const l of [...legacy.income, ...legacy.expenses]) {
      const row = accountRow(screen, l.accountId)!;
      expect(l.months, l.accountId).toEqual(months.map((k) => money(row.cells[k])));
      expect(l.total).toBe(money(row.cells.total));
    }
    const net = labelRow(screen, 'Net Income');
    expect(legacy.monthlyNetIncome).toEqual(months.map((k) => money(net.cells[k])));
    expect(legacy.netIncome).toBe(money(net.cells.total));
  });

  it('pl-comparative ↔ Profit & Loss Prev Year Comparison', async () => {
    type Row = { accountId: string; current: string; prior: string; variance: string; variancePct: string | null };
    type R = { income: Row[]; expenses: Row[]; totals: { currentNetIncome: string; priorNetIncome: string; varianceNetIncome: string; variancePctNetIncome: string | null } };
    const legacy = await call<R>(
      plComparativeGET,
      '/api/reports/pl-comparative?from=2026-01-01&to=2026-12-31&priorFrom=2025-01-01&priorTo=2025-12-31',
    );
    const screen = await std('profit-loss-prev-year', { from: '2026-01-01', to: '2026-12-31' });
    for (const l of [...legacy.income, ...legacy.expenses]) {
      const row = accountRow(screen, l.accountId)!;
      expect([l.current, l.prior, l.variance], l.accountId).toEqual([money(row.cells.cur), money(row.cells.prev), money(row.cells.chg)]);
      expect(l.variancePct, `% change of ${l.accountId}`).toBe(row.cells.pctchg);
    }
    const net = labelRow(screen, 'Net Income');
    expect(legacy.totals.currentNetIncome).toBe(money(net.cells.cur));
    expect(legacy.totals.priorNetIncome).toBe(money(net.cells.prev));
    expect(legacy.totals.varianceNetIncome).toBe(money(net.cells.chg));
    // The prior year was a loss: the change is against its size, as on the screen.
    expect(Number(legacy.totals.priorNetIncome)).toBeLessThan(0);
    expect(legacy.totals.variancePctNetIncome).toBe(net.cells.pctchg);
  });

  it('pl-by-class ↔ Profit & Loss by Class', async () => {
    type R = { classes: { classId: string; className: string }[]; rows: { accountId: string; byClass: Record<string, string> }[]; netByClass: Record<string, string> };
    const legacy = await call<R>(plByClassGET, '/api/reports/pl-by-class?from=2026-01-01&to=2026-12-31');
    const screen = await std('pl-by-class', { from: '2026-01-01', to: '2026-12-31' });
    const columnOf = (header: string) => screen.columns.find((c) => c.header === header)?.key;
    expect(legacy.classes.map((c) => c.className)).toEqual(screen.columns.slice(1, -1).map((c) => c.header));
    const net = labelRow(screen, 'Net Income');
    for (const c of legacy.classes) {
      const key = columnOf(c.className)!;
      expect(key, c.className).toBeTruthy();
      for (const r of legacy.rows) expect(r.byClass[c.classId], `${r.accountId} in ${c.className}`).toBe(money(accountRow(screen, r.accountId)!.cells[key]));
      expect(legacy.netByClass[c.classId], `net income of ${c.className}`).toBe(money(net.cells[key]));
    }
  });

  it('budget-vs-actual-class ↔ Budget vs. Actual for one class', async () => {
    type R = { rows: { accountId: string; classId: string; budget: string; actual: string }[] };
    const legacy = await call<R>(bvaClassGET, `/api/reports/budget-vs-actual-class?budgetId=${budgetId}`);
    for (const name of ['East', 'West']) {
      const screen = await std('budget-vs-actual-report', { budgetId, classId: C[name] });
      const mine = legacy.rows.filter((r) => r.classId === C[name]);
      expect(mine.length, name).toBeGreaterThan(0);
      for (const r of mine) {
        const row = accountRow(screen, r.accountId)!;
        expect(row, `${r.accountId} in ${name}`).toBeTruthy();
        expect([r.actual, r.budget], `${r.accountId} in ${name}`).toEqual([money(row.cells.total_act), money(row.cells.total_bud)]);
      }
    }
  });

  it('balance-sheet-classified ↔ Balance Sheet', async () => {
    type Section = { lines: Line[]; total: string };
    type R = {
      currentAssets: Section;
      nonCurrentAssets: Section;
      totalAssets: string;
      currentLiabilities: Section;
      longTermLiabilities: Section;
      totalLiabilities: string;
      totalEquity: string;
      balanced: boolean;
    };
    const legacy = await call<R>(bsClassifiedGET, '/api/reports/balance-sheet-classified?asOf=2026-12-31');
    const screen = await std('balance-sheet', { asOf: '2026-12-31' });
    expect(legacy.balanced).toBe(true);
    for (const l of [...legacy.currentAssets.lines, ...legacy.nonCurrentAssets.lines, ...legacy.currentLiabilities.lines, ...legacy.longTermLiabilities.lines]) {
      expect(l.amount, l.accountId).toBe(money(accountRow(screen, l.accountId)?.cells.total));
    }
    expect(legacy.totalAssets).toBe(money(labelRow(screen, 'TOTAL ASSETS').cells.total));
    expect(legacy.currentLiabilities.total).toBe(money(labelRow(screen, 'Total Current Liabilities').cells.total));
    expect(legacy.longTermLiabilities.total).toBe(money(labelRow(screen, 'Total Long Term Liabilities').cells.total));
    expect(legacy.totalLiabilities).toBe(money(labelRow(screen, 'Total Liabilities').cells.total));
    expect(legacy.totalEquity).toBe(money(labelRow(screen, 'Total Equity').cells.total));
  });
});

const ROUTES = [
  { route: '/api/reports/pl-by-class', operation: 'reports.pl-by-class', report: 'pl-by-class' },
  { route: '/api/reports/pl-comparative', operation: 'reports.pl-comparative', report: 'profit-loss-prev-year' },
  { route: '/api/reports/pl-monthly', operation: 'reports.pl-monthly', report: 'profit-loss-by-month' },
  { route: '/api/reports/pl-percent', operation: 'reports.pl-percent', report: 'profit-loss-percent' },
  { route: '/api/reports/balance-sheet-classified', operation: 'reports.balance-sheet-classified', report: 'balance-sheet' },
  { route: '/api/reports/budget-vs-actual-class', operation: 'reports.budget-vs-actual-class', report: 'budget-vs-actual-report' },
] as const;

const ROOT = process.cwd();
function header(route: string): string {
  const src = fs.readFileSync(path.join(ROOT, 'app', ...route.split('/').filter(Boolean), 'route.ts'), 'utf8');
  const m = /^\s*\/\*\*([\s\S]*?)\*\//.exec(src);
  return (m?.[1] ?? '').replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ');
}
function screenSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (p === path.join(ROOT, 'app', 'api') || e.name === 'node_modules') continue;
        walk(p);
      } else if (/\.(tsx?|jsx?)$/.test(e.name) && !/\.test\.(tsx?|jsx?)$/.test(e.name)) out.push(fs.readFileSync(p, 'utf8'));
    }
  };
  walk(path.join(ROOT, 'app'));
  walk(path.join(ROOT, 'components'));
  return out;
}

describe('the six routes are agent reads no screen calls', () => {
  const sources = screenSources();
  it.each(ROUTES)('$route: agent read $operation; the screens run $report', ({ route, operation, report }) => {
    expect(operationForRoute('GET', route)?.id).toBe(operation);
    const text = header(route);
    expect(text.toLowerCase()).toContain('no screen calls this route');
    expect(text).toContain(operation);
    expect(text).toContain(report);
    const callers = sources.filter((s) => new RegExp(`${route.replace(/[/.-]/g, '\\$&')}(?=[\`'"?])`).test(s));
    expect(callers).toHaveLength(0);
  });
});
