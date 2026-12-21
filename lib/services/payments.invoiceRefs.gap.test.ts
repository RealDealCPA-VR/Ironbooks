/**
 * Gap audit F12-05 / F36-07 (PARITY.md P2 follow-up "applyPayment error messages show the internal
 * invoice id, not the ref number"): Receive Payments and Apply (an unapplied payment, later) name
 * the invoice by the number people see on it ("Invoice #INV-2042"), never by its internal id.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import { accounts, invoices, users } from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany } from './company';
import { createCustomer } from './customers';
import { createInvoice, voidInvoice } from './invoices';
import { setBaseCurrency, upsertCurrency } from './currencies';
import { applyPayment, receivePayment } from './payments';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-gf-B005-invrefs');
const D = (s: string) => new Date(`${s}T12:00:00Z`);

let db: DB;
let c: ServiceContext;
const code: Record<string, string> = {};
let cust: string;
let other: string;

async function invoice(ref: string, amount: string, customerId = cust) {
  return createInvoice(c, {
    customerId,
    refNumber: ref,
    date: D('2026-05-01'),
    dueDate: D('2026-05-31'),
    lines: [{ accountId: code['4000'], description: 'Work', quantity: 1, rate: amount, taxable: false }],
    overrideCreditLimit: true,
  } as Parameters<typeof createInvoice>[1]);
}

/** A payment of `amount` for the customer, nothing applied (it all stays unapplied). */
async function overpayment(amount: string, customerId = cust) {
  return (
    await receivePayment(c, {
      customerId,
      date: D('2026-05-03'),
      method: 'check',
      amount,
      depositAccountId: code['1000'],
      applications: [],
    })
  ).payment;
}

/** The error a call throws, as its message. */
async function messageOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error('expected the call to be refused');
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db.insert(users).values({ email: 'gf-b005-refs@test.local', name: 'Refs', passwordHash: 'x' }).returning();
  const co = await createCompany(db, { name: 'Invoice Refs Co', ownerId: user.id });
  c = { db, companyId: co.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, c.companyId))) code[a.code] = a.id;
  await setBaseCurrency(c, { code: 'USD', name: 'US Dollar' });
  await upsertCurrency(c, { code: 'EUR', name: 'Euro', rateToBase: '1.100000' });
  cust = (await createCustomer(c, { displayName: 'Refs Customer' })).id;
  other = (await createCustomer(c, { displayName: 'Someone Else' })).id;
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

describe('payment messages name the invoice by its number', () => {
  it('Apply: more than the balance due names the invoice number, not its id', async () => {
    const inv = await invoice('INV-2042', '50.00');
    const p = await overpayment('80.00');
    const msg = await messageOf(applyPayment(c, { paymentId: p.id, applications: [{ invoiceId: inv.id, amountApplied: '50.01' }] }));
    expect(msg).toContain('for invoice #INV-2042 exceeds its balance due');
    expect(msg).not.toContain(inv.id);
  });

  it("Apply: another customer's invoice, a void invoice and another currency are named by number", async () => {
    const theirs = await invoice('INV-3001', '40.00', other);
    const p = await overpayment('60.00');
    let msg = await messageOf(applyPayment(c, { paymentId: p.id, applications: [{ invoiceId: theirs.id, amountApplied: '10.00' }] }));
    expect(msg).toBe("Invoice #INV-3001 does not belong to the payment's customer.");

    const voided = await invoice('INV-3002', '40.00');
    await voidInvoice(c, voided.id);
    msg = await messageOf(applyPayment(c, { paymentId: p.id, applications: [{ invoiceId: voided.id, amountApplied: '10.00' }] }));
    expect(msg).toBe('Invoice #INV-3002 is voided and cannot receive payments.');

    const euro = await invoice('INV-3003', '40.00');
    await db.update(invoices).set({ currency: 'EUR', exchangeRate: '1.10000000' }).where(eq(invoices.id, euro.id));
    msg = await messageOf(applyPayment(c, { paymentId: p.id, applications: [{ invoiceId: euro.id, amountApplied: '10.00' }] }));
    expect(msg).toBe('Invoice #INV-3003 currency (EUR) does not match payment currency (home).');

    const draft = await invoice('INV-3004', '40.00');
    await db.update(invoices).set({ status: 'draft' }).where(eq(invoices.id, draft.id));
    msg = await messageOf(applyPayment(c, { paymentId: p.id, applications: [{ invoiceId: draft.id, amountApplied: '10.00' }] }));
    expect(msg).toBe('Invoice #INV-3004 is still a draft. Post it before applying a payment to it.');
  });

  it("Receive Payments: another customer's invoice and a void invoice are named by number", async () => {
    const theirs = await invoice('INV-4001', '25.00', other);
    let msg = await messageOf(
      receivePayment(c, {
        customerId: cust,
        date: D('2026-05-04'),
        method: 'check',
        amount: '25.00',
        depositAccountId: code['1000'],
        applications: [{ invoiceId: theirs.id, amountApplied: '25.00' }],
      }),
    );
    expect(msg).toBe('Invoice #INV-4001 does not belong to the specified customer.');

    const voided = await invoice('INV-4002', '25.00');
    await voidInvoice(c, voided.id);
    msg = await messageOf(
      receivePayment(c, {
        customerId: cust,
        date: D('2026-05-04'),
        method: 'check',
        amount: '25.00',
        depositAccountId: code['1000'],
        applications: [{ invoiceId: voided.id, amountApplied: '25.00' }],
      }),
    );
    expect(msg).toBe('Invoice #INV-4002 is voided and cannot receive payments.');
  });
});
