/**
 * Gap audit F56-02: the one-line summary at the top of a report re-ran the report with the class
 * (and, on sales, customer / item) only. On a Profit & Loss or Balance Sheet filtered to a
 * customer, an account, a memo… (and a Balance Sheet by class, a Sales by Customer by customer
 * type or job) the sentence stated the whole company's figure. Each window now keeps the filters
 * its report honours, so the sentence states what the report shows.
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
import { createClass } from './dimensions';
import { createInvoice } from './invoices';
import { createExpense } from './expenses';
import { createType } from './typeLists';
import { runStandardReport } from './reportRegistry';
import { reportSummary } from './reportSummary';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B022-summary');
let db: DB;
let ctx: ServiceContext;
const code: Record<string, string> = {};
const ids: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const RANGE = { from: '2026-03-01', to: '2026-03-31', basis: 'accrual' };

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b022-summary@test.local', name: 'Summary', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Summary Filters Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) code[r.code] = r.id;
  ids.east = (await createClass(ctx, { name: 'East' })).id;
  ids.retail = (await createType(ctx, 'customer', { name: 'Retail' })).id;
  ids.acme = (await createCustomer(ctx, { displayName: 'Acme', customerTypeId: ids.retail } as never)).id;
  ids.kitchen = (await createCustomer(ctx, { displayName: 'Kitchen', parentId: ids.acme } as never)).id;
  ids.beta = (await createCustomer(ctx, { displayName: 'Beta' } as never)).id;
  ids.consult = (await createItem(ctx, { name: 'Consulting', type: 'service', incomeAccountId: code['4000'] } as never)).id;
  const sale = (customerId: string, rate: string, day: string, classId?: string) =>
    createInvoice(ctx, { customerId, date: d(day), lines: [{ itemId: ids.consult, quantity: 1, rate, taxable: false, ...(classId ? { classId } : {}) }] } as never);
  // February (the previous period) and March.
  await sale(ids.acme, '40.00', '2026-02-10');
  await sale(ids.beta, '400.00', '2026-02-11');
  await sale(ids.acme, '100.00', '2026-03-05', ids.east);
  await sale(ids.kitchen, '30.00', '2026-03-06');
  await sale(ids.beta, '200.00', '2026-03-07');
  await createExpense(ctx, { payeeName: 'Office Depot', date: d('2026-03-10'), method: 'check', reference: '501', paymentAccountId: code['1000'], lines: [{ accountId: code['6000'], amount: '25.00', classId: ids.east }] } as never);
}, 240_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  } catch {
    /* Windows may still hold the PGlite files briefly */
  }
});

const cell = async (key: string, params: Record<string, string>, rowId: string, col: string) => {
  const r = await runStandardReport(ctx, key, params);
  const v = r.rows.find((x) => x.id === rowId)?.cells[col];
  return Money.of(String(v ?? '0')).toFixed(2);
};
const stated = async (key: string, params: Record<string, string>) => Money.of((await reportSummary(ctx, key, params)).facts.current.value).toFixed(2);

describe('the report summary keeps the filters the report ran with', () => {
  it('Profit & Loss filtered to a customer: the Net income stated is the report’s, not the company’s', async () => {
    const p = { ...RANGE, customerId: ids.acme };
    const shown = await cell('profit-loss', p, 'pl:net', 'total');
    // Acme and its job Kitchen: 100 + 30.
    expect(shown).toBe('130.00');
    expect(await stated('profit-loss', p)).toBe(shown);
    // The previous period is filtered the same way (Acme's 40 in February, not the company's 440).
    const s = await reportSummary(ctx, 'profit-loss', p);
    expect(Money.of(s.facts.priorPeriod.value).toFixed(2)).toBe('40.00');
    // Unfiltered it is the whole company.
    expect(await stated('profit-loss', RANGE)).toBe(await cell('profit-loss', RANGE, 'pl:net', 'total'));
    expect(await stated('profit-loss', RANGE)).toBe('305.00');
  });

  it('Profit & Loss filtered to an account: the stated figure is the report’s', async () => {
    const p = { ...RANGE, accountId: code['6000'] };
    const shown = await cell('profit-loss', p, 'pl:net', 'total');
    expect(shown).toBe('-25.00');
    expect(await stated('profit-loss', p)).toBe(shown);
  });

  it('Balance Sheet by class and by customer: Equity stated is the report’s', async () => {
    const asOf = { asOf: '2026-03-31', basis: 'accrual' };
    const filters: Array<Record<string, string>> = [{ classId: ids.east }, { customerId: ids.beta }];
    for (const f of filters) {
      const p: Record<string, string> = { ...asOf, ...f };
      const shown = await cell('balance-sheet', p, 'bs:equity:total', 'total');
      expect(await stated('balance-sheet', p), JSON.stringify(f)).toBe(shown);
      expect(shown, JSON.stringify(f)).not.toBe(await cell('balance-sheet', asOf, 'bs:equity:total', 'total'));
    }
  });

  it('Sales by Customer Summary by customer type or one job: Total sales stated is the report’s', async () => {
    for (const [f, want] of [
      [{ customerTypeId: ids.retail }, '130.00'],
      [{ customerJobId: ids.kitchen }, '30.00'],
    ] as const) {
      const p = { ...RANGE, ...f };
      const shown = await cell('sales-by-customer-summary', p, 'sbc:grand', 'amount');
      expect(shown, JSON.stringify(f)).toBe(want);
      expect(await stated('sales-by-customer-summary', p), JSON.stringify(f)).toBe(shown);
    }
  });

  it('Sales by Item Summary for one job: Total sales stated is the report’s', async () => {
    const p = { ...RANGE, customerJobId: ids.kitchen };
    const shown = await cell('sales-by-item-summary', p, 'sbi:grand', 'amount');
    expect(shown).toBe('30.00');
    expect(await stated('sales-by-item-summary', p)).toBe(shown);
  });

  it('P&L by Class ignores the filters as its report does', async () => {
    const p = { ...RANGE, customerId: ids.acme };
    // The report spreads every class into columns, whatever the Customer filter.
    expect(await stated('pl-by-class', p)).toBe(await stated('pl-by-class', RANGE));
  });
});
