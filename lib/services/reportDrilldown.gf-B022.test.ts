/**
 * Gap audit F56-03: QuickZoom of Sales by Customer / Item Summary read the sales lines with the
 * Customer, Item and Class filters only. With a Customer Type (Sales by Customer) or a single
 * Customer:Job chosen, the TOTAL (and the item rows) listed every customer's sales and did not
 * tie to the report. Every amount now explains to exactly itself under those filters too.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createItem } from './items';
import { createInvoice } from './invoices';
import { createType } from './typeLists';
import { runStandardReport } from './reportRegistry';
import { drilldownCell } from './reportDrilldown';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-drill');
let db: DB;
let ctx: ServiceContext;
const code: Record<string, string> = {};
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const RANGE = { from: '2026-01-01', to: '2026-01-31', basis: 'accrual' };

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b022-drill@test.local', name: 'Drill', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Drill Filters Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) code[r.code] = r.id;
  ids.retail = (await createType(ctx, 'customer', { name: 'Retail' })).id;
  ids.wholesale = (await createType(ctx, 'customer', { name: 'Wholesale' })).id;
  ids.acme = (await createCustomer(ctx, { displayName: 'Acme', customerTypeId: ids.retail } as never)).id;
  // A job of Acme: it takes its parent's type.
  ids.kitchen = (await createCustomer(ctx, { displayName: 'Kitchen', parentId: ids.acme } as never)).id;
  ids.beta = (await createCustomer(ctx, { displayName: 'Beta', customerTypeId: ids.wholesale } as never)).id;
  ids.consult = (await createItem(ctx, { name: 'Consulting', type: 'service', incomeAccountId: code['4000'] } as never)).id;
  ids.design = (await createItem(ctx, { name: 'Design', type: 'service', incomeAccountId: code['4000'] } as never)).id;
  const sale = (customerId: string, itemId: string, rate: string, day: string) =>
    createInvoice(ctx, { customerId, date: d(day), lines: [{ itemId, quantity: 1, rate, taxable: false }] } as never);
  await sale(ids.acme, ids.consult, '100.00', '2026-01-05');
  await sale(ids.kitchen, ids.design, '50.00', '2026-01-06');
  await sale(ids.kitchen, ids.consult, '20.00', '2026-01-07');
  await sale(ids.beta, ids.consult, '200.00', '2026-01-08');
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows may still hold the PGlite files briefly */
  }
});

const money = (v: unknown) => Money.of(String(v)).toFixed(2);

/** Drill every money cell of the report and check it ties; returns the TOTAL row's drill. */
async function everyCellTies(key: string, params: Record<string, string>, grandId: string) {
  const report = await runStandardReport(ctx, key, params);
  let checked = 0;
  for (const row of report.rows) {
    for (const col of report.columns) {
      if (col.type !== 'money') continue;
      const v = row.cells[col.key];
      if (v === null || v === undefined || v === '') continue;
      const res = await drilldownCell(ctx, key, params, row.id, col.key, { brief: true });
      if (res.kind === 'formula') continue;
      expect(res.total, `${key} ${row.id} [${col.key}]`).toBe(money(v));
      expect(res.ties, `${key} ${row.id} [${col.key}]`).toBe(true);
      checked++;
    }
  }
  const grand = report.rows.find((r) => r.id === grandId)!;
  return { checked, grand: String(grand.cells.amount), drill: await drilldownCell(ctx, key, params, grandId, 'amount', { brief: true }) };
}

describe('QuickZoom of the sales summaries follows the report’s Customer Type and Customer:Job filters', () => {
  it('Sales by Customer Summary with a Customer Type: the TOTAL lists only that type’s customers (and their jobs)', async () => {
    const r = await everyCellTies('sales-by-customer-summary', { ...RANGE, customerTypeId: ids.retail }, 'sbc:grand');
    expect(r.grand).toBe('170.00');
    expect(r.drill.total).toBe('170.00');
    expect(r.drill.count).toBe(3);
    expect(r.checked).toBeGreaterThanOrEqual(3);
  });

  it('Sales by Customer Summary for one job: the TOTAL is that job’s sales only', async () => {
    const r = await everyCellTies('sales-by-customer-summary', { ...RANGE, customerJobId: ids.kitchen }, 'sbc:grand');
    expect(r.grand).toBe('70.00');
    expect(r.drill.total).toBe('70.00');
  });

  it('Sales by Item Summary for one job: each item row and the TOTAL are that job’s sales only', async () => {
    const r = await everyCellTies('sales-by-item-summary', { ...RANGE, customerJobId: ids.kitchen }, 'sbi:grand');
    expect(r.grand).toBe('70.00');
    expect(r.drill.total).toBe('70.00');
    // The two item rows (and their type subtotals) were checked one by one above.
    expect(r.checked).toBeGreaterThanOrEqual(3);
  });

  it('with no filter the TOTAL is still every sale', async () => {
    const r = await everyCellTies('sales-by-customer-summary', RANGE, 'sbc:grand');
    expect(r.grand).toBe('370.00');
    expect(r.drill.total).toBe('370.00');
  });
});
