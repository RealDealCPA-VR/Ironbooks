/**
 * Regression tests for A2a-2 (Condense Safety):
 * After Condense Data summarizes a closed period and clears `postedEntryId` on closed documents,
 * voiding or making ledger-changing edits to those condensed documents must be refused cleanly
 * (directing the user to post a correcting journal entry instead) — never leaving the ledger
 * unreversed, double-posting a new entry, reopening paid bills/deposits, or bypassing the
 * closing-date lock.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { and, eq } from 'drizzle-orm';
import { closeDb, getDb, type DB } from '@/lib/db';
import {
  accounts,
  auditLogs,
  billPayments,
  bills,
  companies,
  deposits,
  invoices,
  paymentsReceived,
  transfers,
  users,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { createCompany, setClosingDate } from './company';
import { createCustomer } from './customers';
import { createVendor } from './vendors';
import { createTransfer, updateTransfer, voidTransfer } from './transfers';
import { createBill, getBill, updateBill, voidBill } from './bills';
import { payBills, updateBillPayment, voidBillPayment } from './billPayments';
import { createInvoice } from './invoices';
import { createCreditMemo } from './creditMemos';
import { receivePayment, unapplyFromInvoice, updatePayment, voidPayment } from './payments';
import { createDeposit, listUndepositedPayments, updateDeposit, voidDeposit } from './deposits';
import { assertNotCondensed, condensePeriod, condensedBeforeDate, isCondensedDocument } from './condense';
import { trialBalance } from './reports';

const TEST_ROOT = path.resolve(process.cwd(), '.bookkeeper-data', `test-condense-safety-${process.pid}`);
const TEST_DIR = path.join(TEST_ROOT, 'data');
const D = (s: string) => new Date(`${s}T12:00:00.000Z`);

let db: DB;
let ctx: ServiceContext;
const acct: Record<string, string> = {};
let customerId: string;
let vendorId: string;
let transferId: string;
let billId: string;
let billPaymentId: string;
let invoiceId: string;
let paymentId: string;
let depositId: string;

beforeAll(async () => {
  fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  db = await getDb(TEST_DIR);
  const [user] = await db
    .insert(users)
    .values({ email: 'condense-safety@test.local', name: 'Safety Owner', passwordHash: 'x' })
    .returning();
  const company = await createCompany(db, { name: 'Condense Safety Co', ownerId: user.id });
  ctx = { db, companyId: company.id, userId: user.id };
  for (const a of await db.select().from(accounts).where(eq(accounts.companyId, ctx.companyId))) {
    acct[a.code] = a.id;
  }
  customerId = (await createCustomer(ctx, { displayName: 'Acme Buyer' })).id;
  vendorId = (await createVendor(ctx, { displayName: 'Supply Co' })).id;

  // Create second bank account for transfers if needed (1000 checking + 1010 savings/petty cash)
  const savingsCode = acct['1010'] ? '1010' : '1020';
  if (!acct[savingsCode]) {
    const [sav] = await db
      .insert(accounts)
      .values({
        companyId: ctx.companyId,
        code: '1010',
        name: 'Savings',
        type: 'asset',
        subtype: 'savings',
      })
      .returning();
    acct['1010'] = sav.id;
  }

  // 1. Transfer dated 2025-12-10
  const tr = await createTransfer(ctx, {
    date: D('2025-12-10'),
    fromAccountId: acct['1000'],
    toAccountId: acct['1010'] ?? acct['1020'],
    amount: '250.00',
    memo: 'Dec reserve transfer',
  });
  transferId = tr.id;

  // 2. Bill + Bill Payment dated 2025-12-12 (settled so Condense summarizes both)
  const bill = await createBill(ctx, {
    vendorId,
    billNumber: 'B-100',
    date: D('2025-12-11'),
    dueDate: D('2025-12-31'),
    lines: [{ accountId: acct['6000'] ?? acct['6100'] ?? Object.values(acct)[0], description: 'Office supplies', amount: '400.00' }],
  });
  billId = bill.id;
  const bp = await payBills(ctx, {
    vendorId,
    date: D('2025-12-12'),
    method: 'check',
    reference: '1001',
    paymentAccountId: acct['1000'],
    applications: [{ billId, amountApplied: '400.00' }],
  });
  billPaymentId = bp.id;

  // 3. Invoice + Payment (to Undeposited Funds) + Deposit dated 2025-12-15 (settled so Condense summarizes all)
  const inv = await createInvoice(ctx, {
    customerId,
    date: D('2025-12-13'),
    dueDate: D('2025-12-31'),
    lines: [{ accountId: acct['4000'], description: 'Consulting', quantity: 1, rate: '600.00', taxable: false }],
  });
  invoiceId = inv.id;
  const pay = await receivePayment(ctx, {
    customerId,
    date: D('2025-12-14'),
    method: 'check',
    reference: 'C-55',
    amount: '600.00',
    applications: [{ invoiceId, amountApplied: '600.00' }],
  });
  paymentId = pay.payment.id;
  const dep = await createDeposit(ctx, {
    date: D('2025-12-15'),
    depositAccountId: acct['1000'],
    paymentIds: [paymentId],
    memo: 'Dec bank run',
  });
  depositId = dep.id;

  // Close 2025 and condense everything before 2026-01-01
  await setClosingDate(ctx, { closingDate: '2025-12-31' } as never);
  await condensePeriod(ctx, { beforeDate: new Date('2026-01-01T00:00:00.000Z'), dataDir: TEST_DIR });
}, 180_000);

afterAll(async () => {
  await closeDb(TEST_DIR);
  fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('A2a-2: condensed documents refuse void and ledger-changing edits', () => {
  it('records condensedBeforeDate and detects condensed documents cleanly', async () => {
    expect(await condensedBeforeDate(ctx)).toBe('2026-01-01');
    const [tr] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    expect(tr.postedEntryId).toBeNull();
    expect(await isCondensedDocument(ctx, tr.date, tr.postedEntryId)).toBe(true);
    expect(await isCondensedDocument(ctx, D('2026-02-01'), null)).toBe(false);
    await expect(assertNotCondensed(ctx, tr.date, tr.postedEntryId, 'transfer', 'void')).rejects.toThrow(
      /Condense Data.*correcting journal entry/i,
    );
  });

  it('refuses voiding or editing a condensed transfer (even moving it to an open date)', async () => {
    const tbBefore = await trialBalance(ctx);
    await expect(voidTransfer(ctx, transferId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    await expect(
      updateTransfer(ctx, transferId, {
        date: D('2026-03-10'),
        fromAccountId: acct['1000'],
        toAccountId: acct['1010'] ?? acct['1020'],
        amount: '250.00',
        memo: 'Moved to March',
      }),
    ).rejects.toThrow(/Condense Data.*cannot be edited/i);

    const [tr] = await db.select().from(transfers).where(eq(transfers.id, transferId));
    expect(tr.voidedAt).toBeNull();
    expect(tr.postedEntryId).toBeNull();
    expect(await trialBalance(ctx)).toEqual(tbBefore);
  });

  it('refuses voiding or editing a condensed bill payment and bill (never reopens the bill)', async () => {
    const tbBefore = await trialBalance(ctx);
    await expect(voidBillPayment(ctx, billPaymentId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    await expect(
      updateBillPayment(ctx, billPaymentId, {
        vendorId,
        date: D('2026-03-10'),
        method: 'check',
        reference: '1001',
        paymentAccountId: acct['1000'],
        applications: [{ billId, amountApplied: '400.00' }],
      }),
    ).rejects.toThrow(/Condense Data.*cannot be edited/i);

    const [bp] = await db.select().from(billPayments).where(eq(billPayments.id, billPaymentId));
    expect(bp.voidedAt).toBeNull();
    const bill = await getBill(ctx, billId);
    expect(bill.status).toBe('paid');
    expect(bill.balanceDue).toBe('0.00');

    await expect(voidBill(ctx, billId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    await expect(
      updateBill(ctx, billId, {
        vendorId,
        billNumber: 'B-100',
        date: D('2026-03-10'),
        lines: [{ accountId: acct['6000'] ?? acct['6100'] ?? Object.values(acct)[0], description: 'Changed', amount: '400.00' }],
      }),
    ).rejects.toThrow(/Condense Data.*cannot be edited/i);

    expect(await trialBalance(ctx)).toEqual(tbBefore);
  });

  it('refuses voiding or editing a condensed deposit and payment (never returns payments to Undeposited Funds)', async () => {
    const tbBefore = await trialBalance(ctx);
    await expect(voidDeposit(ctx, depositId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    await expect(
      updateDeposit(ctx, depositId, {
        date: D('2026-03-10'),
        depositAccountId: acct['1000'],
        paymentIds: [paymentId],
        memo: 'Re-dated deposit',
      }),
    ).rejects.toThrow(/Condense Data.*cannot be edited/i);

    const [dep] = await db.select().from(deposits).where(eq(deposits.id, depositId));
    expect(dep.voidedAt).toBeNull();
    const undep = await listUndepositedPayments(ctx);
    expect(undep.some((p) => p.id === paymentId)).toBe(false);

    await expect(voidPayment(ctx, paymentId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    await expect(
      updatePayment(ctx, paymentId, {
        customerId,
        date: D('2026-03-10'),
        method: 'check',
        amount: '600.00',
        applications: [{ invoiceId, amountApplied: '600.00' }],
      }),
    ).rejects.toThrow(/Condense Data.*cannot be edited/i);
    await expect(unapplyFromInvoice(ctx, { paymentId, invoiceId })).rejects.toThrow(/Condense Data.*cannot be edited/i);

    const [pay] = await db.select().from(paymentsReceived).where(eq(paymentsReceived.id, paymentId));
    expect(pay.voidedAt).toBeNull();
    expect(await trialBalance(ctx)).toEqual(tbBefore);
  });

  it('still detects condensed cutoff via summary entries if settings and audit logs are absent (pre-fix condensed file)', async () => {
    const [co] = await db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
    const savedSettings = co.settings;
    // Strip condensedBeforeDate from settings and delete condense audit rows temporarily
    const withoutCutoff = { ...((savedSettings ?? {}) as Record<string, unknown>) };
    delete withoutCutoff.condensedBeforeDate;
    await db.update(companies).set({ settings: withoutCutoff }).where(eq(companies.id, ctx.companyId));
    const savedAudit = await db
      .select()
      .from(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'condense')));
    await db
      .delete(auditLogs)
      .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'condense')));
    try {
      expect(await condensedBeforeDate(ctx)).toBe('2026-01-01');
      await expect(voidTransfer(ctx, transferId)).rejects.toThrow(/Condense Data.*cannot be voided/i);
    } finally {
      await db.update(companies).set({ settings: savedSettings }).where(eq(companies.id, ctx.companyId));
      if (savedAudit.length) await db.insert(auditLogs).values(savedAudit);
    }
  });

  it('allows voiding a post-condense $0 credits-only payment (no false positive)', async () => {
    const inv2 = await createInvoice(ctx, {
      customerId,
      date: D('2026-02-01'),
      lines: [{ accountId: acct['4000'], description: 'Feb service', quantity: 1, rate: '100.00', taxable: false }],
    });
    const cm = await createCreditMemo(ctx, {
      customerId,
      date: D('2026-02-02'),
      lines: [{ accountId: acct['4000'], description: 'Credit', quantity: 1, rate: '100.00', taxable: false }],
    });
    const zeroPay = await receivePayment(ctx, {
      customerId,
      date: D('2026-02-03'),
      method: 'other',
      amount: '0.00',
      applications: [],
      credits: [{ creditMemoId: cm.id, invoiceId: inv2.id, amount: '100.00' }],
    });
    expect(zeroPay.payment.postedEntryId).toBeNull();
    const voided = await voidPayment(ctx, zeroPay.payment.id);
    expect(voided.voidedAt).not.toBeNull();
    const [invRow] = await db.select().from(invoices).where(eq(invoices.id, inv2.id));
    expect(invRow.balanceDue).toBe('100.00');
  });
});
