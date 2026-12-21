/**
 * Sales reps live on invoices only (gap audit F49-09): a sale on a sales receipt earns no rep
 * commission and a return on a credit memo takes none back. Until the other forms carry a rep,
 * the commission report says how much it leaves out (notCounted, shown on the Sales Reps
 * screen), and both Sales by Rep reports say why those sales are under "No sales rep".
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { createSalesReceipt, voidSalesReceipt } from './salesReceipts';
import { createCreditMemo } from './creditMemos';
import { commissionReport, createSalesRep } from './salesReps';
import { runStandardReport } from './reportRegistry';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B018-sales-rep-scope');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const line = (amount: string) => [{ accountId: A['4000'], description: 'Work', quantity: 1, rate: amount, taxable: false }];

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b018-reps@test.local', name: 'Reps', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Rep Scope Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) A[a.code] = a.id;
  const cust = (await createCustomer(ctx, { displayName: 'Acme' } as never)).id;
  const rep = (await createSalesRep(ctx, { name: 'Rita Rep', commissionRate: '0.10' })).id;
  await createInvoice(ctx, { customerId: cust, date: d('2026-03-05'), salesRepId: rep, taxRateId: null, lines: line('1000.00') } as never);
  // Cash sales and a return in March; a voided receipt and an April receipt are not in March.
  await createSalesReceipt(ctx, { customerId: cust, date: d('2026-03-10'), depositAccountId: A['1000'], taxRateId: null, lines: line('300.00') } as never);
  await createSalesReceipt(ctx, { customerId: cust, date: d('2026-03-12'), depositAccountId: A['1000'], taxRateId: null, lines: line('200.00') } as never);
  const voided = await createSalesReceipt(ctx, { customerId: cust, date: d('2026-03-14'), depositAccountId: A['1000'], taxRateId: null, lines: line('999.00') } as never);
  await voidSalesReceipt(ctx, (voided as { id: string }).id);
  await createSalesReceipt(ctx, { customerId: cust, date: d('2026-04-02'), depositAccountId: A['1000'], taxRateId: null, lines: line('50.00') } as never);
  await createCreditMemo(ctx, { customerId: cust, date: d('2026-03-20'), taxRateId: null, lines: line('150.00') } as never);
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('sales the commission report cannot count', () => {
  it('names the sales receipts and credit memos of the period, which carry no rep', async () => {
    const r = await commissionReport(ctx, { from: d('2026-03-01'), to: d('2026-03-31') });
    // The rep's commission is on the invoice alone: the return does not reduce it.
    expect(r.rows.map((x) => [x.name, x.salesTotal, x.commission])).toEqual([['Rita Rep', '1000.00', '100.00']]);
    expect(r.notCounted).toEqual({
      salesReceipts: { count: 2, total: '500.00' },
      creditMemos: { count: 1, total: '150.00' },
    });
  });

  it('with no invoice by a rep in the range it still says what was left out', async () => {
    const r = await commissionReport(ctx, { from: d('2026-04-01'), to: d('2026-04-30') });
    expect(r.rows).toEqual([]);
    expect(r.notCounted.salesReceipts).toEqual({ count: 1, total: '50.00' });
    expect(r.notCounted.creditMemos).toEqual({ count: 0, total: '0.00' });
  });

  it('both Sales by Rep reports say why receipts and credit memos are under "No sales rep"', async () => {
    for (const key of ['sales-by-rep-summary', 'sales-by-rep-detail']) {
      const r = await runStandardReport(ctx, key, { from: '2026-03-01', to: '2026-03-31', basis: 'accrual' });
      expect(r.notes?.join(' '), key).toContain("a return on a credit memo does not reduce a rep's sales or commission");
    }
  });
});
