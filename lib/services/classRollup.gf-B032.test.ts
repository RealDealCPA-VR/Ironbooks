/**
 * Gap audit 2026-12-20, batch B032 (F49-07): a class can be a subclass of another (Lists > Class
 * List, "Parent Class"), but every report ignored it. A report filtered by a parent class left out
 * its subclasses' lines, and Profit & Loss by Class showed every class as a flat column with no
 * total for a parent. Now (lib/services/classTree.ts):
 *   - a class filter takes in the class's subclasses at any depth: the ledger reports (accrual and
 *     cash), Explain, the sales reports, the A/R aging, the budget reports and the older routes
 *     agents read (profitAndLoss, cash-basis P&L, transaction detail);
 *   - Profit & Loss by Class puts a parent's subclasses side by side, then "<Parent> - Other" and
 *     "Total <Parent>"; Explain and the agents' pl-by-class route follow the same columns.
 *
 * Classes:  Admin · Construction > { New, Remodel > Kitchen } · Retail > Online (no amounts).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, budgetLines, classes, users } from '@/lib/db/schema';
import type { StdReport, StdRow } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { createBudget } from './budgets';
import { postJournalEntry } from './posting';
import { runStandardReport } from './reportRegistry';
import { drilldownCell } from './reportDrilldown';
import { profitAndLoss } from './reports';
import { profitAndLossCashBasis } from './cashBasisReports';
import { transactionDetail } from './reportsExtra';
import { pivotReport } from './reportsAnalysis';
import { classColumnPlan, classWithSubclasses } from './classTree';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B032-class-rollup');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const C: Record<string, string> = {};
let customerId: string;
let budgetId: string;

vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { GET as plByClassGET } from '@/app/api/reports/pl-by-class/route';

const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const Y = { from: '2026-01-01', to: '2026-12-31' };
const std = (key: string, params: Record<string, string>) => runStandardReport(ctx, key, { basis: 'accrual', ...params });
const accountRow = (r: StdReport, accountId: string): StdRow | undefined =>
  r.rows.find((x) => x.kind === 'data' && new RegExp(`:a:${accountId}(?::other)?$`).test(x.id));
const labelRow = (r: StdReport, label: string): StdRow => {
  const row = r.rows.find((x) => x.cells.label === label);
  if (!row) throw new Error(`no "${label}" row in ${r.key}`);
  return row;
};
const grand = (r: StdReport) => r.rows.find((x) => x.kind === 'grand')!;
const money = (v: unknown) => (v == null || v === '' ? '0.00' : String(v));

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b032-classes@test.local', name: 'Owner', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Class Tree Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) {
    if (r.code === '1000') A.bank = r.id;
    if (r.code === '4000') A.sales = r.id;
    if (r.code === '6000') A.rent = r.id;
  }
  const mk = async (name: string, parent?: string) => {
    const [c] = await db.insert(classes).values({ companyId: company.id, name, parentId: parent ? C[parent] : null }).returning();
    C[name] = c.id;
  };
  await mk('Admin');
  await mk('Construction');
  await mk('New', 'Construction');
  await mk('Remodel', 'Construction');
  await mk('Kitchen', 'Remodel');
  await mk('Retail');
  await mk('Online', 'Retail');

  const post = (date: string, lines: { a: string; dr?: string; cr?: string; cls?: string }[]) =>
    postJournalEntry(ctx, {
      date: d(date),
      description: 'test',
      lines: lines.map((l) => ({ accountId: A[l.a], debit: l.dr, credit: l.cr, classId: l.cls ? C[l.cls] : undefined })),
    });
  await post('2026-02-01', [{ a: 'bank', dr: '1000' }, { a: 'sales', cr: '1000', cls: 'Construction' }]);
  await post('2026-02-02', [{ a: 'bank', dr: '400' }, { a: 'sales', cr: '400', cls: 'New' }]);
  await post('2026-02-03', [{ a: 'bank', dr: '300' }, { a: 'sales', cr: '300', cls: 'Kitchen' }]);
  await post('2026-02-04', [{ a: 'rent', dr: '200', cls: 'Remodel' }, { a: 'bank', cr: '200' }]);
  await post('2026-02-05', [{ a: 'bank', dr: '50' }, { a: 'sales', cr: '50', cls: 'Admin' }]);
  await post('2026-02-06', [{ a: 'bank', dr: '25' }, { a: 'sales', cr: '25' }]);
  await post('2026-02-07', [{ a: 'rent', dr: '100', cls: 'Retail' }, { a: 'bank', cr: '100' }]);
  // An unpaid invoice on a subclass: on accrual it is Construction's income, on cash it is not yet.
  customerId = (await createCustomer(ctx, { displayName: 'Acme' })).id;
  await createInvoice(ctx, {
    customerId,
    date: d('2026-03-01'),
    dueDate: d('2026-03-31'),
    // The invoice's own class (the aging reads it), which its line takes.
    classId: C.New,
    lines: [{ accountId: A.sales, quantity: 1, rate: '80.00', taxable: false }],
  });

  budgetId = (await createBudget(ctx, { name: 'Plan 2026', fiscalYear: 2026 })).id;
  await db.insert(budgetLines).values([
    { budgetId, accountId: A.sales, classId: C.Construction, month: 2, amount: '900' },
    { budgetId, accountId: A.sales, classId: C.New, month: 2, amount: '500' },
    { budgetId, accountId: A.sales, classId: C.Admin, month: 2, amount: '70' },
  ]);
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold PGlite files briefly */
  }
});

describe('class tree', () => {
  it('a class takes in its subclasses at any depth; an unknown class matches only itself', async () => {
    expect(new Set(await classWithSubclasses(ctx, C.Construction))).toEqual(new Set([C.Construction, C.New, C.Remodel, C.Kitchen]));
    expect(await classWithSubclasses(ctx, C.Admin)).toEqual([C.Admin]);
    const stray = '00000000-0000-4000-8000-000000000000';
    expect(await classWithSubclasses(ctx, stray)).toEqual([stray]);
  });

  it('the By Class column plan: subclasses, "- Other", "Total", a loop of parents does not hang', () => {
    const tree = [
      { id: 'p', name: 'P', parentId: null },
      { id: 's', name: 'S', parentId: 'p' },
      { id: 'q', name: 'Q', parentId: null },
      { id: 'x', name: 'X', parentId: 'y' },
      { id: 'y', name: 'Y', parentId: 'x' },
    ];
    expect(classColumnPlan(tree, new Set(['s'])).map((c) => c.header)).toEqual(['P:S', 'Total P']);
    expect(classColumnPlan(tree, new Set(['p', 's', 'q', ''])).map((c) => [c.header, c.kind, c.buckets.join(',')])).toEqual([
      ['P:S', 'class', 's'],
      ['P - Other', 'other', 'p'],
      ['Total P', 'total', 'p,s'],
      ['Q', 'class', 'q'],
      ['Unclassified', 'unclassified', ''],
    ]);
    // A parent with no subclass in the report is one plain column, as before.
    expect(classColumnPlan(tree, new Set(['p'])).map((c) => c.header)).toEqual(['P']);
    expect(classColumnPlan(tree, new Set(['x', 'y'])).map((c) => c.header)).toEqual(['X:Y', 'X - Other', 'Total X']);
  });
});

describe('a class filter takes in its subclasses', () => {
  it('Profit & Loss by a parent class adds up the parent and every subclass (accrual)', async () => {
    const r = await std('profit-loss', { ...Y, classId: C.Construction });
    // 1,000 Construction + 400 New + 300 Kitchen + 80 invoice to New; rent 200 Remodel.
    expect(accountRow(r, A.sales)!.cells.total).toBe('1780.00');
    expect(accountRow(r, A.rent)!.cells.total).toBe('200.00');
    expect(labelRow(r, 'Net Income').cells.total).toBe('1580.00');
    // A subclass with its own subclass; a leaf class is just itself.
    const remodel = await std('profit-loss', { ...Y, classId: C.Remodel });
    expect(accountRow(remodel, A.sales)!.cells.total).toBe('300.00');
    expect(labelRow(remodel, 'Net Income').cells.total).toBe('100.00');
    const admin = await std('profit-loss', { ...Y, classId: C.Admin });
    expect(labelRow(admin, 'Net Income').cells.total).toBe('50.00');
  });

  it('on the cash basis too: the unpaid subclass invoice is left out, the rest kept', async () => {
    const r = await std('profit-loss', { ...Y, classId: C.Construction, basis: 'cash' });
    expect(accountRow(r, A.sales)!.cells.total).toBe('1700.00');
    expect(labelRow(r, 'Net Income').cells.total).toBe('1500.00');
  });

  it('Explain on a class-filtered report lists the subclass lines and ties, both bases', async () => {
    for (const basis of ['accrual', 'cash']) {
      const params = { ...Y, classId: C.Construction, basis };
      const r = await runStandardReport(ctx, 'profit-loss', params);
      const row = accountRow(r, A.sales)!;
      const res = await drilldownCell(ctx, 'profit-loss', params, row.id, 'total');
      expect(res.total, basis).toBe(money(row.cells.total));
      expect(res.ties, basis).toBe(true);
    }
  });

  it('Sales by Customer and the A/R aging count an invoice on a subclass under its parent', async () => {
    const sales = await std('sales-by-customer-summary', { ...Y, classId: C.Construction });
    expect(grand(sales).cells.total ?? grand(sales).cells.amount).toBe('80.00');
    const none = await std('sales-by-customer-summary', { ...Y, classId: C.Admin });
    expect(money(grand(none).cells.total ?? grand(none).cells.amount)).toBe('0.00');
    const aging = await runStandardReport(ctx, 'ar-aging-detail', { asOf: '2026-06-30', classId: C.Construction });
    expect(grand(aging).cells.open).toBe('80.00');
  });

  it('Budget vs. Actual by a parent class adds its subclasses’ budget amounts and actuals', async () => {
    const r = await std('budget-vs-actual-report', { budgetId, classId: C.Construction });
    const row = accountRow(r, A.sales)!;
    const cells = Object.entries(row.cells);
    // Budget 900 Construction + 500 New; actual 1,780 as on the Profit & Loss.
    expect(cells.find(([k]) => k.endsWith('_bud'))?.[1]).toBe('1400.00');
    expect(cells.find(([k]) => k.endsWith('_act'))?.[1]).toBe('1780.00');
  });

  it('the older routes agents read: profitAndLoss, the cash-basis P&L and transaction detail', async () => {
    const pl = await profitAndLoss(ctx, { from: d('2026-01-01'), to: d('2026-12-31') }, { classId: C.Construction });
    expect(pl.netIncome).toBe('1580.00');
    const cash = await profitAndLossCashBasis(ctx, { from: d('2026-01-01'), to: d('2026-12-31') }, { classId: C.Construction });
    expect(cash.netIncome).toBe('1500.00');
    const td = await transactionDetail(ctx, { from: d('2026-01-01'), to: d('2026-12-31'), classId: C.Construction, accountId: A.sales });
    expect(td.count).toBe(4);
  });

  it('Advanced Reporting by class: a parent whose subclasses have lines gets no zoom (it would open more than its number)', async () => {
    const r = await pivotReport(ctx, { rows: 'class', cols: 'year', measure: 'amount', source: 'gl', ...Y });
    const row = (cls: string) => r.rows.find((x) => x.id === `pv:${C[cls]}`)!;
    // Exact-class amounts, as before: Construction's own 1,000, Remodel's own 200 of rent.
    expect(row('Construction').cells.total).toBe('1000.00');
    for (const parent of ['Construction', 'Remodel']) {
      expect(row(parent).href, parent).toBeNull();
      expect(Object.keys(row(parent).hrefs ?? {}), parent).toEqual([]);
    }
    // A leaf class, and a parent whose subclass has no lines, still open their lines.
    for (const cls of ['New', 'Kitchen', 'Admin', 'Retail']) {
      expect(row(cls).href, cls).toContain(`classId=${C[cls]}`);
      expect(row(cls).hrefs?.c0, cls).toContain(`classId=${C[cls]}`);
    }
  });
});

describe('Profit & Loss by Class shows subclasses under their parent with its total', () => {
  const HEADERS = [
    'Admin',
    'Construction:New',
    'Construction:Remodel:Kitchen',
    'Construction:Remodel - Other',
    'Total Construction:Remodel',
    'Construction - Other',
    'Total Construction',
    'Retail',
    'Unclassified',
  ];

  it('columns, amounts, and a TOTAL that counts each line once', async () => {
    const r = await std('pl-by-class', Y);
    expect(r.columns.map((c) => c.header)).toEqual(['', ...HEADERS, 'TOTAL']);
    const col = (h: string) => r.columns.find((c) => c.header === h)!.key;
    const sales = accountRow(r, A.sales)!.cells;
    expect(money(sales[col('Construction:New')])).toBe('480.00');
    expect(money(sales[col('Construction:Remodel:Kitchen')])).toBe('300.00');
    expect(money(sales[col('Total Construction:Remodel')])).toBe('300.00');
    expect(money(sales[col('Construction - Other')])).toBe('1000.00');
    expect(money(sales[col('Total Construction')])).toBe('1780.00');
    expect(money(sales.total)).toBe('1855.00');
    const net = labelRow(r, 'Net Income').cells;
    expect(money(net[col('Construction:Remodel - Other')])).toBe('-200.00');
    expect(money(net[col('Total Construction:Remodel')])).toBe('100.00');
    expect(money(net[col('Total Construction')])).toBe('1580.00');
    expect(money(net[col('Retail')])).toBe('-100.00');
    expect(money(net.total)).toBe('1555.00');
    // The parent's total is what the P&L filtered by that class shows.
    const filtered = await std('profit-loss', { ...Y, classId: C.Construction });
    expect(money(net[col('Total Construction')])).toBe(labelRow(filtered, 'Net Income').cells.total);
  });

  it('QuickZoom: a Total opens the parent (subclasses included); "- Other" has none of its own', async () => {
    const r = await std('pl-by-class', Y);
    const col = (h: string) => r.columns.find((c) => c.header === h)!.key;
    const hrefs = accountRow(r, A.sales)!.hrefs!;
    expect(hrefs[col('Total Construction')]).toContain(`classId=${C.Construction}`);
    expect(hrefs[col('Construction:New')]).toContain(`classId=${C.New}`);
    expect(hrefs[col('Construction - Other')]).toBeUndefined();
  });

  it('Explain ties on every cell, a parent total and its "- Other" column included', async () => {
    const params = { ...Y, basis: 'accrual' };
    const r = await runStandardReport(ctx, 'pl-by-class', params);
    let checked = 0;
    for (const row of r.rows) {
      for (const c of r.columns) {
        if (c.type !== 'money') continue;
        const cell = row.cells[c.key];
        if (cell == null || cell === '' || typeof cell !== 'string') continue;
        const res = await drilldownCell(ctx, 'pl-by-class', params, row.id, c.key, { brief: true });
        if (res.kind === 'formula') continue;
        expect(res.total, `${row.id} [${c.header}]`).toBe(money(cell));
        expect(res.ties, `${row.id} [${c.header}]`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(20);
  }, 300_000);

  it('the agents’ GET /api/reports/pl-by-class gives the same columns and amounts', async () => {
    type R = { classes: { classId: string; className: string; rollupOf?: string }[]; rows: { accountId: string; byClass: Record<string, string> }[]; netByClass: Record<string, string> };
    const res = await plByClassGET(new NextRequest('http://localhost/api/reports/pl-by-class?from=2026-01-01&to=2026-12-31'));
    expect(res.status).toBe(200);
    const legacy = (await res.json()) as R;
    expect(legacy.classes.map((c) => c.className)).toEqual(HEADERS);
    const total = legacy.classes.find((c) => c.className === 'Total Construction')!;
    expect(total).toMatchObject({ classId: `total:${C.Construction}`, rollupOf: C.Construction });
    expect(legacy.classes.find((c) => c.className === 'Construction - Other')!.classId).toBe(C.Construction);
    const screen = await std('pl-by-class', Y);
    const net = labelRow(screen, 'Net Income');
    for (const c of legacy.classes) {
      const key = screen.columns.find((x) => x.header === c.className)!.key;
      for (const r of legacy.rows) expect(r.byClass[c.classId], `${r.accountId} in ${c.className}`).toBe(money(accountRow(screen, r.accountId)!.cells[key]));
      expect(legacy.netByClass[c.classId], `net income of ${c.className}`).toBe(money(net.cells[key]));
    }
  });
});
