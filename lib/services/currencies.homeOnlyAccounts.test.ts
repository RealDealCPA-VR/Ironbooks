/**
 * Gap fix B014 (F26-09): sales receipts and credit memo refunds have no currency or rate of their
 * own, so they refuse a foreign-currency bank account. The refusal used to say "for now" and gave
 * no way forward; it now says the document is in home currency and names the way that works (a
 * home-currency bank, then Transfer Funds with the rate). The last test follows that advice.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { eq } from 'drizzle-orm';
import path from 'node:path';
import fs from 'node:fs';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createAccount } from './accounts';
import { upsertCurrency, setBaseCurrency, setAccountCurrency } from './currencies';
import { createCustomer } from './customers';
import { createSalesReceipt, updateSalesReceipt } from './salesReceipts';
import { createCreditMemo, refundCreditMemo } from './creditMemos';
import { createTransfer } from './transfers';
import { accountRegister } from './journal';
import { withAccountCurrency } from './fxLedger';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B014-homeonly');
let db: DB;
let ctx: ServiceContext;
let userId: string;
let acct: Record<string, string> = {};
let seq = 0;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);

async function messageOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toMatchObject({ code: 'VALIDATION' });
    return (e as Error).message;
  }
  throw new Error('expected the save to be refused');
}

describe('home-currency documents on a foreign-currency bank (F26-09)', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b014@test.local', name: 'GF B014', passwordHash: 'x' }).returning();
    userId = u.id;
  });
  beforeEach(async () => {
    seq += 1;
    const company = await createCompany(db, { name: `GF B014 Co ${seq}`, ownerId: userId });
    ctx = { db, companyId: company.id, userId };
    acct = {};
    for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) if (r.code) acct[r.code] = r.id;
    await setBaseCurrency(ctx, { code: 'USD', name: 'US Dollar' });
    await upsertCurrency(ctx, { code: 'EUR', name: 'Euro', rateToBase: '1.20' });
    acct['1020'] = (await createAccount(ctx, { code: '1020', name: 'Euro Bank', type: 'asset' as never, subtype: 'checking' })).id;
    await setAccountCurrency(ctx, acct['1020'], 'EUR');
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('a sales receipt into a EUR bank is refused with the way that works, not "for now"', async () => {
    const c = await createCustomer(ctx, { displayName: `Walk-in ${seq}` } as never);
    const msg = await messageOf(
      createSalesReceipt(ctx, { customerId: c.id, date: d('2026-03-01'), depositAccountId: acct['1020'], lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }] } as never),
    );
    expect(msg).toContain('"Euro Bank" is a EUR account.');
    expect(msg).toContain('Sales receipts are recorded in your home currency (USD).');
    expect(msg).toContain('Transfer Funds');
    expect(msg).not.toContain('for now');

    // An edit that moves a saved receipt into the EUR bank gets the same answer.
    const sr = await createSalesReceipt(ctx, { customerId: c.id, date: d('2026-03-01'), depositAccountId: acct['1000'], lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }] } as never);
    const editMsg = await messageOf(
      updateSalesReceipt(ctx, (sr as { id: string }).id, { customerId: c.id, date: d('2026-03-01'), depositAccountId: acct['1020'], lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }] } as never),
    );
    expect(editMsg).toContain('Sales receipts are recorded in your home currency (USD).');
    expect(editMsg).not.toContain('for now');
  });

  it('a credit memo refund from a EUR bank is refused with the way that works, not "for now"', async () => {
    const c = await createCustomer(ctx, { displayName: `Refund customer ${seq}` } as never);
    const cm = await createCreditMemo(ctx, { customerId: c.id, date: d('2026-03-01'), lines: [{ accountId: acct['4000'], quantity: 1, rate: '50.00' }] } as never);
    const msg = await messageOf(refundCreditMemo(ctx, { creditMemoId: cm.id, bankAccountId: acct['1020'], amount: '50.00', date: d('2026-03-02') }));
    expect(msg).toContain('"Euro Bank" is a EUR account.');
    expect(msg).toContain('Credit memo refunds are recorded in your home currency (USD).');
    expect(msg).toContain('Pay this refund from a home-currency bank account.');
    expect(msg).not.toContain('for now');
    // The home bank the message points to takes it.
    await expect(refundCreditMemo(ctx, { creditMemoId: cm.id, bankAccountId: acct['1000'], amount: '50.00', date: d('2026-03-02') })).resolves.toBeTruthy();
  });

  it('the advice works: a receipt into the home bank, then Transfer Funds at the typed rate, lands EUR in the EUR bank', async () => {
    const c = await createCustomer(ctx, { displayName: `Walk-in ${seq}` } as never);
    await createSalesReceipt(ctx, { customerId: c.id, date: d('2026-03-01'), depositAccountId: acct['1000'], lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }] } as never);
    // USD 100 arrives as EUR 80 (the bank's rate that day, not the list rate of 1.20).
    await createTransfer(ctx, { date: d('2026-03-02'), fromAccountId: acct['1000'], toAccountId: acct['1020'], amount: '100.00', toAmount: '80.00' });
    const reg = await withAccountCurrency(ctx, await accountRegister(ctx, acct['1020']), {});
    expect(reg.foreignClosingBalance).toBe('80.00');
  });
});
