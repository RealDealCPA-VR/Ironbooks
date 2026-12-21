/**
 * A pending (draft) invoice marked final is taxed at the rate in force THEN, and that is the rate
 * saved with it. postDraftInvoice used to post at the new rate but leave the rate saved with the
 * draft: the invoice showed tax at 7% and remembered 6%, so the next edit that kept the same tax
 * item quietly re-taxed it at 6% (updateInvoice keeps the saved rate, on purpose, so a later rate
 * change does not move an old invoice).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, invoices, taxRates, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice, postDraftInvoice, updateInvoice } from './invoices';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-invoice-pending-tax-rate');
let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'pending-tax@test.local', name: 'Pending Tax', passwordHash: 'x' }).returning();
  const company = await createCompany(db, { name: 'Pending Tax Co', ownerId: u.id });
  ctx = { db, companyId: company.id, userId: u.id };
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* Windows may hold a handle; the next run wipes it. */
  }
});

describe('pending invoice marked final after the tax rate changed', () => {
  it('saves the rate it was posted at, so a later edit keeps the same tax', async () => {
    const [tax] = await db.insert(taxRates).values({ companyId: ctx.companyId, name: 'State', rate: '0.060000' }).returning();
    const customer = await createCustomer(ctx, { displayName: 'Pending Buyer' } as never);
    const lines = [{ accountId: acct['4000'], description: 'Goods', quantity: 1, rate: '100.00', taxable: true }];
    const draft = await createInvoice(ctx, { customerId: customer.id, date: d('2026-03-01'), taxRateId: tax.id, status: 'draft', lines } as never);
    expect(draft.status).toBe('draft');

    // The rate goes up before the invoice is marked final.
    await db.update(taxRates).set({ rate: '0.070000' }).where(eq(taxRates.id, tax.id));
    const posted = await postDraftInvoice(ctx, draft.id);
    expect(posted.taxAmount).toBe('7.00');
    const [saved] = await db.select().from(invoices).where(eq(invoices.id, draft.id));
    expect(Number(saved.taxRateValue)).toBe(0.07);

    // Editing the memo with the same tax item must not re-tax it at the draft's 6%.
    const edited = await updateInvoice(ctx, draft.id, { customerId: customer.id, date: d('2026-03-01'), taxRateId: tax.id, memo: 'Thank you', lines } as never);
    expect(edited.taxAmount).toBe('7.00');
    expect(edited.total).toBe('107.00');
  });
});
