/**
 * Gap audit F04-03: an account 1250 that is an Other Current Asset under a name of its own was
 * taken for Retainage Receivable. On a chart converted from QuickBooks, 1250 "Prepaid Expenses"
 * then received the held part of every invoice with retainage, and the retainage report counted
 * its activity. Now such an account is the retainage account only when it is named for retainage
 * (Retainage, Retention, Holdbacks) or invoices have already held retainage in it (a retainage
 * account the person renamed after using it).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, journalEntries, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { createCustomer } from './customers';
import { createInvoice } from './invoices';
import { createManualEntry } from './journal';
import { retainageReport } from './retainage';
import { holdsRetainage, retainageAccountIdOf } from './retainageAccount';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B008-retainage');
let db: DB;
let userId: string;
let seq = 0;

async function newCo(name: string): Promise<ServiceContext> {
  const co = await createCompany(db, { name: `${name} ${++seq}`, ownerId: userId, seedCoa: true });
  return { db, companyId: co.id, userId };
}
const acct = async (ctx: ServiceContext, code: string) =>
  (await ctx.db.select().from(accounts).where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.code, code))))[0];
const entryCount = async (ctx: ServiceContext) =>
  (await ctx.db.select().from(journalEntries).where(eq(journalEntries.companyId, ctx.companyId))).length;

const invoiceWithRetainage = async (ctx: ServiceContext, customerId: string, rate: string) =>
  createInvoice(ctx, {
    customerId,
    date: new Date('2026-06-01'),
    lines: [{ accountId: (await acct(ctx, '4000')).id, quantity: 1, rate, taxable: false }],
    retainagePercent: 10,
  } as never);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b008-ret@test.local', name: 'GF B008', passwordHash: 'x' }).returning();
  userId = user.id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes the dir first. */
  }
});

describe('which account 1250 holds retainage', () => {
  it('an Other Current Asset under a name of its own is not the retainage account, unless used for it', () => {
    const prepaid = { code: '1250', name: 'Prepaid Expenses', subtype: 'other_current_asset' };
    expect(holdsRetainage(prepaid)).toBe(false);
    expect(holdsRetainage({ ...prepaid, subtype: 'other_asset' })).toBe(false);
    // Invoices already held retainage there: the person renamed their retainage account.
    expect(holdsRetainage(prepaid, true)).toBe(true);
    // What retainage is also called.
    expect(holdsRetainage({ code: '1250', name: 'Retention Receivable', subtype: 'other_current_asset' })).toBe(true);
    expect(holdsRetainage({ code: '1250', name: 'Contract Hold-backs', subtype: 'other_asset' })).toBe(true);
    // A payroll tax credit receivable is not retainage, though its name says "Retention".
    expect(holdsRetainage({ code: '1250', name: 'Employee Retention Credit Receivable', subtype: 'other_current_asset' })).toBe(false);
    // Never a bank or A/R account, whatever has been posted to it.
    expect(holdsRetainage({ code: '1250', name: 'Holdback Account', subtype: 'checking' }, true)).toBe(false);
    expect(holdsRetainage({ code: '1250', name: 'Accounts Receivable', subtype: 'accounts_receivable' }, true)).toBe(false);
  });

  it('a converted 1250 "Prepaid Expenses": an invoice holding retainage is refused, naming it, and posts nothing', async () => {
    const ctx = await newCo('Prepaid 1250');
    // The chart converted from QuickBooks: the starter Retainage Receivable moved off 1250.
    await ctx.db.execute(sql`UPDATE accounts SET code = '12509' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    await createAccount(ctx, { code: '1250', name: 'Prepaid Expenses', type: 'asset', subtype: 'other_current_asset' } as never);
    expect(await retainageAccountIdOf(ctx)).toBeNull();
    const c = (await createCustomer(ctx, { displayName: 'Prepaid Customer' })).id;
    const before = await entryCount(ctx);
    const err = await invoiceWithRetainage(ctx, c, '600.00').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/1250 is "Prepaid Expenses".*not a Retainage Receivable account/);
    expect((err as Error).message).toMatch(/put the word "Retainage" in its name/);
    expect(await entryCount(ctx)).toBe(before);
    expect(Number((await acct(ctx, '1250')).balance)).toBe(0);
  });

  it('a converted 1250 "Prepaid Expenses": its own activity is not retainage on the report', async () => {
    const ctx = await newCo('Prepaid Report');
    await ctx.db.execute(sql`UPDATE accounts SET code = '12509' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    const prepaid = await createAccount(ctx, { code: '1250', name: 'Prepaid Expenses', type: 'asset', subtype: 'other_current_asset' } as never);
    await createManualEntry(ctx, {
      date: new Date('2026-06-02'),
      description: 'Insurance paid ahead',
      lines: [
        { accountId: prepaid.id, debit: '1200.00' },
        { accountId: (await acct(ctx, '1000')).id, credit: '1200.00' },
      ],
    } as never);
    const report = await retainageReport(ctx);
    expect(report.accountBalance).toBe('0.00');
    expect(report.rows).toEqual([]);
  });

  it('the retainage account renamed after it was used keeps holding retainage', async () => {
    const ctx = await newCo('Renamed Retainage');
    const c = (await createCustomer(ctx, { displayName: 'Renamed Customer' })).id;
    await invoiceWithRetainage(ctx, c, '600.00');
    const ret = await acct(ctx, '1250');
    await ctx.db.execute(sql`UPDATE accounts SET name = 'Amounts Held by Owners' WHERE id = ${ret.id}`);
    expect(await retainageAccountIdOf(ctx)).toBe(ret.id);
    // A second invoice holds its retainage there too, and the report ties to the account.
    await invoiceWithRetainage(ctx, c, '400.00');
    const report = await retainageReport(ctx);
    expect(report.totalOpen).toBe('100.00');
    expect(report.accountBalance).toBe('100.00');
    expect(report.ties).toBe(true);
  });

  it('the starter Retainage Receivable renamed before any use is still refused, and says how to mark it', async () => {
    const ctx = await newCo('Renamed Unused');
    await ctx.db.execute(sql`UPDATE accounts SET name = 'Amounts Held by Owners' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    const c = (await createCustomer(ctx, { displayName: 'Unused Customer' })).id;
    await expect(invoiceWithRetainage(ctx, c, '600.00')).rejects.toThrow(/put the word "Retainage" in its name/);
    // Named so, it is the retainage account again.
    await ctx.db.execute(sql`UPDATE accounts SET name = 'Retainage Held by Owners' WHERE company_id = ${ctx.companyId} AND code = '1250'`);
    await invoiceWithRetainage(ctx, c, '600.00');
    expect((await retainageReport(ctx)).accountBalance).toBe('60.00');
  });
});
