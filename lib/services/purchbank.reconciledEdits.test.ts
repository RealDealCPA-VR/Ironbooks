/**
 * Reconciled transaction edit policy, in-place multi-account splits, and reconcile integrity.
 *
 * Strict accounting integrity policy:
 *  - Reconciled numbers (the reconciled bank/card account, reconciled amount, and transaction
 *    date) are UNCONDITIONALLY LOCKED until Undo Reconciliation is performed. Even passing
 *    `allowReconciledEdit: true` cannot bypass them.
 *  - Everything else MAY be edited freely — including changing the category/offset account(s)
 *    and splitting a reconciled check, deposit, or journal entry across as many accounts as
 *    desired, as long as the total matches the reconciled amount.
 *  - Reconciled check/deposit/transfer/JE offset edits rewrite ONLY the non-reconciled GL lines
 *    in place, preserving `postedEntryId` and the reconciled `journal_entry_lines.id`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { and, eq, like } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  accountantCopies,
  accounts,
  customers,
  journalEntries,
  journalEntryLines,
  reconciliationChanges,
  reconciliationItems,
  users,
  vendors,
} from '@/lib/db/schema';
import { ServiceError, type ServiceContext } from './_base';
import { createCompany } from './company';
import { createExpense, getExpense, updateExpense } from './expenses';
import { createBill } from './bills';
import { getBillPayment, payBills, updateBillPayment } from './billPayments';
import { createDeposit, getDeposit, updateDeposit } from './deposits';
import { createTransfer, getTransfer, updateTransfer } from './transfers';
import { createManualEntry, getEntry, updateEntry, voidEntry } from './journal';
import { createBankAccount } from './bankAccounts';
import { createAccount } from './accounts';
import { createSalesReceipt, getSalesReceipt, updateSalesReceipt } from './salesReceipts';
import { getPayment, receivePayment, updatePayment } from './payments';
import {
  addStatementAdjustments,
  completeReconciliation,
  getProgress,
  getReconcileInfo,
  getReconciliationReport,
  listClearable,
  reconciliationDiscrepancies,
  startReconciliation,
  toggleCleared,
  undoLastReconciliation,
} from './reconcile';
import { voidOrDeleteEntryTransaction } from './accountant/batchVoid';
import { trialBalance } from './reports';
import { COMPANY_BACKUP_TABLE_NAMES } from './backup';

let ctx: ServiceContext;
vi.mock('@/lib/context', () => ({ getServerContext: vi.fn(async () => ctx) }));
import { PATCH as expensePATCH } from '@/app/api/expenses/[id]/route';

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-purchbank-reconciled-edits');
let db: DB;
let userId: string;
let acct: Record<string, string> = {};
let seq = 0;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

async function refusal(p: Promise<unknown>): Promise<ServiceError> {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err, 'expected the call to be refused').toBeInstanceOf(ServiceError);
  return err as ServiceError;
}

/** Fund 1000 Checking with 5,000.00 on Mar 1. */
async function fund(accountId = acct['1000'], amount = '5000.00') {
  await createManualEntry(ctx, {
    date: d('2026-03-01'),
    description: 'Owner investment',
    lines: [
      { accountId, debit: amount },
      { accountId: acct['3000'], credit: amount },
    ],
  });
}

/** Reconcile `accountId` through Mar 31, clearing every line; returns the bank link and session id. */
async function reconcileAll(accountId: string, statementBalance: string) {
  const bank = await createBankAccount(ctx, { accountId, bankName: `Bank ${seq}`, accountNumber: `12345${seq}` });
  const recon = await startReconciliation(ctx, { bankAccountId: bank.id, statementDate: d('2026-03-31'), statementBalance });
  for (const l of await listClearable(ctx, bank.id, d('2026-03-31'), recon.id)) {
    await toggleCleared(ctx, recon.id, l.journalEntryLineId, true);
  }
  await completeReconciliation(ctx, recon.id);
  return { bank, reconId: recon.id };
}

async function writeCheck(amount: string, accountId = acct['6300']) {
  return createExpense(ctx, {
    payeeName: 'Landlord',
    date: d('2026-03-10'),
    method: 'check',
    reference: '101',
    paymentAccountId: acct['1000'],
    lines: [{ accountId, amount }],
  });
}

const checkInput = (amount: string, accountId = acct['6300'], extra: Record<string, unknown> = {}) => ({
  payeeName: 'Landlord',
  date: d('2026-03-10'),
  method: 'check' as const,
  reference: '101',
  paymentAccountId: acct['1000'],
  lines: [{ accountId, amount }],
  ...extra,
});

async function acctBalance(id: string): Promise<string> {
  const [row] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, id));
  return row.balance;
}

beforeAll(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  db = await getDb(TEST_DIR);
  const [u] = await db.insert(users).values({ email: 'purchbank-recon@test.local', name: 'PB', passwordHash: 'x' }).returning();
  userId = u.id;
});

beforeEach(async () => {
  seq += 1;
  const company = await createCompany(db, { name: `Purchbank reconciled ${seq}`, ownerId: userId });
  ctx = { db, companyId: company.id, userId };
  acct = {};
  for (const r of await db.select().from(accounts).where(eq(accounts.companyId, company.id))) acct[r.code] = r.id;
});

afterAll(async () => {
  await closeDb(TEST_DIR);
  try {
    fs.rmSync(TEST_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* best effort */
  }
});

describe('strict reconciled check locks & in-place multi-account splits', () => {
  it('unconditionally blocks changing the amount of a reconciled check (even with allowReconciledEdit: true)', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    const { bank } = await reconcileAll(acct['1000'], '4800.00');

    const err1 = await refusal(updateExpense(ctx, chk.id, checkInput('250.00')));
    expect(err1.code).toBe('CONFLICT');
    expect(err1.message).toMatch(/has been reconciled/i);
    expect(err1.message).toMatch(/undo the reconciliation first/i);
    expect((err1.details as { reconciledLocked?: boolean; reason?: string }).reconciledLocked).toBe(true);
    expect((err1.details as { reason?: string }).reason).toBe('amount');
    expect(err1.fixes).toBeUndefined();

    // Even allowReconciledEdit: true MUST NOT bypass the lock.
    const err2 = await refusal(updateExpense(ctx, chk.id, checkInput('250.00', acct['6300'], { allowReconciledEdit: true })));
    expect(err2.code).toBe('CONFLICT');
    expect((err2.details as { reconciledLocked?: boolean }).reconciledLocked).toBe(true);

    // Books and reconciliation stay completely intact.
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
    const rows = await db.select().from(reconciliationChanges).where(eq(reconciliationChanges.companyId, ctx.companyId));
    expect(rows).toHaveLength(0);
  });

  it('unconditionally blocks changing the date of a reconciled check', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    await reconcileAll(acct['1000'], '4800.00');

    const err = await refusal(
      updateExpense(ctx, chk.id, checkInput('200.00', acct['6300'], { date: d('2026-03-15'), allowReconciledEdit: true })),
    );
    expect(err.code).toBe('CONFLICT');
    expect(err.message).toMatch(/date is locked/i);
    expect(err.message).toMatch(/undo the reconciliation first/i);
    expect((err.details as { reconciledLocked?: boolean; reason?: string }).reason).toBe('date');
  });

  it('unconditionally blocks changing the reconciled payment bank account of a check', async () => {
    await fund();
    await fund(acct['1010'], '1000.00');
    const chk = await writeCheck('200.00');
    const { bank } = await reconcileAll(acct['1000'], '4800.00');

    const err = await refusal(
      updateExpense(ctx, chk.id, { ...checkInput('200.00', acct['6300'], { allowReconciledEdit: true }), paymentAccountId: acct['1010'] }),
    );
    expect(err.code).toBe('CONFLICT');
    expect((err.details as { reconciledLocked?: boolean; reason?: string }).reason).toBe('account');
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('allows changing the expense account in place, preserving entry ID and reconciled bank line ID', async () => {
    await fund();
    const chk = await writeCheck('200.00', acct['6300']);
    const { bank, reconId } = await reconcileAll(acct['1000'], '4800.00');

    const [beforeBankLine] = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, chk.postedEntryId!), eq(journalEntryLines.accountId, acct['1000'])));

    // Detail endpoint reports reconciliation status.
    const detail = await getExpense(ctx, chk.id);
    expect(detail.reconciled).toMatchObject({
      isReconciled: true,
      reconciliationId: reconId,
      statementDate: '2026-03-31',
      reconciledAmount: '200.00',
      glAccountId: acct['1000'],
    });

    const saved = await updateExpense(ctx, chk.id, checkInput('200.00', acct['6400'], { memo: 'Reclassified to Rent' }));
    // In-place rewrite: SAME journal entry ID, SAME reconciled bank line ID!
    expect(saved.postedEntryId).toBe(chk.postedEntryId);

    const [afterBankLine] = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, saved.postedEntryId!), eq(journalEntryLines.accountId, acct['1000'])));
    expect(afterBankLine.id).toBe(beforeBankLine.id);

    // Account balances updated accurately via DB triggers.
    expect(await acctBalance(acct['6300'])).toBe('0.00');
    expect(await acctBalance(acct['6400'])).toBe('200.00');
    expect(await acctBalance(acct['1000'])).toBe('4800.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);

    // Reconciliation remains spotless with zero discrepancies.
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
    expect(await reconciliationDiscrepancies(ctx, bank.id)).toHaveLength(0);
    const report = await getReconciliationReport(ctx, reconId);
    expect(report.clearedBalance).toBe('4800.00');
    expect(report.difference).toBe('0.00');
    expect(report.changes).toHaveLength(0);
  });

  it('allows splitting a reconciled check across 3+ accounts as long as total matches the reconciled amount', async () => {
    await fund();
    const chk = await writeCheck('200.00', acct['6300']);
    const { bank, reconId } = await reconcileAll(acct['1000'], '4800.00');

    const [beforeBankLine] = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, chk.postedEntryId!), eq(journalEntryLines.accountId, acct['1000'])));

    // Split $200.00 across 3 different expense accounts: $100 + $60 + $40 = $200.00.
    const saved = await updateExpense(ctx, chk.id, {
      payeeName: 'Landlord',
      date: d('2026-03-10'),
      method: 'check',
      reference: '101',
      paymentAccountId: acct['1000'],
      memo: 'Split across 3 accounts',
      lines: [
        { accountId: acct['6400'], amount: '100.00', description: 'Office space' },
        { accountId: acct['6200'], amount: '60.00', description: 'Supplies' },
        { accountId: acct['6300'], amount: '40.00', description: 'Utilities share' },
      ],
    });

    expect(saved.postedEntryId).toBe(chk.postedEntryId);
    const updatedDetail = await getExpense(ctx, chk.id);
    expect(updatedDetail.lines).toHaveLength(3);
    expect(updatedDetail.reconciled?.isReconciled).toBe(true);

    // Bank line stayed untouched and cleared in the original reconciliation.
    const [afterBankLine] = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(and(eq(journalEntryLines.journalEntryId, saved.postedEntryId!), eq(journalEntryLines.accountId, acct['1000'])));
    expect(afterBankLine.id).toBe(beforeBankLine.id);
    const [item] = await db.select().from(reconciliationItems).where(eq(reconciliationItems.journalEntryLineId, afterBankLine.id));
    expect(item?.reconciliationId).toBe(reconId);
    expect(item?.isCleared).toBe(true);

    // Balances match exact split amounts & trial balance holds.
    expect(await acctBalance(acct['6400'])).toBe('100.00');
    expect(await acctBalance(acct['6200'])).toBe('60.00');
    expect(await acctBalance(acct['6300'])).toBe('40.00');
    expect(await acctBalance(acct['1000'])).toBe('4800.00');
    expect((await trialBalance(ctx)).balanced).toBe(true);
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');

    // A split whose sum != $200.00 ($100 + $60 + $50 = $210) MUST be blocked!
    const mismatchErr = await refusal(
      updateExpense(ctx, chk.id, {
        payeeName: 'Landlord',
        date: d('2026-03-10'),
        method: 'check',
        reference: '101',
        paymentAccountId: acct['1000'],
        lines: [
          { accountId: acct['6400'], amount: '100.00' },
          { accountId: acct['6200'], amount: '60.00' },
          { accountId: acct['6300'], amount: '50.00' },
        ],
      }),
    );
    expect(mismatchErr.code).toBe('CONFLICT');
    expect((mismatchErr.details as { reconciledLocked?: boolean; reason?: string }).reason).toBe('amount');
  });

  it('unlocks amount and date edits after Undo Reconciliation is performed', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    const { bank } = await reconcileAll(acct['1000'], '4800.00');

    await refusal(updateExpense(ctx, chk.id, checkInput('250.00', acct['6300'], { date: d('2026-03-12') })));

    await undoLastReconciliation(ctx, bank.id);

    // No longer reconciled: detail reports null and amount + date edits succeed.
    expect((await getExpense(ctx, chk.id)).reconciled).toBeNull();
    const edited = await updateExpense(ctx, chk.id, checkInput('250.00', acct['6300'], { date: d('2026-03-12') }));
    expect(edited.total).toBe('250.00');
    expect(edited.date.toISOString().slice(0, 10)).toBe('2026-03-12');
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('PATCH /api/expenses/:id blocks reconciled amount/date changes (409 reconciledLocked) and allows splits (200)', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    await reconcileAll(acct['1000'], '4800.00');
    const patch = (body: Record<string, unknown>) =>
      expensePATCH(
        new Request(`http://localhost/api/expenses/${chk.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }) as never,
        { params: Promise.resolve({ id: chk.id }) },
      );

    // Amount change is refused 409 even with allowReconciledEdit: true.
    const amtBad = await patch({
      payeeName: 'Landlord',
      date: '2026-03-10',
      method: 'check',
      reference: '101',
      paymentAccountId: acct['1000'],
      lines: [{ accountId: acct['6300'], amount: '275.00' }],
      allowReconciledEdit: true,
    });
    expect(amtBad.status).toBe(409);
    const badBody = (await amtBad.json()) as { details?: { reconciledLocked?: boolean } };
    expect(badBody.details?.reconciledLocked).toBe(true);

    // Multi-account split matching $200.00 succeeds 200.
    const splitOk = await patch({
      payeeName: 'Landlord',
      date: '2026-03-10',
      method: 'check',
      reference: '101',
      paymentAccountId: acct['1000'],
      lines: [
        { accountId: acct['6400'], amount: '125.00' },
        { accountId: acct['6200'], amount: '75.00' },
      ],
    });
    expect(splitOk.status).toBe(200);
  });

  it("is refused in an Accountant's Copy (the change could not be sent back to the client)", async () => {
    await fund();
    const chk = await writeCheck('200.00');
    await reconcileAll(acct['1000'], '4800.00');
    await db.insert(accountantCopies).values({
      companyId: ctx.companyId,
      side: 'accountant',
      status: 'open',
      dividingDate: '2026-12-31',
      fileToken: `tok-${seq}`,
    });
    const err = await refusal(updateExpense(ctx, chk.id, checkInput('200.00', acct['6400'])));
    expect(err.code).toBe('FORBIDDEN');
    expect(err.message).toMatch(/Accountant's Copy/);
  });
});

describe('other reconciled transactions', () => {
  it('deposit: blocks amount & date changes; allows splitting/recategorizing extra lines in place', async () => {
    const dep = await createDeposit(ctx, {
      depositAccountId: acct['1000'],
      date: d('2026-03-05'),
      extraLines: [{ accountId: acct['3000'], amount: '300.00' }],
    });
    const { bank } = await reconcileAll(acct['1000'], '300.00');
    expect((await getDeposit(ctx, dep.id)).reconciled?.isReconciled).toBe(true);

    // Amount change blocked even with allowReconciledEdit: true.
    await refusal(
      updateDeposit(ctx, dep.id, {
        depositAccountId: acct['1000'],
        date: d('2026-03-05'),
        extraLines: [{ accountId: acct['3000'], amount: '330.00' }],
        allowReconciledEdit: true,
      }),
    );
    // Date change blocked.
    await refusal(
      updateDeposit(ctx, dep.id, {
        depositAccountId: acct['1000'],
        date: d('2026-03-09'),
        extraLines: [{ accountId: acct['3000'], amount: '300.00' }],
      }),
    );

    // Splitting extra lines to total $300.00 succeeds IN PLACE!
    const saved = await updateDeposit(ctx, dep.id, {
      depositAccountId: acct['1000'],
      date: d('2026-03-05'),
      extraLines: [
        { accountId: acct['4000'], amount: '200.00', description: 'Sales' },
        { accountId: acct['3000'], amount: '100.00', description: 'Contribution' },
      ],
    });
    expect(saved.postedEntryId).toBe(dep.postedEntryId);
    expect(await acctBalance(acct['4000'])).toBe('200.00');
    expect(await acctBalance(acct['3000'])).toBe('100.00');
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('transfer: blocks amount, date, and reconciled side; allows changing unreconciled side in place', async () => {
    await fund();
    const petty = await createAccount(ctx, { code: '1020', name: 'Petty Cash', type: 'asset' as never, subtype: 'checking' });
    const t = await createTransfer(ctx, { date: d('2026-03-07'), fromAccountId: acct['1000'], toAccountId: acct['1010'], amount: '100.00' });
    const { bank } = await reconcileAll(acct['1000'], '4900.00');
    expect((await getTransfer(ctx, t.id)).reconciled?.isReconciled).toBe(true);

    // Amount & date blocked.
    await refusal(updateTransfer(ctx, t.id, { date: d('2026-03-07'), fromAccountId: acct['1000'], toAccountId: acct['1010'], amount: '150.00', allowReconciledEdit: true }));
    await refusal(updateTransfer(ctx, t.id, { date: d('2026-03-08'), fromAccountId: acct['1000'], toAccountId: acct['1010'], amount: '100.00' }));

    // Changing the unreconciled destination account (Savings -> Petty Cash) succeeds IN PLACE!
    const saved = await updateTransfer(ctx, t.id, { date: d('2026-03-07'), fromAccountId: acct['1000'], toAccountId: petty.id, amount: '100.00' });
    expect(saved.postedEntryId).toBe(t.postedEntryId);
    expect(await acctBalance(acct['1010'])).toBe('0.00');
    expect(await acctBalance(petty.id)).toBe('100.00');
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('bill payment check: blocks amount & date changes; allows re-applying same total to other bills', async () => {
    await fund();
    const [v] = await db.insert(vendors).values({ companyId: ctx.companyId, displayName: `Supplier ${seq}` }).returning();
    const b1 = await createBill(ctx, { vendorId: v.id, date: d('2026-03-02'), lines: [{ accountId: acct['6300'], amount: '400.00' }] });
    const b2 = await createBill(ctx, { vendorId: v.id, date: d('2026-03-02'), lines: [{ accountId: acct['6300'], amount: '400.00' }] });
    const base = { vendorId: v.id, date: d('2026-03-12'), method: 'check' as const, reference: '2001', paymentAccountId: acct['1000'] };
    const pay = await payBills(ctx, { ...base, applications: [{ billId: b1.id, amountApplied: '300.00' }] });
    const { bank } = await reconcileAll(acct['1000'], '4700.00');
    expect((await getBillPayment(ctx, pay.id)).reconciled?.isReconciled).toBe(true);

    // Amount & date changes blocked unconditionally.
    await refusal(updateBillPayment(ctx, pay.id, { ...base, applications: [{ billId: b1.id, amountApplied: '400.00' }], allowReconciledEdit: true }));
    await refusal(updateBillPayment(ctx, pay.id, { ...base, date: d('2026-03-14'), applications: [{ billId: b1.id, amountApplied: '300.00' }] }));

    // Re-applying exact $300.00 to another bill on the same date succeeds with 0 discrepancies.
    await updateBillPayment(ctx, pay.id, { ...base, applications: [{ billId: b2.id, amountApplied: '300.00' }] });
    expect(await reconciliationDiscrepancies(ctx, bank.id)).toHaveLength(0);
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('General Journal entry: blocks reconciled line amount & date; allows splitting offset lines in place', async () => {
    const je = await createManualEntry(ctx, {
      date: d('2026-03-03'),
      description: 'Loan proceeds',
      lines: [
        { accountId: acct['1000'], debit: '1000.00' },
        { accountId: acct['3000'], credit: '1000.00' },
      ],
    });
    const { bank } = await reconcileAll(acct['1000'], '1000.00');
    expect((await getEntry(ctx, je.id)).reconciled?.isReconciled).toBe(true);

    // Amount & date blocked unconditionally.
    await refusal(
      updateEntry(ctx, je.id, {
        date: d('2026-03-03'),
        description: 'Loan proceeds',
        lines: [
          { accountId: acct['1000'], debit: '1200.00' },
          { accountId: acct['3000'], credit: '1200.00' },
        ],
        allowReconciledEdit: true,
      }),
    );
    await refusal(
      updateEntry(ctx, je.id, {
        date: d('2026-03-09'),
        description: 'Loan proceeds',
        lines: [
          { accountId: acct['1000'], debit: '1000.00' },
          { accountId: acct['3000'], credit: '1000.00' },
        ],
      }),
    );

    // Splitting credit side across 2 accounts totaling $1000 succeeds IN PLACE (same id!).
    const updated = await updateEntry(ctx, je.id, {
      date: d('2026-03-03'),
      description: 'Split proceeds',
      lines: [
        { accountId: acct['1000'], debit: '1000.00' },
        { accountId: acct['3000'], credit: '600.00' },
        { accountId: acct['4000'], credit: '400.00' },
      ],
    });
    expect(updated.id).toBe(je.id);
    expect(await acctBalance(acct['3000'])).toBe('600.00');
    expect(await acctBalance(acct['4000'])).toBe('400.00');
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('sales receipt deposited straight to bank: blocks amount & date; allows income recategorization', async () => {
    const input = (rate: number, accountId = acct['4000'], date = d('2026-03-04'), memo?: string) => ({
      date,
      depositAccountId: acct['1000'],
      memo,
      lines: [{ accountId, description: 'Counter sale', quantity: 1, rate }],
    });
    const sr = await createSalesReceipt(ctx, input(250));
    const { bank } = await reconcileAll(acct['1000'], '250.00');
    expect((await getSalesReceipt(ctx, sr.id)).reconciled?.isReconciled).toBe(true);

    // Memo + income account change for exact same total succeeds.
    const otherInc = await createAccount(ctx, { code: '4050', name: 'Service Income', type: 'revenue' as never, subtype: 'service_revenue' });
    await updateSalesReceipt(ctx, sr.id, input(250, otherInc.id, d('2026-03-04'), 'recategorized'));
    expect(await reconciliationDiscrepancies(ctx, bank.id)).toHaveLength(0);

    // Amount & date blocked unconditionally.
    await refusal(updateSalesReceipt(ctx, sr.id, { ...input(275), allowReconciledEdit: true } as never));
    await refusal(updateSalesReceipt(ctx, sr.id, input(250, otherInc.id, d('2026-03-09'))));
    expect((await getReconcileInfo(ctx, bank.id)).discrepancy).toBe('0.00');
  });

  it('customer payment deposited straight to bank: blocks amount & date; allows reference edit', async () => {
    const [c] = await db.insert(customers).values({ companyId: ctx.companyId, displayName: `Walk-in ${seq}` }).returning();
    const input = (amount: string, reference = 'CHK-1', date = d('2026-03-06')) => ({
      customerId: c.id,
      date,
      method: 'check' as const,
      reference,
      amount,
      depositAccountId: acct['1000'],
      applications: [],
    });
    const { payment: pay } = await receivePayment(ctx, input('120.00'));
    const { bank } = await reconcileAll(acct['1000'], '120.00');
    expect((await getPayment(ctx, pay.id)).reconciled?.isReconciled).toBe(true);

    await updatePayment(ctx, pay.id, input('120.00', 'CHK-2'));
    expect(await reconciliationDiscrepancies(ctx, bank.id)).toHaveLength(0);

    await refusal(updatePayment(ctx, pay.id, { ...input('100.00'), allowReconciledEdit: true } as never));
    await refusal(updatePayment(ctx, pay.id, input('120.00', 'CHK-2', d('2026-03-08'))));
  });
});

describe('reconciliation integrity fixes', () => {
  it('computeClearedBalance exposes historical discrepancies instead of masking them as $0.00', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    const { bank } = await reconcileAll(acct['1000'], '4800.00');

    // Simulate a legacy voided reconciled transaction directly in DB.
    await db
      .update(journalEntries)
      .set({ status: 'void', voidedAt: new Date() })
      .where(eq(journalEntries.id, chk.postedEntryId!));

    // Recomputed reconciled balance is now $5,000 (missing the -$200 check), vs stamped $4,800.
    const info = await getReconcileInfo(ctx, bank.id);
    expect(info.beginningBalance).toBe('4800.00');
    expect(info.recomputedBalance).toBe('5000.00');
    expect(info.discrepancy).toBe('-200.00');

    // Starting next reconciliation with statement balance $4,800 MUST surface the -$200 discrepancy!
    const next = await startReconciliation(ctx, {
      bankAccountId: bank.id,
      statementDate: d('2026-04-30'),
      statementBalance: '4800.00',
    });
    const prog = await getProgress(ctx, next.id);
    expect(prog.clearedBalance).toBe('5000.00');
    expect(prog.difference).toBe('-200.00');
    // Cannot silently finish while out of balance!
    await refusal(completeReconciliation(ctx, next.id));
  });

  it('reconciliation service charge & interest entries can be voided in register/journal while in progress, blocked once completed', async () => {
    await fund();
    const bank = await createBankAccount(ctx, { accountId: acct['1000'], bankName: `Bank ${seq}`, accountNumber: `999${seq}` });
    const recon = await startReconciliation(ctx, {
      bankAccountId: bank.id,
      statementDate: d('2026-03-31'),
      statementBalance: '4990.00',
    });
    await addStatementAdjustments(ctx, recon.id, {
      serviceCharge: { amount: '15.00', accountId: acct['6300'] },
      interestEarned: { amount: '5.00', accountId: acct['4000'] },
    });

    const adjEntries = await db
      .select()
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, ctx.companyId), like(journalEntries.sourceRef, `reconciliation:${recon.id}:%`)));
    const chargeEntry = adjEntries.find((e) => e.sourceRef?.endsWith(':charge'))!;
    const interestEntry = adjEntries.find((e) => e.sourceRef?.endsWith(':interest'))!;

    // Void the service charge via register Void (batchVoid) and interest via Journal screen (voidEntry)!
    const regVoid = await voidOrDeleteEntryTransaction(ctx, chargeEntry.id, 'void');
    expect(regVoid.ok).toBe(true);
    const jVoid = await voidEntry(ctx, interestEntry.id);
    expect(jVoid.status).toBe('void');

    // Now re-add the service charge (no longer blocked by duplicate!), clear funding, and complete.
    await addStatementAdjustments(ctx, recon.id, {
      serviceCharge: { amount: '10.00', accountId: acct['6300'] },
    });
    const lines = await listClearable(ctx, bank.id, d('2026-03-31'), recon.id);
    for (const l of lines) await toggleCleared(ctx, recon.id, l.journalEntryLineId, true);
    await completeReconciliation(ctx, recon.id);

    // Once completed, voiding the new service charge MUST be blocked until Undo Reconciliation.
    const [completedCharge] = await db
      .select()
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, ctx.companyId),
          eq(journalEntries.sourceRef, `reconciliation:${recon.id}:charge`),
          eq(journalEntries.status, 'posted'),
        ),
      );
    await refusal(voidEntry(ctx, completedCharge.id));
  });

  it('a voided reconciled transaction: Effect of Change is minus the reconciled amount', async () => {
    await fund();
    const chk = await writeCheck('200.00');
    const { bank } = await reconcileAll(acct['1000'], '4800.00');
    const [e] = await db.select().from(journalEntries).where(eq(journalEntries.id, chk.postedEntryId!));
    await db.update(journalEntries).set({ status: 'void', voidedAt: new Date() }).where(eq(journalEntries.id, e.id));
    const rows = await reconciliationDiscrepancies(ctx, bank.id);
    expect(rows[0]).toMatchObject({ changeType: 'void', reconciledAmount: '-200.00', newAmount: '0.00', amount: '200.00' });
  });

  it('Reconcile info for a linked loan: a liability (amounts with the liability sign), not a credit card', async () => {
    const loan = await createAccount(ctx, { code: '2610', name: 'Truck Loan', type: 'liability' as never, subtype: 'long_term_liability' });
    const bank = await createBankAccount(ctx, { accountId: loan.id, bankName: 'Lender', accountNumber: `L-${seq}` });
    const info = await getReconcileInfo(ctx, bank.id);
    expect(info).toMatchObject({ isLiability: true, isCreditCard: false, glType: 'liability' });
  });
});

describe('company file portability', () => {
  it('a per-company backup carries the reconciliation changes', () => {
    expect(COMPANY_BACKUP_TABLE_NAMES).toContain('reconciliation_changes');
  });
});
