/**
 * Gap audit F58-10: Budget vs. Actual and Budget Overview for a customer left out its jobs, while
 * the Customer:Job filter of every other report takes them in (QB: "Smith" takes in
 * "Smith:Kitchen"). Both sides now add up the customer and its jobs: the budget amounts entered
 * for each of them, and their income and job costs. A job alone is still that job.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { StdReport } from '@/lib/reports/types';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createInvoice } from './invoices';
import { createBill } from './bills';
import { createBudget, setBudgetLine } from './budgets';
import { runStandardReport } from './reportRegistry';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-budgets');
let db: DB;
let ctx: ServiceContext;
const A: Record<string, string> = {};
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b022-budgets@test.local', name: 'Budgets', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Budget Jobs Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) A[a.code] = a.id;
  ids.acme = (await createCustomer(ctx, { displayName: 'Acme' } as never)).id;
  ids.kitchen = (await createCustomer(ctx, { displayName: 'Kitchen', parentId: ids.acme } as never)).id;
  ids.beta = (await createCustomer(ctx, { displayName: 'Beta' } as never)).id;
  ids.vendor = (await createVendor(ctx, { displayName: 'Tile Supply' } as never)).id;
  const sale = (customerId: string, rate: string, day: string) =>
    createInvoice(ctx, { customerId, date: d(day), lines: [{ accountId: A['4000'], quantity: 1, rate, taxable: false }] } as never);
  await sale(ids.acme, '80.00', '2026-01-10');
  await sale(ids.kitchen, '40.00', '2026-01-12');
  await sale(ids.beta, '60.00', '2026-01-14');
  // A cost job-costed to the Kitchen job on the bill line.
  await createBill(ctx, { vendorId: ids.vendor, date: d('2026-01-15'), lines: [{ accountId: A['6000'], amount: '15.00', customerId: ids.kitchen }] } as never);

  ids.budget = (await createBudget(ctx, { name: 'By Customer:Job', fiscalYear: 2026 })).id;
  const line = (customerId: string, accountId: string, amount: string) => setBudgetLine(ctx, { budgetId: ids.budget, accountId, month: 1, amount, customerId });
  await line(ids.acme, A['4000'], '100.00');
  await line(ids.kitchen, A['4000'], '50.00');
  await line(ids.kitchen, A['6000'], '20.00');
  await line(ids.beta, A['4000'], '70.00');
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows may still hold the PGlite files briefly */
  }
});

const at = (r: StdReport, rowId: string, col: string) => Money.of(String(r.rows.find((x) => x.id === rowId)?.cells[col] ?? '0')).toFixed(2);
const bva = async (customerId?: string) => {
  const r = await runStandardReport(ctx, 'budget-vs-actual-report', { budgetId: ids.budget, ...(customerId ? { customerId } : {}) });
  return { actual: at(r, 'pl:net', 'total_act'), budget: at(r, 'pl:net', 'total_bud') };
};

describe('budget reports for a customer take in its jobs', () => {
  it('Budget vs. Actual for a customer: its own and its jobs’ budget against its own and its jobs’ actuals', async () => {
    // Actual: 80 + 40 income, less the 15 costed to the job. Budget: 100 + 50 income, less 20.
    expect(await bva(ids.acme)).toEqual({ actual: '105.00', budget: '130.00' });
  });

  it('Budget vs. Actual for a job is that job alone', async () => {
    expect(await bva(ids.kitchen)).toEqual({ actual: '25.00', budget: '30.00' });
  });

  it('another customer, and the whole company, are as before', async () => {
    expect(await bva(ids.beta)).toEqual({ actual: '60.00', budget: '70.00' });
    expect(await bva()).toEqual({ actual: '165.00', budget: '200.00' });
  });

  it('Budget Overview for a customer adds up its own and its jobs’ budget amounts', async () => {
    const ov = (customerId: string) => runStandardReport(ctx, 'budget-overview', { budgetId: ids.budget, customerId });
    expect(at(await ov(ids.acme), 'pl:net', 'total')).toBe('130.00');
    expect(at(await ov(ids.kitchen), 'pl:net', 'total')).toBe('30.00');
  });
});
