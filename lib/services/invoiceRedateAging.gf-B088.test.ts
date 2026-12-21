/**
 * PARITY.md follow-up from the P0 fix round: "Re-dating an invoice past its payment leaves aging
 * off." (gap audit 2026-12-20, F12-11).
 *
 * The payment credits A/R on its own date and the re-dated invoice charges A/R on its new, later
 * date, so between the two the customer's A/R is a credit. The as-of A/R aging must show that same
 * credit (customerCredits.homeAppliedToLaterInvoices treats an application to an invoice dated
 * after the cutoff as not applied yet), and from the new invoice date on the invoice is paid.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import { accounts, users } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice, updateInvoice } from './invoices';
import { receivePayment } from './payments';
import { trialBalance } from './reports';
import { arAging, arAgingDetail } from './reportsExtra';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B088-redate');
let db: DB;
let ctx: ServiceContext;
let userId: string;
let acct: Record<string, string> = {};
let seq = 0;
const d = (s: string) => new Date(`${s}T12:00:00.000Z`);
const FAR = d('2099-12-31');

/** GL balance (debit-positive) of an account code as of a date. */
async function gl(code: string, asOf?: Date): Promise<string> {
  const row = (await trialBalance(ctx, asOf)).rows.find((r) => r.code === code);
  return row ? Money.sub(row.debit, row.credit).toFixed(2) : '0.00';
}

async function detailTotal(asOf: Date): Promise<string> {
  const detail = await arAgingDetail(ctx, asOf);
  return detail.rows.reduce((s, r) => s.plus(Money.of(r.openBalance)), Money.zero()).toFixed(2);
}

describe('re-dating an invoice past its payment keeps the as-of A/R aging tied to A/R', () => {
  beforeAll(async () => {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    db = await getDb(TEST_DIR);
    const [u] = await db.insert(users).values({ email: 'gf-b088-redate@test.local', name: 'B088', passwordHash: 'x' }).returning();
    userId = u.id;
  });
  beforeEach(async () => {
    seq += 1;
    const company = await createCompany(db, { name: `B088 redate ${seq}`, ownerId: userId });
    ctx = { db, companyId: company.id, userId };
    acct = {};
    for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
  });
  afterAll(async () => {
    await closeDb(TEST_DIR);
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      /* Windows may hold a handle. */
    }
  });

  it('a fully paid invoice moved after its payment date: the payment is a credit until the new invoice date', async () => {
    const c = await createCustomer(ctx, { displayName: 'Redated customer' } as never);
    const inv = await createInvoice(ctx, {
      customerId: c.id,
      date: d('2026-03-01'),
      lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }],
    } as never);
    await receivePayment(ctx, {
      customerId: c.id,
      date: d('2026-03-10'),
      method: 'check',
      amount: '100.00',
      depositAccountId: acct['1000'],
      applications: [{ invoiceId: inv.id, amountApplied: '100.00' }],
    } as never);
    // Before the re-date, the invoice was open from 3/1 to 3/10.
    expect((await arAging(ctx, d('2026-03-05'))).totals.total).toBe('100.00');

    // Re-date the invoice to after its payment.
    await updateInvoice(ctx, inv.id, {
      customerId: c.id,
      date: d('2026-03-20'),
      lines: [{ accountId: acct['4000'], quantity: 1, rate: '100.00' }],
    } as never);

    // Before the payment: nothing (the invoice is not dated yet, no money received).
    expect(await gl('1200', d('2026-03-05'))).toBe('0.00');
    expect((await arAging(ctx, d('2026-03-05'))).totals.total).toBe('0.00');

    // Between the payment and the new invoice date A/R holds the payment as a credit, and so must
    // the aging (summary and detail).
    const between = d('2026-03-15');
    expect(await gl('1200', between)).toBe('-100.00');
    expect((await arAging(ctx, between)).totals.total).toBe('-100.00');
    expect(await detailTotal(between)).toBe('-100.00');

    // From the new invoice date on, the invoice is paid and nothing is open.
    expect(await gl('1200', d('2026-03-25'))).toBe('0.00');
    expect((await arAging(ctx, d('2026-03-25'))).totals.total).toBe('0.00');
    expect(await detailTotal(d('2026-03-25'))).toBe('0.00');
    expect((await arAging(ctx, FAR)).totals.total).toBe(await gl('1200'));
  });

  it('a partly paid invoice moved after its payment date: credit before the new date, the rest open after it', async () => {
    const c = await createCustomer(ctx, { displayName: 'Partly paid customer' } as never);
    const inv = await createInvoice(ctx, {
      customerId: c.id,
      date: d('2026-05-01'),
      lines: [{ accountId: acct['4000'], quantity: 1, rate: '250.00' }],
    } as never);
    await receivePayment(ctx, {
      customerId: c.id,
      date: d('2026-05-05'),
      method: 'check',
      amount: '100.00',
      depositAccountId: acct['1000'],
      applications: [{ invoiceId: inv.id, amountApplied: '100.00' }],
    } as never);

    await updateInvoice(ctx, inv.id, {
      customerId: c.id,
      date: d('2026-05-20'),
      lines: [{ accountId: acct['4000'], quantity: 1, rate: '250.00' }],
    } as never);

    const between = d('2026-05-10');
    expect(await gl('1200', between)).toBe('-100.00');
    expect((await arAging(ctx, between)).totals.total).toBe('-100.00');
    expect(await detailTotal(between)).toBe('-100.00');

    const after = d('2026-05-25');
    expect(await gl('1200', after)).toBe('150.00');
    expect((await arAging(ctx, after)).totals.total).toBe('150.00');
    expect(await detailTotal(after)).toBe('150.00');
  });
});
