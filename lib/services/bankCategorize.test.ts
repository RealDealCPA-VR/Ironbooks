/**
 * Integration tests for the bank-categorize service.
 *
 * Boots a throwaway PGlite database, seeds a user + company + GL accounts +
 * a bank account + staged bank_transactions, then exercises:
 *   - listStaged (all / unmatched-only)
 *   - categorize  (money-in and money-out)
 *   - GL trial balance remains balanced after both postings
 *   - matched flag is set correctly
 *   - categorize rejects already-matched transactions
 *   - unmatch voids the entry and clears the flag
 *   - bulkApplyRules / categorizeSuggested batch flow
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import { eq, and, sql } from 'drizzle-orm';
import { getDb, closeDb, type DB } from '@/lib/db';
import {
  users,
  companies,
  accounts,
  bankAccounts,
  bankTransactions,
  deposits,
  expenses,
  expenseLines,
  journalEntryLines,
  transfers,
  vendors,
} from '@/lib/db/schema';
import type { ServiceContext } from './_base';
import { ServiceError } from './_base';
import { trialBalance } from './reports';
import { createRule } from './rules';
import { getExpense, updateExpense } from './expenses';
import { startReconciliation, toggleCleared, completeReconciliation } from './reconcile';
import { vendor1099Worksheet } from './statements';
import {
  listStaged,
  categorize,
  bulkApplyRules,
  categorizeSuggested,
  unmatch,
} from './bankCategorize';

// ---------------------------------------------------------------------------
// UNIQUE test directory
// ---------------------------------------------------------------------------

const TEST_DIR = path.resolve(process.cwd(), '.bookkeeper-data', 'test-bank-categorize');

let ctx: ServiceContext;
let db: DB;

// IDs populated during setup
let checkingGlId: string;   // 1000 — GL asset (bank GL)
let expenseId: string;      // 6000 — expense account
let revenueId: string;      // 4000 — income account
let bankAccountId: string;

let txnInId: string;        // staged: amount +500 (money IN)
let txnOutId: string;       // staged: amount -200 (money OUT)

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

describe('Bank categorize service', () => {
  beforeAll(async () => {
    db = await getDb(TEST_DIR);

    // Seed user + company.
    const [user] = await db
      .insert(users)
      .values({ email: 'categorize@test.local', name: 'Cat Tester', passwordHash: 'x' })
      .returning();
    const [company] = await db
      .insert(companies)
      .values({ name: 'Categorize Test Co', ownerId: user.id })
      .returning();
    ctx = { db, companyId: company.id, userId: user.id };

    // GL accounts
    const [checking] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' })
      .returning();
    checkingGlId = checking.id;

    const [revenue] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '4000', name: 'Sales Revenue', type: 'revenue', subtype: 'sales' })
      .returning();
    revenueId = revenue.id;

    const [expense] = await db
      .insert(accounts)
      .values({ companyId: company.id, code: '6000', name: 'Office Expense', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    expenseId = expense.id;

    // Equity account — needed so trial balance starts at zero.
    await db
      .insert(accounts)
      .values({ companyId: company.id, code: '3000', name: 'Owner Equity', type: 'equity', subtype: 'owners_equity' })
      .returning();

    // Bank account (links Checking GL to a real bank).
    const [ba] = await db
      .insert(bankAccounts)
      .values({
        companyId: company.id,
        accountId: checkingGlId,
        bankName: 'Test Bank',
        accountNumber: '****9999',
      })
      .returning();
    bankAccountId = ba.id;

    // Seed two staged transactions (unmatched).
    const [txnIn] = await db
      .insert(bankTransactions)
      .values({
        companyId: company.id,
        bankAccountId,
        date: new Date('2025-03-01'),
        description: 'Customer payment deposit',
        amount: '500.00',
        matched: false,
      })
      .returning();
    txnInId = txnIn.id;

    const [txnOut] = await db
      .insert(bankTransactions)
      .values({
        companyId: company.id,
        bankAccountId,
        date: new Date('2025-03-05'),
        description: 'Office supplies purchase',
        amount: '-200.00',
        matched: false,
      })
      .returning();
    txnOutId = txnOut.id;
  });

  afterAll(async () => {
    await closeDb(TEST_DIR);
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // listStaged
  // -------------------------------------------------------------------------

  it('listStaged returns both transactions (no filter)', async () => {
    const rows = await listStaged(ctx, bankAccountId);
    expect(rows).toHaveLength(2);
  });

  it('listStaged unmatchedOnly returns both unmatched transactions initially', async () => {
    const rows = await listStaged(ctx, bankAccountId, { unmatchedOnly: true });
    expect(rows).toHaveLength(2);
  });

  // -------------------------------------------------------------------------
  // categorize — money IN (+500)
  // -------------------------------------------------------------------------

  it('categorize posts money-IN: Dr Checking / Cr Revenue + marks matched', async () => {
    const { transaction, entry } = await categorize(ctx, {
      bankTransactionId: txnInId,
      accountId: revenueId,
      memo: 'Customer payment',
    });

    // matched flag set
    expect(transaction.matched).toBe(true);
    expect(transaction.matchedEntryId).toBe(entry.id);

    // entry was posted
    expect(entry.status).toBe('posted');

    // Check GL line directions: Checking (asset) debited, Revenue credited.
    const { journalEntryLines } = await import('@/lib/db/schema');
    const lines = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, entry.id));
    expect(lines).toHaveLength(2);

    const checkingLine = lines.find((l) => l.accountId === checkingGlId);
    const revenueLine  = lines.find((l) => l.accountId === revenueId);
    expect(checkingLine?.debit).toBe('500.00');
    expect(checkingLine?.credit).toBeNull();
    expect(revenueLine?.credit).toBe('500.00');
    expect(revenueLine?.debit).toBeNull();

    // Trial balance must be balanced after posting.
    const tb = await trialBalance(ctx);
    expect(Math.abs(parseFloat(tb.totalDebit) - parseFloat(tb.totalCredit))).toBeLessThan(0.005);
  });

  // -------------------------------------------------------------------------
  // categorize — money OUT (-200)
  // -------------------------------------------------------------------------

  it('categorize posts money-OUT: Dr Expense / Cr Checking + marks matched', async () => {
    const { transaction, entry } = await categorize(ctx, {
      bankTransactionId: txnOutId,
      accountId: expenseId,
      payee: 'Office Depot',
    });

    expect(transaction.matched).toBe(true);
    expect(transaction.payee).toBe('Office Depot');

    const { journalEntryLines } = await import('@/lib/db/schema');
    const lines = await db
      .select()
      .from(journalEntryLines)
      .where(eq(journalEntryLines.journalEntryId, entry.id));

    const expLine  = lines.find((l) => l.accountId === expenseId);
    const bankLine = lines.find((l) => l.accountId === checkingGlId);
    // abs(−200) = 200 debit to expense, credit to bank
    expect(expLine?.debit).toBe('200.00');
    expect(expLine?.credit).toBeNull();
    expect(bankLine?.credit).toBe('200.00');
    expect(bankLine?.debit).toBeNull();

    // Trial balance remains balanced after both postings.
    const tb = await trialBalance(ctx);
    expect(Math.abs(parseFloat(tb.totalDebit) - parseFloat(tb.totalCredit))).toBeLessThan(0.005);
  });

  // -------------------------------------------------------------------------
  // listStaged — after both categorized
  // -------------------------------------------------------------------------

  it('listStaged unmatchedOnly returns 0 after both are matched', async () => {
    const rows = await listStaged(ctx, bankAccountId, { unmatchedOnly: true });
    expect(rows).toHaveLength(0);
  });

  it('listStaged without filter still returns both rows', async () => {
    const rows = await listStaged(ctx, bankAccountId);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.matched)).toBe(true);
  });

  // -------------------------------------------------------------------------
  // Conflict: re-categorize already-matched transaction
  // -------------------------------------------------------------------------

  it('categorize throws CONFLICT when transaction already matched', async () => {
    await expect(
      categorize(ctx, { bankTransactionId: txnInId, accountId: revenueId }),
    ).rejects.toSatisfy(
      (e: unknown) => e instanceof ServiceError && e.code === 'CONFLICT',
    );
  });

  // -------------------------------------------------------------------------
  // unmatch — undo the money-IN categorization
  // -------------------------------------------------------------------------

  it('unmatch voids the GL entry and clears matched flag', async () => {
    // Capture the matchedEntryId BEFORE unmatching so we can verify it was voided.
    const [beforeUnmatch] = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, txnInId));
    const entryIdToVoid = beforeUnmatch.matchedEntryId!;
    expect(entryIdToVoid).toBeTruthy();

    const updated = await unmatch(ctx, txnInId);
    expect(updated.matched).toBe(false);
    expect(updated.matchedEntryId).toBeNull();

    // The previously matched GL entry should now be void.
    const { journalEntries } = await import('@/lib/db/schema');
    const [voidedEntry] = await db
      .select()
      .from(journalEntries)
      .where(eq(journalEntries.id, entryIdToVoid));
    expect(voidedEntry?.status).toBe('void');

    // Confirm the staging row itself is cleared.
    const [txnRow] = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, txnInId));
    expect(txnRow.matched).toBe(false);
    expect(txnRow.matchedEntryId).toBeNull();
  });

  it('unmatch throws CONFLICT when transaction is not matched', async () => {
    // txnInId was just unmatched above — should throw.
    await expect(unmatch(ctx, txnInId)).rejects.toSatisfy(
      (e: unknown) => e instanceof ServiceError && e.code === 'CONFLICT',
    );
  });

  // -------------------------------------------------------------------------
  // bulkApplyRules + categorizeSuggested
  // -------------------------------------------------------------------------

  it('bulkApplyRules sets suggestedAccountId via rule, then categorizeSuggested posts it', async () => {
    // Re-seed a fresh unmatched transaction and a rule that matches it.
    const [txnExtra] = await db
      .insert(bankTransactions)
      .values({
        companyId: ctx.companyId,
        bankAccountId,
        date: new Date('2025-03-10'),
        description: 'amazon prime',
        amount: '-14.99',
        matched: false,
      })
      .returning();

    // Create a rule: description contains "amazon" → expense account.
    await createRule(ctx, {
      name: 'Amazon → Expense',
      matchField: 'description',
      matchOperator: 'contains',
      matchValue: 'amazon',
      setAccountId: expenseId,
      priority: 5,
    });

    // Apply rules — should update suggestedAccountId on our new txn.
    const updatedCount = await bulkApplyRules(ctx, bankAccountId);
    expect(updatedCount).toBeGreaterThanOrEqual(1);

    const [suggested] = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, txnExtra.id));
    expect(suggested.suggestedAccountId).toBe(expenseId);
    expect(suggested.matched).toBe(false);

    // categorizeSuggested should post it.
    const posted = await categorizeSuggested(ctx, bankAccountId);
    expect(posted).toBeGreaterThanOrEqual(1);

    const [now] = await db
      .select()
      .from(bankTransactions)
      .where(eq(bankTransactions.id, txnExtra.id));
    expect(now.matched).toBe(true);
    expect(now.matchedEntryId).toBeTruthy();

    // Trial balance still balanced.
    const tb = await trialBalance(ctx);
    expect(Math.abs(parseFloat(tb.totalDebit) - parseFloat(tb.totalCredit))).toBeLessThan(0.005);
  });

  // -------------------------------------------------------------------------
  // A line excluded in another window while this one was categorizing it
  // -------------------------------------------------------------------------

  it('a line excluded between the read and the write is not categorized as well', async () => {
    const [line] = await db
      .insert(bankTransactions)
      .values({ companyId: ctx.companyId, bankAccountId, date: new Date('2025-04-01'), description: 'Personal charge', amount: '-75.00', matched: false })
      .returning();
    // The other window's Exclude lands after categorize has read the line (open) and just before
    // it marks it matched. It runs on the same connection, so it is part of what the write sees.
    let excludedMeanwhile = false;
    const racing = new Proxy(db as object, {
      get(target, prop) {
        const real = target as unknown as DB;
        if (prop !== 'transaction') {
          const value = Reflect.get(target, prop);
          return typeof value === 'function' ? value.bind(target) : value;
        }
        return (fn: (tx: DB) => Promise<unknown>) =>
          real.transaction(async (tx) => {
            const inner = tx as unknown as DB;
            const txProxy = new Proxy(inner as object, {
              get(t, p) {
                if (p === 'update') {
                  return (table: never) => {
                    if ((table as unknown) !== bankTransactions) return inner.update(table);
                    return {
                      set: (patch: never) => ({
                        where: (cond: never) => ({
                          returning: async () => {
                            if (!excludedMeanwhile) {
                              excludedMeanwhile = true;
                              await inner.update(bankTransactions).set({ excluded: true }).where(eq(bankTransactions.id, line.id));
                            }
                            return inner.update(table).set(patch).where(cond).returning();
                          },
                        }),
                      }),
                    };
                  };
                }
                const value = Reflect.get(t, p);
                return typeof value === 'function' ? value.bind(t) : value;
              },
            });
            return fn(txProxy as unknown as DB);
          });
      },
    });
    const err = await categorize({ ...ctx, db: racing as unknown as DB }, { bankTransactionId: line.id, accountId: expenseId }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(excludedMeanwhile).toBe(true);
    // Refused, and nothing of it stays: it used to succeed and leave the line excluded AND posted.
    expect(err).toBeInstanceOf(ServiceError);
    expect((err as ServiceError).code).toBe('CONFLICT');
    expect((err as ServiceError).message).toMatch(/excluded/i);
    const [after] = await db.select().from(bankTransactions).where(eq(bankTransactions.id, line.id));
    expect(after.matched).toBe(false);
    expect(after.matchedEntryId).toBeNull();
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });

  it('a rule does not post on its own to an account that was made inactive', async () => {
    const [streaming] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '6400', name: 'Streaming', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    const [line] = await db
      .insert(bankTransactions)
      .values({ companyId: ctx.companyId, bankAccountId, date: new Date('2025-05-02'), description: 'netflix.com', amount: '-15.49', matched: false })
      .returning();
    await createRule(ctx, { name: 'Netflix', matchField: 'description', matchOperator: 'contains', matchValue: 'netflix', setAccountId: streaming.id, priority: 4 });
    await bulkApplyRules(ctx, bankAccountId);
    const read = async () => (await db.select().from(bankTransactions).where(eq(bankTransactions.id, line.id)))[0];
    expect((await read()).suggestedAccountId).toBe(streaming.id);

    // The account is made inactive: the rule's line waits in review, suggestion kept.
    await db.update(accounts).set({ isActive: false }).where(eq(accounts.id, streaming.id));
    await categorizeSuggested(ctx, bankAccountId);
    expect((await read()).matched).toBe(false);
    expect((await read()).suggestedAccountId).toBe(streaming.id);

    // Active again: it posts.
    await db.update(accounts).set({ isActive: true }).where(eq(accounts.id, streaming.id));
    await categorizeSuggested(ctx, bankAccountId);
    expect((await read()).matched).toBe(true);
  });

  // -------------------------------------------------------------------------
  // First-class real documents created by Bank Review "Add"
  // -------------------------------------------------------------------------

  it('creates real expenses, deposits, transfers, splits, vendor links, and supports post-reconcile split edits + unmatch voiding', async () => {
    const [savings] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '1010', name: 'Savings', type: 'asset', subtype: 'savings' })
      .returning();
    const [cardGl] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '2100', name: 'Corporate Card', type: 'liability', subtype: 'credit_card' })
      .returning();
    const [travel] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '6500', name: 'Travel', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    const [meals] = await db
      .insert(accounts)
      .values({ companyId: ctx.companyId, code: '6510', name: 'Meals', type: 'expense', subtype: 'operating_expenses' })
      .returning();
    const [cardFeed] = await db
      .insert(bankAccounts)
      .values({ companyId: ctx.companyId, accountId: cardGl.id, bankName: 'Visa Corp', accountNumber: '****2222' })
      .returning();
    const [contractor] = await db
      .insert(vendors)
      .values({ companyId: ctx.companyId, displayName: 'Acme Contractor LLC', is1099: true, taxId: '99-9999999' })
      .returning();

    const stage = async (feedId: string, date: string, amount: string, description: string) =>
      (
        await db
          .insert(bankTransactions)
          .values({ companyId: ctx.companyId, bankAccountId: feedId, date: new Date(`${date}T00:00:00Z`), amount, description, matched: false })
          .returning()
      )[0];

    // 1. Bank OUT with explicit vendorId -> real expenses row linked to vendor & counted on 1099-NEC.
    const tVendor = await stage(bankAccountId, '2025-06-05', '-650.00', 'ACH ACME CONTRACTOR');
    const rVendor = await categorize(ctx, {
      bankTransactionId: tVendor.id,
      accountId: expenseId,
      vendorId: contractor.id,
      memo: 'June consulting',
    });
    expect(rVendor.document.kind).toBe('expense');
    expect(rVendor.entry.sourceRef).toBe(`expense:${rVendor.document.id}`);
    const [expRow] = await db.select().from(expenses).where(eq(expenses.id, rVendor.document.id));
    expect(expRow.vendorId).toBe(contractor.id);
    expect(expRow.method).toBe('cash');
    expect(expRow.total).toBe('650.00');
    const ws = await vendor1099Worksheet(ctx, { year: 2025 });
    expect(ws.rows.find((r) => r.vendorId === contractor.id)?.nec1).toBe('650.00');

    // 2. Bank IN -> real deposits row; unmatch voids the deposit & GL entry cleanly.
    const tDep = await stage(bankAccountId, '2025-06-06', '425.00', 'STRIPE PAYOUT');
    const rDep = await categorize(ctx, { bankTransactionId: tDep.id, accountId: revenueId });
    expect(rDep.document.kind).toBe('deposit');
    expect(rDep.entry.sourceRef).toBe(`deposit:${rDep.document.id}`);
    const [depRow] = await db.select().from(deposits).where(eq(deposits.id, rDep.document.id));
    expect(depRow.total).toBe('425.00');
    await unmatch(ctx, tDep.id);
    const [depAfter] = await db.select().from(deposits).where(eq(deposits.id, rDep.document.id));
    expect(depAfter.voidedAt).not.toBeNull();

    // 3. Bank -> Savings -> real transfers row; unmatch voids the transfer cleanly.
    const tXfer = await stage(bankAccountId, '2025-06-07', '-300.00', 'TRANSFER TO SAVINGS');
    const rXfer = await categorize(ctx, { bankTransactionId: tXfer.id, accountId: savings.id });
    expect(rXfer.document.kind).toBe('transfer');
    expect(rXfer.entry.sourceRef).toBe(`transfer:${rXfer.document.id}`);
    const [trRow] = await db.select().from(transfers).where(eq(transfers.id, rXfer.document.id));
    expect(trRow.fromAccountId).toBe(checkingGlId);
    expect(trRow.toAccountId).toBe(savings.id);
    await unmatch(ctx, tXfer.id);
    const [trAfter] = await db.select().from(transfers).where(eq(transfers.id, rXfer.document.id));
    expect(trAfter.voidedAt).not.toBeNull();

    // 4. Credit card charge (-85) & credit card credit (+20) -> real CC expenses!
    const tCcCharge = await stage(cardFeed.id, '2025-06-08', '-85.00', 'AIRLINE FEE');
    const rCcCharge = await categorize(ctx, { bankTransactionId: tCcCharge.id, accountId: travel.id });
    expect(rCcCharge.document.kind).toBe('expense');
    const [ccExp] = await db.select().from(expenses).where(eq(expenses.id, rCcCharge.document.id));
    expect(ccExp.method).toBe('credit_card');
    expect(ccExp.total).toBe('85.00');

    const tCcCredit = await stage(cardFeed.id, '2025-06-09', '20.00', 'AIRLINE REFUND');
    const rCcCredit = await categorize(ctx, { bankTransactionId: tCcCredit.id, accountId: travel.id });
    expect(rCcCredit.document.kind).toBe('expense');
    const [ccCred] = await db.select().from(expenses).where(eq(expenses.id, rCcCredit.document.id));
    expect(ccCred.method).toBe('credit_card');
    expect(ccCred.total).toBe('-20.00');

    // 5. Manual exact-amount splitLines (rejects wrong total; succeeds when sum matches)
    const tSplit = await stage(cardFeed.id, '2025-06-10', '-100.00', 'HOTEL + DINNER');
    await expect(
      categorize(ctx, {
        bankTransactionId: tSplit.id,
        splitLines: [
          { accountId: travel.id, amount: '60.00' },
          { accountId: meals.id, amount: '30.00' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'VALIDATION' });

    const rSplit = await categorize(ctx, {
      bankTransactionId: tSplit.id,
      splitLines: [
        { accountId: travel.id, amount: '60.00', memo: 'Room' },
        { accountId: meals.id, amount: '40.00', memo: 'Dinner' },
      ],
    });
    expect(rSplit.document.kind).toBe('expense');
    const splitExpLines = await db.select().from(expenseLines).where(eq(expenseLines.expenseId, rSplit.document.id));
    expect(splitExpLines).toHaveLength(2);

    // 6. Reconcile the card, then recategorize/split the Bank-Review-added expense in place!
    // Card balance: +85 (charge) - 20 (credit) + 100 (split) = 165.00 liability.
    const recon = await startReconciliation(ctx, {
      bankAccountId: cardFeed.id,
      statementDate: new Date('2025-06-30T00:00:00Z'),
      statementBalance: '165.00',
    });
    const cardLines = await db
      .select({ id: journalEntryLines.id })
      .from(journalEntryLines)
      .where(eq(journalEntryLines.accountId, cardGl.id));
    for (const cl of cardLines) {
      await toggleCleared(ctx, recon.id, cl.id, true);
    }
    await completeReconciliation(ctx, recon.id);

    const detail = await getExpense(ctx, rSplit.document.id);
    expect(detail.reconciled?.isReconciled).toBe(true);
    // Reconciled Bank-Review expense can be re-split across accounts in place while date & total stay locked!
    const edited = await updateExpense(ctx, rSplit.document.id, {
      payeeName: detail.payeeName,
      date: new Date(detail.date),
      method: 'credit_card',
      paymentAccountId: cardGl.id,
      lines: [
        { accountId: travel.id, amount: '50.00' },
        { accountId: meals.id, amount: '30.00' },
        { accountId: expenseId, amount: '20.00' },
      ],
    });
    expect(edited.postedEntryId).toBe(rSplit.entry.id);
    expect((await trialBalance(ctx)).balanced).toBe(true);
  });
});
