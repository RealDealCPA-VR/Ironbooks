/**
 * Gap audit, report runner controls that did nothing:
 *  - F56-04: Balance Sheet Detail showed "Total by" but always totalled by account. It now
 *    totals by what is chosen (as Profit & Loss Detail does); beginning and running balances
 *    belong to an account, so they show only when totalled by account, and the report says so.
 *  - F56-06: Profit & Loss with Columns by month / quarter / year dropped "Compare with" without a
 *    word. Each column (and the total) now gets the earlier span beside it, with $ and % change,
 *    as QuickBooks' "Add subcolumns for Previous Period / Previous Year" does; every new cell can
 *    be explained (drill-down) and ties.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { StdReport } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createManualEntry } from './journal';
import { balanceSheetDetail, profitAndLossReport } from './reportsStandard';
import { runStandardReport } from './reportRegistry';
import { drilldownCell } from './reportDrilldown';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B008-reports');
let db: DB;
let ctx: ServiceContext;

const cell = (r: StdReport, rowId: string, col: string) => r.rows.find((x) => x.id === rowId)?.cells[col] ?? null;

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b008-rep@test.local', name: 'GF B008', passwordHash: 'x' }).returning();
  const co = await createCompany(db, { name: 'Report Controls Co', ownerId: user.id, seedCoa: true });
  ctx = { db, companyId: co.id, userId: user.id };
  const id = async (code: string) =>
    (await db.select({ id: accounts.id }).from(accounts).where(and(eq(accounts.companyId, co.id), eq(accounts.code, code))))[0].id;
  const [checking, savings, sales] = [await id('1000'), await id('1010'), await id('4000')];
  const sale = (date: string, amount: string) =>
    createManualEntry(ctx, {
      date: new Date(`${date}T00:00:00Z`),
      description: `Sales ${date}`,
      lines: [
        { accountId: checking, debit: amount },
        { accountId: sales, credit: amount },
      ],
    } as never);
  await sale('2025-01-15', '70.00');
  await sale('2025-02-10', '50.00');
  await sale('2025-12-05', '40.00');
  await sale('2026-01-20', '100.00');
  await sale('2026-02-14', '200.00');
  // A transfer in the period, so the balance sheet detail has lines on two accounts.
  await createManualEntry(ctx, {
    date: new Date('2026-02-20T00:00:00Z'),
    description: 'To savings',
    lines: [
      { accountId: savings, debit: '25.00' },
      { accountId: checking, credit: '25.00' },
    ],
  } as never);
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('Profit & Loss: Columns by month with Compare with', () => {
  const range = { from: '2026-01-01', to: '2026-02-28', columns: 'month' } as const;

  it('previous year: each month and the total beside the same span a year earlier, with the change', async () => {
    const r = await profitAndLossReport(ctx, { ...range, compare: 'prev_year' });
    expect(r.columns.map((c) => c.key)).toEqual([
      'label',
      'p0', 'p0_prev', 'p0_chg', 'p0_pctchg',
      'p1', 'p1_prev', 'p1_chg', 'p1_pctchg',
      'total', 'total_prev', 'total_chg', 'total_pctchg',
    ]);
    expect(r.columns.find((c) => c.key === 'p0_prev')?.header).toBe('01/01/2025 – 01/31/2025');
    const net = (col: string) => cell(r, 'pl:net', col);
    expect([net('p0'), net('p0_prev'), net('p0_chg'), net('p0_pctchg')]).toEqual(['100.00', '70.00', '30.00', '42.86']);
    expect([net('p1'), net('p1_prev'), net('p1_chg'), net('p1_pctchg')]).toEqual(['200.00', '50.00', '150.00', '300.00']);
    expect([net('total'), net('total_prev'), net('total_chg'), net('total_pctchg')]).toEqual(['300.00', '120.00', '180.00', '150.00']);
  });

  it('previous period: each month beside the month before it; the total beside the two months before', async () => {
    const r = await profitAndLossReport(ctx, { ...range, compare: 'prev_period' });
    const net = (col: string) => cell(r, 'pl:net', col);
    expect([net('p0'), net('p0_prev')]).toEqual(['100.00', '40.00']);
    expect([net('p1'), net('p1_prev'), net('p1_chg')]).toEqual(['200.00', '100.00', '100.00']);
    expect([net('total'), net('total_prev')]).toEqual(['300.00', '40.00']);
  });

  it('without Compare the month columns are as before', async () => {
    const r = await profitAndLossReport(ctx, range);
    expect(r.columns.map((c) => c.key)).toEqual(['label', 'p0', 'p1', 'total']);
  });

  it('every new money cell is explained by transactions that add up to it', async () => {
    const params = { ...range, compare: 'prev_year' };
    const report = await runStandardReport(ctx, 'profit-loss', params);
    let checked = 0;
    for (const row of report.rows) {
      for (const col of report.columns) {
        if (col.type !== 'money') continue;
        const v = row.cells[col.key];
        if (v === null || v === undefined || v === '') continue;
        const res = await drilldownCell(ctx, 'profit-loss', params, row.id, col.key, { brief: true });
        expect(res.total, `${row.id} [${col.key}]`).toBe(String(v));
        expect(res.ties, `${row.id} [${col.key}]`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(12);
    const pct = await drilldownCell(ctx, 'profit-loss', params, 'pl:net', 'p1_pctchg', { brief: true });
    expect(pct.kind).toBe('formula');
    expect(pct.ties).toBe(true);
  });
});

describe('Balance Sheet Detail: Total by', () => {
  const range = { from: '2026-01-01', to: '2026-02-28' } as const;
  const groupIds = (r: StdReport) => r.rows.filter((x) => x.kind === 'section').map((x) => x.id);

  it('by account (the default): beginning balances and running balances, as before', async () => {
    for (const r of [await balanceSheetDetail(ctx, range), await balanceSheetDetail(ctx, { ...range, subtotalBy: 'account' })]) {
      expect(groupIds(r).every((id) => id.startsWith('bsd:g:account:'))).toBe(true);
      expect(r.rows.some((x) => x.cells.label === 'Beginning balance')).toBe(true);
      expect(r.notes?.join(' ')).not.toMatch(/only when the report is totalled by account/);
    }
  });

  it('by month: one group per month, no beginning balances, and a note saying why', async () => {
    const r = await balanceSheetDetail(ctx, { ...range, subtotalBy: 'month' });
    expect(groupIds(r).length).toBe(2);
    expect(groupIds(r).every((id) => id.startsWith('bsd:g:month:'))).toBe(true);
    expect(r.rows.some((x) => x.cells.label === 'Beginning balance')).toBe(false);
    expect(r.rows.some((x) => x.kind === 'data' && x.cells.balance)).toBe(false);
    expect(r.notes).toContain('Beginning balances and running balances are shown only when the report is totalled by account.');
  });

  it('by transaction type and as a flat list', async () => {
    const byType = await balanceSheetDetail(ctx, { ...range, subtotalBy: 'type' });
    expect(groupIds(byType).length).toBeGreaterThan(0);
    expect(groupIds(byType).every((id) => id.startsWith('bsd:g:type:'))).toBe(true);
    const flat = await balanceSheetDetail(ctx, { ...range, subtotalBy: 'none' });
    expect(groupIds(flat)).toEqual([]);
    // Every posting in the period on a balance-sheet account: 2 sales and both sides of the transfer.
    expect(flat.rows.filter((x) => x.kind === 'data').length).toBe(4);
  });
});
