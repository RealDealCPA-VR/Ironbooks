/**
 * Bank Reconciliation service.
 *
 * The reconciliation workflow follows the standard accounting practice:
 *   1. startReconciliation  — open a session against a bank statement.
 *   2. listClearable        — show un-cleared GL lines for the bank account.
 *   3. toggleCleared        — mark / un-mark individual lines as cleared.
 *   4. getProgress          — compare cleared balance to statement balance.
 *   5. completeReconciliation — finalize when the difference is 0.00 (lib/reconcileRules.ts).
 *
 * No journal entries are created by reconciliation itself; it is purely a
 * matching / confirmation step.  The GL lines being reconciled were already
 * posted by other services (invoices, expenses, transfers, etc.).
 */
import { assertReconciliationDateOpen } from './accountantCopy/guard';
import { and, desc, eq, gte, inArray, isNull, like, lt, ne, notExists, or, sql } from 'drizzle-orm';
import { onOrBeforeDay } from './journal';
import {
  accounts,
  bankAccounts,
  journalEntries,
  journalEntryLines,
  reconciliationChanges,
  reconciliationItems,
  reconciliations,
} from '@/lib/db/schema';
import { MAX_LEDGER_AMOUNT, Money, toAmountString } from '@/lib/money';
import { canFinishReconciliation } from '@/lib/reconcileRules';
import { MAX_DATE_YEAR, MIN_DATE_YEAR, parseDateInput } from '@/lib/validation/helpers';
import { todayISO } from '@/lib/dates';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { postJournalEntry } from './posting';
import { accountNumberFor, maskForContext, requirePermission } from './access';
import { payCreditCard } from './liabilityPayments';
import { accountCreditSql, accountDebitSql, foreignCurrencyOfAccount, nz } from './fxLedger';
import { currencyRate, toHome } from './exchangeRates';
import { foreignCode, homeCode } from './fxLines';
import { carriedLineIds } from './reconciledEdits';

// ---------------------------------------------------------------------------
// Input / output types
// ---------------------------------------------------------------------------

export interface StartReconciliationInput {
  bankAccountId: string;
  /** A Date, or the day as typed (YYYY-MM-DD; an impossible day is refused). */
  statementDate: Date | string;
  /** The ending balance shown on the bank statement (positive = asset balance). */
  statementBalance: string | number;
}

export interface ClearableLine {
  journalEntryLineId: string;
  journalEntryId: string;
  date: Date;
  description: string;
  /** Check number / reference of the entry (QB's Chk # column). */
  reference?: string | null;
  /**
   * Debit (money in) / credit (money out) in the ACCOUNT's currency — for a foreign-currency
   * account that is the amount on the statement (p1 fx), not the home value.
   */
  debit: string | null;
  credit: string | null;
  memo: string | null;
  isCleared: boolean;
  /** Home-currency debit / credit (same as debit / credit for a home-currency account). */
  homeDebit?: string | null;
  homeCredit?: string | null;
}

export interface ReconciliationProgress {
  reconciliationId: string;
  statementBalance: string;
  /** Sum of natural-side amounts for all lines currently marked cleared. */
  clearedBalance: string;
  /** statementBalance − clearedBalance.  Should be 0.00 to complete. */
  difference: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * A typed statement amount as a 2dp string, or VALIDATION with a plain message (a non-number used
 * to escape as MoneyParseError → HTTP 500, and "NaN" / "Infinity" reached the database).
 */
function statementAmount(value: unknown, label: string): string {
  if (typeof value !== 'string' && typeof value !== 'number') throw validation(`${label} must be a number.`);
  let d: ReturnType<typeof Money.of>;
  try {
    d = Money.of(value);
  } catch {
    throw validation(`${label} must be a number.`);
  }
  if (!d.isFinite()) throw validation(`${label} must be a number.`);
  if (Money.round2(d).abs().greaterThan(MAX_LEDGER_AMOUNT)) throw validation(`${label} is too large.`);
  return toAmountString(d);
}

/**
 * A statement / payment date that is a real calendar day. Typed dates arrive as text and are read
 * with parseDateInput: `new Date('2026-02-30')` silently rolled an impossible day over to March 2
 * (the reconciliation then ran against the wrong statement date); an unparseable one used to fail
 * in the database driver (HTTP 500).
 */
function statementDay(value: unknown, label = 'Statement date'): Date {
  const d = value instanceof Date ? value : typeof value === 'string' ? parseDateInput(value) : null;
  if (!d || isNaN(d.getTime())) throw validation(`${label} is not a valid date.`);
  const year = d.getUTCFullYear();
  if (year < MIN_DATE_YEAR || year > MAX_DATE_YEAR) throw validation(`${label} is not a valid date.`);
  return d;
}

/** Load a reconciliation row, enforcing company scope. */
async function loadReconciliation(ctx: ServiceContext, reconciliationId: string) {
  // reconciliations does not carry companyId directly — scope via bankAccounts.
  const [row] = await ctx.db
    .select({
      id: reconciliations.id,
      bankAccountId: reconciliations.bankAccountId,
      statementDate: reconciliations.statementDate,
      statementBalance: reconciliations.statementBalance,
      reconciledBalance: reconciliations.reconciledBalance,
      status: reconciliations.status,
      createdBy: reconciliations.createdBy,
      createdAt: reconciliations.createdAt,
      completedAt: reconciliations.completedAt,
      // also pull the GL account id and companyId for scope check
      companyId: bankAccounts.companyId,
      glAccountId: bankAccounts.accountId,
    })
    .from(reconciliations)
    .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
    .where(eq(reconciliations.id, reconciliationId));

  if (!row) throw notFound('Reconciliation');
  if (row.companyId !== ctx.companyId) throw notFound('Reconciliation');
  return row;
}

/** Compute the sum of cleared line amounts (natural balance direction for the bank account's GL type). */
async function computeClearedBalance(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<ReturnType<typeof Money.zero>> {
  // Seed with the opening (prior-reconciled) balance. The bank-reconciliation identity is
  //   openingBalance + clearedMovementsThisPeriod = statementEndingBalance,
  // so the cleared total must include the carried-forward balance, not just this period's
  // movements. lastReconciledBalance is null/absent for a first reconciliation (opening 0).
  // The join to accounts pulls the GL type so liability (credit-card) accounts can be
  // accumulated on their natural side (credit − debit) instead of the asset side.
  let cleared = Money.zero();
  let glType: string | null = null;
  let foreign = false;
  const [recon] = await ctx.db
    .select({
      bankAccountId: reconciliations.bankAccountId,
      opening: bankAccounts.lastReconciledBalance,
      glType: accounts.type,
      glAccountId: accounts.id,
    })
    .from(reconciliations)
    .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(eq(reconciliations.id, reconciliationId));
  if (recon) {
    glType = recon.glType;
    // p1 fx: a foreign-currency account reconciles in its own currency.
    foreign = !!(await foreignCurrencyOfAccount(ctx, recon.glAccountId));
    // Recompute opening from completed reconciliations' posted cleared lines whenever this account
    // has prior completed reconciliations so historical discrepancies (e.g. a legacy voided line)
    // cannot be masked as a $0.00 difference by a stale cached lastReconciledBalance. Fall back to
    // bankAccounts.lastReconciledBalance only when no completed reconciliations exist yet (e.g. a
    // pre-conversion seed).
    const [priorCompleted] = await ctx.db
      .select({ id: reconciliations.id })
      .from(reconciliations)
      .where(
        and(
          eq(reconciliations.bankAccountId, recon.bankAccountId),
          eq(reconciliations.status, 'completed'),
          ne(reconciliations.id, reconciliationId),
        ),
      )
      .limit(1);
    if (priorCompleted) {
      const priorItems = await ctx.db
        .select({
          debit: accountDebitSql(foreign),
          credit: accountCreditSql(foreign),
        })
        .from(reconciliationItems)
        .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
        .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
        .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(reconciliations.bankAccountId, recon.bankAccountId),
            eq(reconciliations.status, 'completed'),
            ne(reconciliations.id, reconciliationId),
            eq(reconciliationItems.isCleared, true),
            eq(journalEntries.status, 'posted'),
          ),
        );
      const isLiab = glType === 'liability';
      for (const item of priorItems) {
        const d = Money.of(item.debit);
        const c = Money.of(item.credit);
        cleared = isLiab ? cleared.plus(c).minus(d) : cleared.plus(d).minus(c);
      }
    } else if (recon.opening != null) {
      cleared = Money.of(recon.opening);
    }
  }

  // Pull every cleared item for this reconciliation.
  const items = await ctx.db
    .select({
      debit: accountDebitSql(foreign),
      credit: accountCreditSql(foreign),
    })
    .from(reconciliationItems)
    .innerJoin(
      journalEntryLines,
      eq(reconciliationItems.journalEntryLineId, journalEntryLines.id),
    )
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(reconciliationItems.reconciliationId, reconciliationId),
        eq(reconciliationItems.isCleared, true),
        // A line cleared in this (in-progress) session whose entry was voided afterwards is no
        // longer in the account — it must not count toward the cleared balance (voidJournalEntry
        // only blocks voids of lines in COMPLETED reconciliations).
        eq(journalEntries.status, 'posted'),
      ),
    );

  // For a bank (asset) account the natural-side amount is debit − credit; for a
  // liability account (credit card) charges are CREDITS, so the natural side is
  // credit − debit. Both keep the cleared total in positive statement terms
  // (positive = balance held / amount owed), matching how users type the
  // statement ending balance.
  const isLiability = glType === 'liability';
  for (const item of items) {
    const d = Money.of(item.debit);
    const c = Money.of(item.credit);
    cleared = isLiability ? cleared.plus(c).minus(d) : cleared.plus(d).minus(c);
  }
  return cleared;
}

// ---------------------------------------------------------------------------
// Public service functions
// ---------------------------------------------------------------------------

/**
 * List all reconciliations for this company, joined to bankAccounts so the caller
 * gets bankName and accountNumber for display purposes. Most-recent first.
 */
export async function listReconciliations(ctx: ServiceContext) {
  const rows = await ctx.db
    .select({
      id: reconciliations.id,
      bankAccountId: reconciliations.bankAccountId,
      statementDate: reconciliations.statementDate,
      statementBalance: reconciliations.statementBalance,
      reconciledBalance: reconciliations.reconciledBalance,
      status: reconciliations.status,
      createdBy: reconciliations.createdBy,
      createdAt: reconciliations.createdAt,
      completedAt: reconciliations.completedAt,
      // The version (0101) a change made on top of this read can send back.
      updatedAt: reconciliations.updatedAt,
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
    })
    .from(reconciliations)
    .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
    .where(eq(bankAccounts.companyId, ctx.companyId))
    .orderBy(desc(reconciliations.createdAt));
  // Full account numbers only for roles with "view full bank / account numbers".
  return maskForContext(ctx, rows);
}

/**
 * Open a new reconciliation session for a bank account.
 * Throws CONFLICT if there is already an in-progress session for this bank account.
 */
export async function startReconciliation(
  ctx: ServiceContext,
  input: StartReconciliationInput,
): Promise<typeof reconciliations.$inferSelect> {
  // The one-session-per-account check runs in the same transaction as the insert, so two starts
  // at once cannot open two in-progress sessions.
  return inTransaction(ctx, (tx) => startReconciliationInTx(tx, input));
}

async function startReconciliationInTx(
  ctx: ServiceContext,
  input: StartReconciliationInput,
): Promise<typeof reconciliations.$inferSelect> {
  if (typeof input.bankAccountId !== 'string' || !input.bankAccountId.trim()) throw validation('bankAccountId is required.');
  if (!input.statementDate) throw validation('statementDate is required.');
  if (input.statementBalance == null) throw validation('statementBalance is required.');
  const statementDate = statementDay(input.statementDate);
  const statementBalance = statementAmount(input.statementBalance, 'The statement ending balance');

  // Verify the bank account belongs to this company.
  const [bankAcct] = await ctx.db
    .select()
    .from(bankAccounts)
    .where(
      and(
        eq(bankAccounts.id, input.bankAccountId),
        eq(bankAccounts.companyId, ctx.companyId),
      ),
    );
  if (!bankAcct) throw notFound('Bank account');
  await assertReconciliationDateOpen(ctx, statementDate); // Accountant's Copy (I1)
  // A statement before the last one reconciled (a mistyped year) moved the last-reconciled date
  // backwards and made Undo take the wrong session: statements are reconciled in order.
  if (bankAcct.lastReconciledDate && statementDate.getTime() < new Date(bankAcct.lastReconciledDate).getTime()) {
    const last = new Date(bankAcct.lastReconciledDate).toISOString().slice(0, 10);
    throw validation(`This account is reconciled through ${last}. The statement date must be on or after it (undo the later reconciliation first to redo an earlier one).`);
  }

  // Guard: only one in_progress reconciliation per bank account at a time.
  const [existing] = await ctx.db
    .select({ id: reconciliations.id })
    .from(reconciliations)
    .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
    .where(
      and(
        eq(reconciliations.bankAccountId, input.bankAccountId),
        eq(bankAccounts.companyId, ctx.companyId),
        eq(reconciliations.status, 'in_progress'),
      ),
    );
  if (existing) {
    throw new ServiceError(
      'CONFLICT',
      `Bank account already has an in-progress reconciliation (id: ${existing.id}).`,
    );
  }

  return inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .insert(reconciliations)
      .values({
        bankAccountId: input.bankAccountId,
        statementDate: statementDate,
        statementBalance: statementBalance,
        status: 'in_progress',
        createdBy: tx.userId ?? tx.agent?.onBehalfOf ?? '00000000-0000-0000-0000-000000000000',
        agentId: tx.agent?.id ?? null,
      })
      .returning();

    await writeAudit(tx, {
      action: 'create',
      entityType: 'reconciliation',
      entityId: row.id,
      newValues: {
        bankAccountId: input.bankAccountId,
        statementDate: statementDate,
        statementBalance: statementBalance,
      },
    });

    return row;
  });
}

/**
 * List all posted journal entry lines on the bank account's GL account that
 * occurred on or before `asOf` and have not yet been cleared in any *completed*
 * reconciliation. Lines cleared in the current in-progress session are included
 * (with isCleared = true) so the UI can show their current toggle state.
 *
 * @param reconciliationId  Optional: when provided, isCleared reflects the
 *                          current session's state.  Without it every line shows
 *                          isCleared = false.
 */
export async function listClearable(
  ctx: ServiceContext,
  bankAccountId: string,
  asOf: Date,
  reconciliationId?: string,
  opts: { includeAfterStatementDate?: boolean } = {},
): Promise<ClearableLine[]> {
  // Verify bank account belongs to this company.
  const [bankAcct] = await ctx.db
    .select({ accountId: bankAccounts.accountId, companyId: bankAccounts.companyId })
    .from(bankAccounts)
    .where(
      and(
        eq(bankAccounts.id, bankAccountId),
        eq(bankAccounts.companyId, ctx.companyId),
      ),
    );
  if (!bankAcct) throw notFound('Bank account');

  const glAccountId = bankAcct.accountId;
  const foreign = !!(await foreignCurrencyOfAccount(ctx, glAccountId));

  // Fetch the posted lines on the GL account up to asOf that are not yet permanently cleared
  // (a reconciliation_items row of a COMPLETED reconciliation exists for the line). The exclusion
  // runs in SQL: loading the account's whole history and then naming every line id in an IN
  // list failed outright past 65,535 lines (a bind-parameter limit) — a ten-year checking account
  // converted from QuickBooks — and read the entire history on every reconcile screen load.
  const rows = await ctx.db
    .select({
      journalEntryLineId: journalEntryLines.id,
      journalEntryId: journalEntryLines.journalEntryId,
      date: journalEntries.date,
      description: journalEntries.description,
      reference: journalEntries.reference,
      debit: accountDebitSql(foreign),
      credit: accountCreditSql(foreign),
      homeDebit: journalEntryLines.debit,
      homeCredit: journalEntryLines.credit,
      memo: journalEntryLines.memo,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntryLines.accountId, glAccountId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        // Whole statement day unless user unchecked "Hide transactions after statement date".
        ...(opts.includeAfterStatementDate ? [] : [onOrBeforeDay(asOf)]),
        notExists(
          ctx.db
            .select({ one: sql`1` })
            .from(reconciliationItems)
            .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
            .where(
              and(
                eq(reconciliationItems.journalEntryLineId, journalEntryLines.id),
                eq(reconciliationItems.isCleared, true),
                eq(reconciliations.status, 'completed'),
              ),
            ),
        ),
      ),
    )
    // In date order (then entry number), like QB's reconcile window and the printed statement.
    .orderBy(journalEntries.date, journalEntries.entryNumber);

  // If a reconciliationId is given, fetch the current session's cleared state.
  const clearedSet = new Set<string>();
  if (reconciliationId) {
    const sessionItems = await ctx.db
      .select({ lineId: reconciliationItems.journalEntryLineId })
      .from(reconciliationItems)
      .where(
        and(
          eq(reconciliationItems.reconciliationId, reconciliationId),
          eq(reconciliationItems.isCleared, true),
        ),
      );
    for (const si of sessionItems) clearedSet.add(si.lineId);
  }

  return rows
    // A Home Currency Adjustment line changes only the home value of a foreign account — it is
    // never on the bank's statement, so it is not offered for clearing (p1 fx).
    .filter((r) => !foreign || nz(r.debit) != null || nz(r.credit) != null)
    .map((r) => ({
      journalEntryLineId: r.journalEntryLineId,
      journalEntryId: r.journalEntryId,
      date: r.date,
      description: r.description,
      reference: r.reference,
      debit: foreign ? nz(r.debit) : r.debit,
      credit: foreign ? nz(r.credit) : r.credit,
      memo: r.memo,
      isCleared: clearedSet.has(r.journalEntryLineId),
      homeDebit: r.homeDebit,
      homeCredit: r.homeCredit,
    }));
}

/**
 * Mark or un-mark a journal entry line as cleared within a reconciliation session.
 * Uses an upsert so calling with isCleared=true twice is idempotent.
 */
export async function toggleCleared(
  ctx: ServiceContext,
  reconciliationId: string,
  journalEntryLineId: string,
  isCleared: boolean,
  opts: { allowAfterStatementDate?: boolean } = {},
): Promise<void> {
  // Check-then-insert in one transaction: two clicks at once must not insert two rows for the
  // same line (each would count toward the cleared balance).
  return inTransaction(ctx, async (tx) => {
    await toggleClearedInTx(tx, reconciliationId, journalEntryLineId, isCleared, opts);
    await touchReconciliationVersion(tx, reconciliationId);
  });
}

/**
 * A tick (or an auto-cleared adjustment) changes what the session holds without changing its own
 * row, so move its version (0101: the bka_version_reconciliations trigger moves updated_at on any
 * UPDATE that leaves it as it was). Otherwise a copy read before a person ticked items in the
 * Reconcile window, which sends no version, would still pass the version check of a later finish
 * or cancel (lib/services/concurrency.ts).
 */
async function touchReconciliationVersion(ctx: ServiceContext, reconciliationId: string): Promise<void> {
  await ctx.db
    .update(reconciliations)
    .set({ updatedAt: sql`${reconciliations.updatedAt}` })
    .where(eq(reconciliations.id, reconciliationId));
}

/**
 * Mark or un-mark many lines at once (QB's Mark All / Unmark All), with the same checks as one tick
 * each, in one transaction: a converted account's first reconciliation can list a thousand lines.
 */
export async function setClearedMany(
  ctx: ServiceContext,
  reconciliationId: string,
  journalEntryLineIds: string[],
  isCleared: boolean,
  opts: { allowAfterStatementDate?: boolean } = {},
): Promise<ReconciliationProgress> {
  if (!Array.isArray(journalEntryLineIds) || journalEntryLineIds.some((id) => typeof id !== 'string')) {
    throw validation('journalEntryLineIds must be a list of line ids.');
  }
  if (journalEntryLineIds.length > 20_000) throw validation('Too many lines at once (20,000 at most).');
  return inTransaction(ctx, async (tx) => {
    for (const id of new Set(journalEntryLineIds)) await toggleClearedInTx(tx, reconciliationId, id, isCleared, opts);
    await touchReconciliationVersion(tx, reconciliationId);
    return getProgress(tx, reconciliationId);
  });
}

async function toggleClearedInTx(
  ctx: ServiceContext,
  reconciliationId: string,
  journalEntryLineId: string,
  isCleared: boolean,
  opts: { allowAfterStatementDate?: boolean } = {},
): Promise<void> {
  const recon = await loadReconciliation(ctx, reconciliationId);
  if (recon.status !== 'in_progress') {
    throw validation('Cannot modify a reconciliation that is not in_progress.');
  }

  // Verify the journal entry line is on the correct bank GL account and
  // belongs to this company.
  const [line] = await ctx.db
    .select({
      id: journalEntryLines.id,
      accountId: journalEntryLines.accountId,
      companyId: journalEntries.companyId,
      date: journalEntries.date,
      status: journalEntries.status,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntryLines.id, journalEntryLineId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntryLines.accountId, recon.glAccountId),
      ),
    );
  if (!line) throw notFound('Journal entry line');

  if (isCleared) {
    // Only what listClearable offers can be ticked: a posted line, dated on or before the
    // statement date, not already reconciled. A line cleared in an earlier COMPLETED session is
    // already in the opening balance (lastReconciledBalance) — clearing it again would count it
    // twice and let the session "balance" against a wrong statement.
    if (line.status !== 'posted') throw validation('That transaction is void, so it cannot be cleared.');
    const nextDay = new Date(
      Date.UTC(recon.statementDate.getUTCFullYear(), recon.statementDate.getUTCMonth(), recon.statementDate.getUTCDate() + 1),
    );
    if (!opts.allowAfterStatementDate && line.date.getTime() >= nextDay.getTime()) {
      throw validation('That transaction is dated after the statement date, so it is not on this statement.');
    }
    const [done] = await ctx.db
      .select({ id: reconciliationItems.id })
      .from(reconciliationItems)
      .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
      .where(
        and(
          eq(reconciliationItems.journalEntryLineId, journalEntryLineId),
          eq(reconciliationItems.isCleared, true),
          eq(reconciliations.status, 'completed'),
        ),
      )
      .limit(1);
    if (done) {
      throw new ServiceError('CONFLICT', 'That transaction was already reconciled in an earlier reconciliation.');
    }
  }

  // Manual upsert: check for an existing row and INSERT or UPDATE accordingly.
  // We cannot use onConflictDoUpdate because reconciliation_items does not define
  // a named UNIQUE constraint in the Drizzle schema (schema.ts is read-only), and
  // PGlite rejects ON CONFLICT on ad-hoc column lists without an underlying index.
  const [existing] = await ctx.db
    .select({ id: reconciliationItems.id })
    .from(reconciliationItems)
    .where(
      and(
        eq(reconciliationItems.reconciliationId, reconciliationId),
        eq(reconciliationItems.journalEntryLineId, journalEntryLineId),
      ),
    );

  if (existing) {
    // Every row for the line (a file may still hold a duplicate written before this check ran
    // in a transaction), so the toggle never leaves a stale cleared copy behind.
    await ctx.db
      .update(reconciliationItems)
      .set({ isCleared, clearedDate: isCleared ? new Date() : null })
      .where(
        and(
          eq(reconciliationItems.reconciliationId, reconciliationId),
          eq(reconciliationItems.journalEntryLineId, journalEntryLineId),
        ),
      );
  } else {
    await ctx.db.insert(reconciliationItems).values({
      reconciliationId,
      journalEntryLineId,
      isCleared,
      clearedDate: isCleared ? new Date() : null,
    });
  }
}

/**
 * Return the current reconciliation progress: statement balance, cleared balance,
 * and the difference that must reach 0.00 to complete.
 */
export async function getProgress(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<ReconciliationProgress> {
  const recon = await loadReconciliation(ctx, reconciliationId);
  const clearedBalance = await computeClearedBalance(ctx, reconciliationId);
  const statementBalance = Money.of(recon.statementBalance);
  const difference = statementBalance.minus(clearedBalance);

  return {
    reconciliationId,
    statementBalance: toAmountString(statementBalance),
    clearedBalance: toAmountString(clearedBalance),
    difference: toAmountString(difference),
  };
}

/**
 * Cancel (abandon) an in-progress reconciliation session.
 *
 * Hard-deletes the session's reconciliation_items and the reconciliations row
 * itself, so the cleared toggles from this session are discarded and the bank
 * account can start a fresh session. Only in_progress sessions can be cancelled —
 * completed reconciliations are permanent.
 */
export async function cancelReconciliation(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<void> {
  // Status check + delete in one transaction: a cancel racing the completion must not delete a
  // session that was just completed.
  await inTransaction(ctx, (tx) => cancelReconciliationInTx(tx, reconciliationId));
}

async function cancelReconciliationInTx(ctx: ServiceContext, reconciliationId: string): Promise<void> {
  const recon = await loadReconciliation(ctx, reconciliationId);
  if (recon.status !== 'in_progress') {
    throw validation(`Only an in-progress reconciliation can be cancelled (status: ${recon.status}).`);
  }

  await inTransaction(ctx, async (tx) => {
    await tx.db
      .delete(reconciliationItems)
      .where(eq(reconciliationItems.reconciliationId, reconciliationId));
    await tx.db.delete(reconciliations).where(eq(reconciliations.id, reconciliationId));

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'reconciliation',
      entityId: reconciliationId,
      oldValues: {
        status: 'in_progress',
        bankAccountId: recon.bankAccountId,
        statementDate: recon.statementDate,
        statementBalance: recon.statementBalance,
      },
      newValues: { cancelled: true },
    });
  });
}

export interface UpdateStatementInput {
  statementBalance?: string | number;
  statementDate?: Date | string;
}

/**
 * Correct the statement balance and/or statement date of an in-progress
 * reconciliation (e.g. the user mistyped the ending balance when starting).
 */
export async function updateStatement(
  ctx: ServiceContext,
  reconciliationId: string,
  input: UpdateStatementInput,
): Promise<typeof reconciliations.$inferSelect> {
  if (input.statementBalance == null && !input.statementDate) {
    throw validation('Provide statementBalance and/or statementDate to update.');
  }
  const newBalance = input.statementBalance != null ? statementAmount(input.statementBalance, 'The statement ending balance') : null;
  const newDate = input.statementDate ? statementDay(input.statementDate) : null;

  // Status check, correction and un-clearing in one transaction (a correction racing the
  // completion sees the session's current state).
  return inTransaction(ctx, async (tx) => {
    const recon = await loadReconciliation(tx, reconciliationId);
    if (recon.status !== 'in_progress') {
      throw validation('Cannot modify a reconciliation that is not in_progress.');
    }
    await assertReconciliationDateOpen(tx, newDate ?? recon.statementDate); // Accountant's Copy (I1)
    if (newDate) {
      // The same order rule as starting one: never before the last statement reconciled.
      const [ba] = await tx.db.select({ last: bankAccounts.lastReconciledDate }).from(bankAccounts).where(eq(bankAccounts.id, recon.bankAccountId));
      if (ba?.last && newDate.getTime() < new Date(ba.last).getTime()) {
        throw validation(`This account is reconciled through ${new Date(ba.last).toISOString().slice(0, 10)}. The statement date must be on or after it.`);
      }
    }

    const [updated] = await tx.db
      .update(reconciliations)
      .set({
        ...(newBalance != null ? { statementBalance: newBalance } : {}),
        ...(newDate ? { statementDate: newDate } : {}),
      })
      .where(eq(reconciliations.id, reconciliationId))
      .returning();

    // A statement date moved EARLIER: lines cleared in this session that are dated after the new
    // date are not on that statement. They used to stay cleared — counted in the cleared balance
    // while hidden from the list (which only shows lines up to the statement date), so the
    // difference could not be explained or fixed. Un-clear them, as toggleCleared would refuse to
    // clear them now.
    let unclearedAfterDate = 0;
    if (newDate) {
      const nextDay = new Date(Date.UTC(newDate.getUTCFullYear(), newDate.getUTCMonth(), newDate.getUTCDate() + 1));
      const after = await tx.db
        .select({ id: reconciliationItems.id })
        .from(reconciliationItems)
        .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
        .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(reconciliationItems.reconciliationId, reconciliationId),
            eq(reconciliationItems.isCleared, true),
            gte(journalEntries.date, nextDay),
          ),
        );
      if (after.length) {
        await tx.db
          .update(reconciliationItems)
          .set({ isCleared: false, clearedDate: null })
          .where(inArray(reconciliationItems.id, after.map((r) => r.id)));
        unclearedAfterDate = after.length;
      }
    }

    await writeAudit(tx, {
      action: 'update',
      entityType: 'reconciliation',
      entityId: reconciliationId,
      oldValues: {
        statementBalance: recon.statementBalance,
        statementDate: recon.statementDate,
      },
      newValues: {
        statementBalance: updated.statementBalance,
        statementDate: updated.statementDate,
        ...(unclearedAfterDate ? { unclearedAfterDate } : {}),
      },
    });

    return updated;
  });
}

/**
 * Finalize the reconciliation.
 *
 * Requirements:
 *   - Status must be in_progress.
 *   - the difference is 0.00 (canFinishReconciliation — the page enables Finish on the same rule).
 *
 * On success:
 *   - reconciliations row is set to status = 'completed', completedAt = now.
 *   - bankAccounts.lastReconciledDate and lastReconciledBalance are updated.
 */
export async function completeReconciliation(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<typeof reconciliations.$inferSelect> {
  // Status check, cleared balance and completion in one transaction: a completion racing a
  // cancel (or another completion) sees the session's current state.
  return inTransaction(ctx, (tx) => completeReconciliationInTx(tx, reconciliationId));
}

async function completeReconciliationInTx(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<typeof reconciliations.$inferSelect> {
  const recon = await loadReconciliation(ctx, reconciliationId);

  if (recon.status !== 'in_progress') {
    throw validation(`Reconciliation is already ${recon.status}.`);
  }
  await assertReconciliationDateOpen(ctx, recon.statementDate); // Accountant's Copy (I1)

  const clearedBalance = await computeClearedBalance(ctx, reconciliationId);
  const statementBalance = Money.of(recon.statementBalance);
  const difference = statementBalance.minus(clearedBalance).abs();

  if (!canFinishReconciliation(toAmountString(difference))) {
    throw new ServiceError(
      'VALIDATION',
      `Cannot complete: difference is ${toAmountString(statementBalance.minus(clearedBalance))}. ` +
        `Statement balance ${toAmountString(statementBalance)} ≠ cleared balance ${toAmountString(clearedBalance)}.`,
      {
        statementBalance: toAmountString(statementBalance),
        clearedBalance: toAmountString(clearedBalance),
        difference: toAmountString(statementBalance.minus(clearedBalance)),
      },
    );
  }

  return inTransaction(ctx, async (tx) => {
    const now = new Date();

    // A line cleared in this session whose entry was voided before completion was never part of
    // the reconciled balance (computeClearedBalance skips it) — un-clear it, so the completed
    // session's report and the discrepancy report don't count it as reconciled-then-voided.
    const voidedCleared = await tx.db
      .select({ id: reconciliationItems.id })
      .from(reconciliationItems)
      .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(
        and(
          eq(reconciliationItems.reconciliationId, reconciliationId),
          eq(reconciliationItems.isCleared, true),
          ne(journalEntries.status, 'posted'),
        ),
      );
    if (voidedCleared.length) {
      await tx.db
        .update(reconciliationItems)
        .set({ isCleared: false, clearedDate: null })
        .where(inArray(reconciliationItems.id, voidedCleared.map((r) => r.id)));
    }

    const [updated] = await tx.db
      .update(reconciliations)
      .set({
        status: 'completed',
        reconciledBalance: toAmountString(clearedBalance),
        completedAt: now,
      })
      .where(eq(reconciliations.id, reconciliationId))
      .returning();

    // Stamp the bank account with the last-reconciled metadata.
    await tx.db
      .update(bankAccounts)
      .set({
        lastReconciledDate: recon.statementDate,
        lastReconciledBalance: toAmountString(statementBalance),
        updatedAt: now,
      })
      .where(eq(bankAccounts.id, recon.bankAccountId));

    await writeAudit(tx, {
      action: 'update',
      entityType: 'reconciliation',
      entityId: reconciliationId,
      oldValues: { status: 'in_progress' },
      newValues: {
        status: 'completed',
        reconciledBalance: toAmountString(clearedBalance),
        completedAt: now,
      },
    });

    return updated;
  });
}

// ===========================================================================
// Reconciliation completion features:
//   - getReconcileInfo        — beginning balance + discrepancy detection
//   - addStatementAdjustments — service charge / interest earned (auto-cleared)
//   - undoLastReconciliation  — revert the most recent completed session
//   - getReconciliationReport — summary + detail + per-session discrepancies
//   - reconciliationDiscrepancies — company-wide voided-after-reconcile report
//   - payCreditCardBalance    — pay a credit card after reconciling it
// ===========================================================================

/** Natural-side amount of a GL line in statement terms (asset: Dr−Cr, liability: Cr−Dr). */
function naturalAmount(
  glType: string | null,
  debit: string | null,
  credit: string | null,
) {
  const d = Money.of(debit);
  const c = Money.of(credit);
  return glType === 'liability' ? c.minus(d) : d.minus(c);
}

export interface ReconcileInfo {
  bankAccountId: string;
  bankName: string;
  accountNumber: string;
  glAccountId: string;
  glAccountName: string;
  glAccountCode: string;
  glType: string;
  /**
   * True when the linked GL account is a Credit Card account: QB offers "Write a check for the
   * balance" / Enter a bill after reconciling one. A loan or other liability is not a credit card
   * (it is paid through Loan Manager or Write Checks).
   */
  isCreditCard: boolean;
  /** True for any liability account (statement amounts read credit − debit: charges / borrowings +). */
  isLiability: boolean;
  lastReconciledDate: Date | null;
  /** Carried-forward beginning balance (last statement balance; "0.00" when never reconciled). */
  beginningBalance: string;
  /** Beginning balance recomputed from still-posted cleared items of completed sessions. */
  recomputedBalance: string;
  /** beginningBalance − recomputedBalance. Non-zero ⇒ a reconciled transaction was voided/changed. */
  discrepancy: string;
  /** p1 fx: the account's currency (null = home); all balances above are in it. */
  currency?: string | null;
  homeCurrency?: string | null;
  /** Web Connect (.qbo/.ofx/.qfx) ending balance (normalized so positive = owed for liabilities). */
  lastFeedBalance?: string | null;
  lastFeedBalanceDate?: Date | null;
}

/**
 * Begin-Reconciliation info for a bank account: the carried-forward beginning
 * balance, the last reconciled date, and a beginning-balance discrepancy check
 * (the QB "Locate Discrepancies" detection). The discrepancy compares the
 * stamped lastReconciledBalance against the sum of cleared items from completed
 * sessions whose journal entries are still posted — if a reconciled transaction
 * was voided (historically, before posting.ts gained its guard), they differ.
 */
export async function getReconcileInfo(
  ctx: ServiceContext,
  bankAccountId: string,
): Promise<ReconcileInfo> {
  const [ba] = await ctx.db
    .select({
      id: bankAccounts.id,
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
      lastReconciledDate: bankAccounts.lastReconciledDate,
      lastReconciledBalance: bankAccounts.lastReconciledBalance,
      lastFeedBalance: bankAccounts.lastFeedBalance,
      lastFeedBalanceDate: bankAccounts.lastFeedBalanceDate,
      glAccountId: bankAccounts.accountId,
      glAccountName: accounts.name,
      glAccountCode: accounts.code,
      glType: accounts.type,
      glSubtype: accounts.subtype,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(
      and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!ba) throw notFound('Bank account');
  const currency = await foreignCurrencyOfAccount(ctx, ba.glAccountId);
  const foreign = !!currency;

  // Recompute the cleared balance from completed sessions, counting only lines
  // whose journal entry is still 'posted' (voided lines drop out — that is the
  // discrepancy we are detecting).
  const rows = await ctx.db
    .select({
      debit: accountDebitSql(foreign),
      credit: accountCreditSql(foreign),
      jeStatus: journalEntries.status,
    })
    .from(reconciliationItems)
    .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
    .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(reconciliations.bankAccountId, bankAccountId),
        eq(reconciliations.status, 'completed'),
        eq(reconciliationItems.isCleared, true),
      ),
    );

  let recomputed = Money.zero();
  for (const r of rows) {
    if (r.jeStatus !== 'posted') continue;
    recomputed = recomputed.plus(naturalAmount(ba.glType, r.debit, r.credit));
  }

  const beginning = Money.of(ba.lastReconciledBalance ?? 0);
  // OFX <LEDGERBAL> for credit cards uses negative = owed (-1245.67) and positive = credit/overpaid
  // (+50.00), whereas Ironbooks reconciliation uses positive = owed on liability accounts. Negate
  // every non-zero liability feed balance so both owed and overpaid cards pre-fill with the right sign.
  const normalizedFeedBalance =
    ba.lastFeedBalance != null
      ? ba.glType === 'liability'
        ? (() => {
            const v = Money.of(ba.lastFeedBalance);
            return toAmountString(v.isZero() ? v : v.negated());
          })()
        : toAmountString(ba.lastFeedBalance)
      : null;

  return {
    bankAccountId: ba.id,
    bankName: ba.bankName,
    accountNumber: accountNumberFor(ctx, ba.accountNumber),
    glAccountId: ba.glAccountId,
    glAccountName: ba.glAccountName,
    glAccountCode: ba.glAccountCode,
    glType: ba.glType,
    isCreditCard: isCreditCardAccount({ type: ba.glType, subtype: ba.glSubtype }),
    isLiability: ba.glType === 'liability',
    lastReconciledDate: ba.lastReconciledDate,
    beginningBalance: toAmountString(beginning),
    recomputedBalance: toAmountString(recomputed),
    discrepancy: toAmountString(beginning.minus(recomputed)),
    currency,
    homeCurrency: await homeCode(ctx),
    lastFeedBalance: normalizedFeedBalance,
    lastFeedBalanceDate: ba.lastFeedBalanceDate ?? null,
  };
}

export interface StatementAdjustmentsInput {
  /** Bank fee on the statement: Dr expense / Cr bank, dated the statement date. */
  serviceCharge?: { amount: string | number; accountId: string } | null;
  /** Interest the bank paid: Dr bank / Cr income, dated the statement date. */
  interestEarned?: { amount: string | number; accountId: string } | null;
  /** p1 fx: foreign-currency account — home units per 1 unit (default: the currency list's rate). */
  exchangeRate?: string | number | null;
}

/** Insert an auto-cleared reconciliation item for the bank-side line of a new entry. */
async function autoClearBankLine(
  ctx: ServiceContext,
  reconciliationId: string,
  journalEntryId: string,
  glAccountId: string,
): Promise<void> {
  const [line] = await ctx.db
    .select({ id: journalEntryLines.id })
    .from(journalEntryLines)
    .where(
      and(
        eq(journalEntryLines.journalEntryId, journalEntryId),
        eq(journalEntryLines.accountId, glAccountId),
      ),
    );
  if (!line) throw notFound('Bank journal entry line');
  await ctx.db.insert(reconciliationItems).values({
    reconciliationId,
    journalEntryLineId: line.id,
    isCleared: true,
    clearedDate: new Date(),
  });
}

/** A service charge / interest entry that stays in the register after its reconciliation is undone. */
export interface ReconciliationAdjustmentKept {
  entryId: string;
  description: string;
  /** Signed for the bank account: negative = money out (a service charge). */
  amount: string;
}

/**
 * Source ref of a statement adjustment posted from Reconcile: "reconciliation:<id>:charge" for
 * the service charge, "reconciliation:<id>:interest" for interest earned. Reports show them as a
 * Check / Deposit (QB) instead of "Other"; entries posted before this carry "reconciliation:<id>".
 */
export function reconciliationAdjustmentRef(reconciliationId: string, kind: 'charge' | 'interest' | 'adjustment'): string {
  return `reconciliation:${reconciliationId}:${kind}`;
}

/** True when `sourceRef` is a statement adjustment of reconciliation `reconciliationId` (either form). */
export function isReconciliationAdjustmentRef(sourceRef: string | null | undefined, reconciliationId: string): boolean {
  if (!sourceRef) return false;
  return sourceRef === `reconciliation:${reconciliationId}` || sourceRef.startsWith(`reconciliation:${reconciliationId}:`);
}

/**
 * Record statement-only adjustments (bank service charge and/or interest earned)
 * during an in-progress reconciliation. Each adjustment posts a journal entry
 * dated the statement date (sourceRef reconciliationAdjustmentRef) and its bank-side
 * line is automatically cleared into the current session, so the reconciliation
 * still balances against the statement.
 *
 * Sign note: the same posting works for credit-card (liability) accounts — a
 * finance charge credits the CC account, increasing the amount owed, which is
 * how it appears on the card statement.
 */
export async function addStatementAdjustments(
  ctx: ServiceContext,
  reconciliationId: string,
  input: StatementAdjustmentsInput,
): Promise<ReconciliationProgress> {
  if (!input.serviceCharge && !input.interestEarned) {
    throw validation('Provide a service charge and/or interest earned amount.');
  }
  // Validate BOTH adjustments before anything is posted, then post them in ONE transaction: a bad
  // interest line used to leave the service charge posted (and cleared), so retrying the form
  // posted the charge a second time.
  const parse = (
    adj: { amount: string | number; accountId: string } | null | undefined,
    label: string,
    accountLabel: string,
  ) => {
    if (!adj) return null;
    if (typeof adj !== 'object') throw validation(`${label}: enter an amount and an account.`);
    const amtStr = statementAmount(adj.amount, `${label} amount`);
    if (!Money.gt(amtStr, 0)) throw validation(`${label} amount must be greater than zero.`);
    if (typeof adj.accountId !== 'string' || !adj.accountId) throw validation(`Choose the ${accountLabel} for the ${label.toLowerCase()}.`);
    return { amtStr, accountId: adj.accountId };
  };
  const charge = parse(input.serviceCharge, 'Service charge', 'expense account');
  const interest = parse(input.interestEarned, 'Interest earned', 'income account');

  return inTransaction(ctx, async (tx) => {
    const recon = await loadReconciliation(tx, reconciliationId);
    if (recon.status !== 'in_progress') {
      throw validation('Adjustments can only be added to an in-progress reconciliation.');
    }
    for (const a of [charge, interest]) {
      if (a?.accountId === recon.glAccountId) {
        throw validation('Choose an expense or income account, not the account you are reconciling.');
      }
      if (!a) continue;
      // Undeposited Funds / Inventory Asset are kept by their own lists (Make Deposits, the
      // inventory valuation): a service charge "to" them moved those balances for good.
      const [acc] = await tx.db
        .select({ name: accounts.name, type: accounts.type, subtype: accounts.subtype })
        .from(accounts)
        .where(and(eq(accounts.id, a.accountId), eq(accounts.companyId, tx.companyId)));
      const reason = acc ? subledgerAccountReason(acc) : null;
      if (reason) throw validation(`${reason} Choose an expense or income account.`);
    }
    // p1 fx: on a foreign-currency account the statement amounts are in the account's currency;
    // post their home value at the stated rate (else the currency list's rate).
    const adjCurrency = await foreignCurrencyOfAccount(tx, recon.glAccountId);
    const adjFx = adjCurrency ? await currencyRate(tx, adjCurrency, input.exchangeRate) : null;
    const homeOf = (amtStr: string) => (adjFx ? toAmountString(toHome(amtStr, adjFx.rate)) : amtStr);
    const fxEntry = adjFx ? { currency: adjFx.currency, exchangeRate: adjFx.rate.toFixed(8) } : {};

    // Entered once per reconciliation: a retried or double-submitted form posted (and cleared) the
    // charge again — booked twice, and still balanced, so nobody noticed.
    for (const [a, kind, label] of [[charge, 'charge', 'service charge'], [interest, 'interest', 'interest']] as const) {
      if (!a) continue;
      const [dup] = await tx.db
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(and(eq(journalEntries.companyId, tx.companyId), eq(journalEntries.sourceRef, reconciliationAdjustmentRef(reconciliationId, kind)), eq(journalEntries.status, 'posted')))
        .limit(1);
      if (dup) throw new ServiceError('CONFLICT', `A ${label} is already entered for this reconciliation. Void it in the register to enter a different amount.`);
    }

    if (charge) {
      const homeStr = homeOf(charge.amtStr);
      const entry = await postJournalEntry(tx, {
        date: recon.statementDate,
        description: 'Bank service charge',
        sourceRef: reconciliationAdjustmentRef(reconciliationId, 'charge'),
        lines: [
          { accountId: charge.accountId, debit: homeStr },
          { accountId: recon.glAccountId, credit: homeStr, ...(adjFx ? { foreignAmount: charge.amtStr } : {}) },
        ],
        ...fxEntry,
      });
      await autoClearBankLine(tx, reconciliationId, entry.id, recon.glAccountId);
    }

    if (interest) {
      const homeStr = homeOf(interest.amtStr);
      const entry = await postJournalEntry(tx, {
        date: recon.statementDate,
        description: 'Interest earned',
        sourceRef: reconciliationAdjustmentRef(reconciliationId, 'interest'),
        lines: [
          { accountId: recon.glAccountId, debit: homeStr, ...(adjFx ? { foreignAmount: interest.amtStr } : {}) },
          { accountId: interest.accountId, credit: homeStr },
        ],
        ...fxEntry,
      });
      await autoClearBankLine(tx, reconciliationId, entry.id, recon.glAccountId);
    }

    await touchReconciliationVersion(tx, reconciliationId);
    return getProgress(tx, reconciliationId);
  });
}

/** QuickBooks' account for reconciliation adjustments. */
export const RECONCILIATION_DISCREPANCIES = 'Reconciliation Discrepancies';

/**
 * Finish a reconciliation that does not balance by posting the difference to Reconciliation
 * Discrepancies (an expense account, created on first use), dated the statement date and cleared
 * into this session: QuickBooks' "Enter Adjustment". It lets a converted file's first
 * reconciliation finish when a check written before the conversion is still outstanding (that
 * check is inside the imported opening balance, not a line of its own). The entry can be voided
 * from the register like the service charge.
 */
export async function completeWithAdjustment(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<{ reconciliation: typeof reconciliations.$inferSelect; adjustment: string }> {
  return inTransaction(ctx, async (tx) => {
    const recon = await loadReconciliation(tx, reconciliationId);
    if (recon.status !== 'in_progress') throw validation(`Reconciliation is already ${recon.status}.`);
    await assertReconciliationDateOpen(tx, recon.statementDate); // Accountant's Copy (I1)
    if (await foreignCurrencyOfAccount(tx, recon.glAccountId)) {
      throw validation('A foreign-currency account is adjusted with a service charge or interest entry, in its own currency.');
    }
    const [dup] = await tx.db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, tx.companyId),
          eq(journalEntries.sourceRef, reconciliationAdjustmentRef(reconciliationId, 'adjustment')),
          eq(journalEntries.status, 'posted'),
        ),
      )
      .limit(1);
    if (dup) throw new ServiceError('CONFLICT', 'An adjustment is already entered for this reconciliation.');
    const [gl] = await tx.db.select({ type: accounts.type }).from(accounts).where(eq(accounts.id, recon.glAccountId));
    const difference = Money.round2(Money.of(recon.statementBalance).minus(await computeClearedBalance(tx, reconciliationId)));
    if (difference.isZero()) throw validation('The reconciliation already balances; there is nothing to adjust.');

    // The discrepancy account (by name, as QB names it), created the first time.
    let [disc] = await tx.db
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(
          eq(accounts.companyId, tx.companyId),
          eq(accounts.type, 'expense'),
          sql`lower(${accounts.name}) = lower(${RECONCILIATION_DISCREPANCIES})`,
        ),
      )
      .limit(1);
    if (!disc) {
      const { createAccount, nextAccountNumber } = await import('./accounts');
      const created = await createAccount(tx, {
        code: await nextAccountNumber(tx, 'expense' as never, 'operating_expenses'),
        name: RECONCILIATION_DISCREPANCIES,
        type: 'expense',
        subtype: 'operating_expenses',
      } as never);
      disc = { id: created.id };
    }

    // The cleared balance runs on the account's natural side (a card's grows with credits), so a
    // positive difference is a debit to a bank account and a credit to a card account.
    const amount = toAmountString(difference.abs());
    const increase = difference.greaterThan(0);
    const bankDebit = gl?.type === 'liability' ? !increase : increase;
    const entry = await postJournalEntry(tx, {
      date: recon.statementDate,
      description: 'Reconciliation adjustment',
      sourceRef: reconciliationAdjustmentRef(reconciliationId, 'adjustment'),
      lines: bankDebit
        ? [
            { accountId: recon.glAccountId, debit: amount },
            { accountId: disc.id, credit: amount },
          ]
        : [
            { accountId: disc.id, debit: amount },
            { accountId: recon.glAccountId, credit: amount },
          ],
    });
    await autoClearBankLine(tx, reconciliationId, entry.id, recon.glAccountId);
    const reconciliation = await completeReconciliationInTx(tx, reconciliationId);
    return { reconciliation, adjustment: toAmountString(difference) };
  });
}

/**
 * Undo the most recent COMPLETED reconciliation for a bank account
 * (QB Banking ▸ Reconcile ▸ Undo Last Reconciliation).
 *
 * - The session row is kept with status 'undone' (audit record; its items stay
 *   attached so the past-reconciliation report remains readable). Every query
 *   that treats items as "permanently cleared" filters on status = 'completed',
 *   so the lines become clearable again immediately.
 * - bankAccounts.lastReconciledDate/Balance roll back to the previous completed
 *   session's statement values, or null when there is none.
 *
 * Throws CONFLICT when an in-progress session exists (cancel it first) and
 * NOT_FOUND when the account has no completed reconciliation to undo.
 */
export async function undoLastReconciliation(
  outer: ServiceContext,
  bankAccountId: string,
  /** The statement date of the reconciliation the user confirmed undoing (refused if it moved). */
  expectStatementDate?: Date | string | null,
): Promise<typeof reconciliations.$inferSelect & { adjustmentsKept: ReconciliationAdjustmentKept[] }> {
  // Reads and the write in ONE transaction: two confirmations (two windows, a retry) each undid
  // "the latest" — the second took the reconciliation before it.
  return inTransaction(outer, async (ctx) => {
  const [ba] = await ctx.db
    .select({ id: bankAccounts.id, glAccountId: bankAccounts.accountId })
    .from(bankAccounts)
    .where(
      and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, ctx.companyId)),
    );
  if (!ba) throw notFound('Bank account');

  const [inProgress] = await ctx.db
    .select({ id: reconciliations.id })
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.bankAccountId, bankAccountId),
        eq(reconciliations.status, 'in_progress'),
      ),
    );
  if (inProgress) {
    throw new ServiceError(
      'CONFLICT',
      'Cancel the in-progress reconciliation before undoing the last completed one.',
    );
  }

  const completed = await ctx.db
    .select()
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.bankAccountId, bankAccountId),
        eq(reconciliations.status, 'completed'),
      ),
    )
    .orderBy(desc(reconciliations.completedAt))
    .limit(2);
  if (completed.length === 0) {
    throw notFound('Completed reconciliation');
  }
  const [latest, previous] = completed;
  if (expectStatementDate && new Date(expectStatementDate).toISOString().slice(0, 10) !== latest.statementDate.toISOString().slice(0, 10)) {
    throw new ServiceError('CONFLICT', 'The last reconciliation changed since you opened this (someone else undid or finished one). Review it again before undoing.');
  }
  await assertReconciliationDateOpen(ctx, latest.statementDate); // Accountant's Copy (I1)

  return inTransaction(ctx, async (tx) => {
    const now = new Date();

    const [undone] = await tx.db
      .update(reconciliations)
      .set({ status: 'undone' })
      .where(and(eq(reconciliations.id, latest.id), eq(reconciliations.status, 'completed')))
      .returning();
    if (!undone) throw new ServiceError('CONFLICT', 'This reconciliation was already undone.');

    await tx.db
      .update(bankAccounts)
      .set({
        lastReconciledDate: previous?.statementDate ?? null,
        lastReconciledBalance: previous?.statementBalance ?? null,
        updatedAt: now,
      })
      .where(eq(bankAccounts.id, bankAccountId));

    await writeAudit(tx, {
      action: 'update',
      entityType: 'reconciliation',
      entityId: latest.id,
      oldValues: {
        status: 'completed',
        statementDate: latest.statementDate,
        statementBalance: latest.statementBalance,
        reconciledBalance: latest.reconciledBalance,
      },
      newValues: {
        status: 'undone',
        restoredLastReconciledDate: previous?.statementDate ?? null,
        restoredLastReconciledBalance: previous?.statementBalance ?? null,
      },
    });

    // The service charge / interest entered with this reconciliation are ordinary register
    // entries and stay posted (as in QuickBooks). Say which, so they are ticked next time and
    // not entered a second time.
    const kept = await tx.db
      .select({
        entryId: journalEntries.id,
        description: journalEntries.description,
        sourceRef: journalEntries.sourceRef,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
      })
      .from(journalEntries)
      .innerJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(
        and(
          eq(journalEntries.companyId, tx.companyId),
          eq(journalEntries.status, 'posted'),
          eq(journalEntryLines.accountId, ba.glAccountId),
          or(eq(journalEntries.sourceRef, `reconciliation:${latest.id}`), like(journalEntries.sourceRef, `reconciliation:${latest.id}:%`)),
        ),
      );
    const adjustmentsKept: ReconciliationAdjustmentKept[] = kept.map((k) => ({
      entryId: k.entryId,
      description: k.description ?? 'Statement adjustment',
      // Signed as the register shows it: a charge takes money out of the account.
      amount: toAmountString(Money.of(k.debit ?? '0').minus(Money.of(k.credit ?? '0'))),
    }));

    return { ...undone, adjustmentsKept };
  });
  });
}

export interface ReconciliationReportLine {
  lineId: string;
  journalEntryId: string;
  entryNumber: number;
  date: Date;
  description: string;
  memo: string | null;
  debit: string | null;
  credit: string | null;
  /** Natural-side signed amount in statement terms (positive = increases the statement balance). */
  amount: string;
  /** True when the journal entry was voided AFTER being cleared — a discrepancy. */
  isVoided: boolean;
}

/** A reconciled transaction changed after it was reconciled (reconciledEdits.ts). */
export interface ReconciliationChangeRow {
  id: string;
  reconciliationId: string;
  /** The transaction as it is now (the re-posted entry), else the one that was reconciled. */
  journalEntryId: string | null;
  entryNumber: number | null;
  date: Date;
  description: string | null;
  sourceRef: string | null;
  /** In statement terms: + money in / charge, - money out / payment. */
  reconciledAmount: string;
  /** The amount now ('0.00' once the transaction left the account). */
  newAmount: string;
  /** newAmount - reconciledAmount: what the change did to the reconciled balance. */
  effect: string;
  /** 'amount' (amount changed) | 'removed' (no longer on this account). */
  changeType: 'amount' | 'removed';
  changedAt: Date;
  changedBy: string | null;
}

/**
 * Changes made to reconciled transactions after they were reconciled, for completed
 * reconciliations (all of a bank account's, or the ones listed). A change that kept the amount
 * ('unchanged', e.g. only the expense account moved) is not a discrepancy and is left out.
 */
async function reconciliationChangeRows(
  ctx: ServiceContext,
  where: { bankAccountId?: string; reconciliationIds?: string[] },
): Promise<ReconciliationChangeRow[]> {
  if (where.reconciliationIds && where.reconciliationIds.length === 0) return [];
  const rows = await ctx.db
    .select({
      c: reconciliationChanges,
      newEntryNumber: journalEntries.entryNumber,
      newDescription: journalEntries.description,
      newSourceRef: journalEntries.sourceRef,
    })
    .from(reconciliationChanges)
    .innerJoin(reconciliations, eq(reconciliationChanges.reconciliationId, reconciliations.id))
    .leftJoin(journalEntries, eq(reconciliationChanges.newEntryId, journalEntries.id))
    .where(
      and(
        eq(reconciliationChanges.companyId, ctx.companyId),
        eq(reconciliations.status, 'completed'),
        inArray(reconciliationChanges.changeType, ['amount', 'removed']),
        ...(where.bankAccountId ? [eq(reconciliationChanges.bankAccountId, where.bankAccountId)] : []),
        ...(where.reconciliationIds ? [inArray(reconciliationChanges.reconciliationId, where.reconciliationIds)] : []),
      ),
    )
    .orderBy(desc(reconciliationChanges.createdAt));
  return rows.map(({ c, newEntryNumber, newDescription, newSourceRef }) => ({
    id: c.id,
    reconciliationId: c.reconciliationId,
    journalEntryId: c.newEntryId ?? c.oldEntryId,
    entryNumber: newEntryNumber ?? c.entryNumber,
    date: c.transactionDate,
    description: newDescription ?? c.description,
    sourceRef: newSourceRef ?? c.sourceRef,
    reconciledAmount: toAmountString(c.reconciledAmount),
    newAmount: toAmountString(c.newAmount ?? 0),
    effect: toAmountString(c.effect ?? 0),
    changeType: c.changeType as 'amount' | 'removed',
    changedAt: c.createdAt,
    changedBy: c.createdBy,
  }));
}

/** Old (reconciled) line ids of a set of reconciliations that a later change replaced. */
async function changedOldLineIds(ctx: ServiceContext, reconciliationIds: string[]): Promise<Set<string>> {
  if (reconciliationIds.length === 0) return new Set();
  const rows = await ctx.db
    .select({ lineId: reconciliationChanges.oldLineId })
    .from(reconciliationChanges)
    .where(
      and(
        eq(reconciliationChanges.companyId, ctx.companyId),
        inArray(reconciliationChanges.reconciliationId, reconciliationIds),
        ne(reconciliationChanges.changeType, 'pending'),
      ),
    );
  return new Set(rows.map((r) => r.lineId).filter((x): x is string => !!x));
}

export interface ReconciliationReport {
  id: string;
  bankAccountId: string;
  bankName: string;
  accountNumber: string;
  glAccountName: string;
  glAccountCode: string;
  glType: string;
  status: string;
  statementDate: Date;
  statementBalance: string;
  reconciledBalance: string | null;
  createdAt: Date;
  completedAt: Date | null;
  /** Statement balance of the previous completed session ("0.00" for the first). */
  beginningBalance: string;
  /** Net cleared movement this session (sum of natural-side amounts). */
  clearedTotal: string;
  /** beginningBalance + clearedTotal. */
  clearedBalance: string;
  /** statementBalance − clearedBalance. */
  difference: string;
  /** Money-in lines (deposits/credits for a bank; charges for a credit card). */
  depositsCount: number;
  depositsTotal: string;
  /** Money-out lines (checks/payments for a bank; payments/credits for a credit card). */
  paymentsCount: number;
  paymentsTotal: string;
  lines: ReconciliationReportLine[];
  /** Cleared lines whose journal entry is now void (reconciliation discrepancies). */
  discrepancies: ReconciliationReportLine[];
  /**
   * purchbank: reconciled transactions changed after this statement was reconciled (QB warns,
   * then allows it). The lines above stay as reconciled; these are the changes since.
   */
  changes: ReconciliationChangeRow[];
  /**
   * QB's Reconciliation Detail "Uncleared Transactions": posted lines on the account dated on or
   * before the statement date that were not cleared by this or an earlier reconciliation.
   */
  uncleared: ReconciliationReportLine[];
  unclearedTotal: string;
  /** Account (register) balance as of the statement date; = clearedBalance + unclearedTotal when it ties. */
  registerBalance: string;
  /** p1 fx: the account's currency (null = home); every amount above is in it. */
  currency?: string | null;
}

/**
 * Full report for one reconciliation session: summary numbers + the cleared
 * transaction detail + discrepancies (cleared lines whose journal entry has
 * since been voided). Works for completed, undone, and in-progress sessions.
 */
export async function getReconciliationReport(
  ctx: ServiceContext,
  reconciliationId: string,
): Promise<ReconciliationReport> {
  const recon = await loadReconciliation(ctx, reconciliationId);

  const [meta] = await ctx.db
    .select({
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
      glAccountName: accounts.name,
      glAccountCode: accounts.code,
      glType: accounts.type,
    })
    .from(bankAccounts)
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(eq(bankAccounts.id, recon.bankAccountId));
  if (!meta) throw notFound('Bank account');
  const reportCurrency = await foreignCurrencyOfAccount(ctx, recon.glAccountId);
  const reportForeign = !!reportCurrency;

  // Beginning balance = statement balance of the previous completed session
  // (the session completed immediately before this one).
  const anchor = recon.completedAt ?? new Date();
  const [prev] = await ctx.db
    .select({ statementBalance: reconciliations.statementBalance })
    .from(reconciliations)
    .where(
      and(
        eq(reconciliations.bankAccountId, recon.bankAccountId),
        eq(reconciliations.status, 'completed'),
        ne(reconciliations.id, recon.id),
        lt(reconciliations.completedAt, anchor),
      ),
    )
    .orderBy(desc(reconciliations.completedAt))
    .limit(1);
  const beginning = Money.of(prev?.statementBalance ?? 0);

  // Cleared lines for this session.
  const rows = await ctx.db
    .select({
      lineId: journalEntryLines.id,
      journalEntryId: journalEntryLines.journalEntryId,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
      description: journalEntries.description,
      memo: journalEntryLines.memo,
      debit: accountDebitSql(reportForeign),
      credit: accountCreditSql(reportForeign),
      jeStatus: journalEntries.status,
    })
    .from(reconciliationItems)
    .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(reconciliationItems.reconciliationId, reconciliationId),
        eq(reconciliationItems.isCleared, true),
      ),
    );

  // purchbank: a reconciled transaction changed after the statement was reconciled has its mark
  // carried onto the re-posted line (reconciledEdits.ts). The report shows the statement as it was
  // reconciled — the line that was cleared — and lists the change separately.
  const carried = await carriedLineIds(ctx, [reconciliationId]);
  const replaced = await changedOldLineIds(ctx, [reconciliationId]);
  const changes = await reconciliationChangeRows(ctx, { reconciliationIds: [reconciliationId] });
  for (let i = rows.length - 1; i >= 0; i--) if (carried.has(rows[i].lineId)) rows.splice(i, 1);

  rows.sort((a, b) => a.date.getTime() - b.date.getTime() || a.entryNumber - b.entryNumber);

  let clearedTotal = Money.zero();
  let depositsTotal = Money.zero();
  let paymentsTotal = Money.zero();
  let depositsCount = 0;
  let paymentsCount = 0;

  // An in-progress session counts only still-posted lines (as getProgress / complete do); a
  // completed session reports what was reconciled, flagging later-voided legacy lines.
  const countVoided = recon.status !== 'in_progress';
  const lines: ReconciliationReportLine[] = rows.map((r) => {
    const amount = naturalAmount(meta.glType, r.debit, r.credit);
    if (r.jeStatus === 'posted' || countVoided) {
      clearedTotal = clearedTotal.plus(amount);
      if (amount.greaterThanOrEqualTo(0)) {
        depositsCount += 1;
        depositsTotal = depositsTotal.plus(amount);
      } else {
        paymentsCount += 1;
        paymentsTotal = paymentsTotal.plus(amount.abs());
      }
    }
    return {
      lineId: r.lineId,
      journalEntryId: r.journalEntryId,
      entryNumber: r.entryNumber,
      date: r.date,
      description: r.description,
      memo: r.memo,
      debit: r.debit,
      credit: r.credit,
      amount: toAmountString(amount),
      // A line re-posted by a later change is not a "deleted" transaction (see `changes`).
      isVoided: r.jeStatus === 'void' && !replaced.has(r.lineId),
    };
  });

  const clearedBalance = beginning.plus(clearedTotal);
  const statementBalance = Money.of(recon.statementBalance);

  // Uncleared transactions and the register balance as of the statement date (QB's Reconciliation
  // Detail tie-out: cleared balance + uncleared = register balance).
  const accountRows = await ctx.db
    .select({
      lineId: journalEntryLines.id,
      journalEntryId: journalEntryLines.journalEntryId,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
      description: journalEntries.description,
      memo: journalEntryLines.memo,
      debit: accountDebitSql(reportForeign),
      credit: accountCreditSql(reportForeign),
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntryLines.accountId, recon.glAccountId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        onOrBeforeDay(recon.statementDate),
      ),
    )
    .orderBy(journalEntries.date, journalEntries.entryNumber);
  // Cleared as of this statement: by this session, or by a completed reconciliation of this
  // account whose statement date is not after this one's.
  const clearedThen = new Set(
    (
      await ctx.db
        .select({ lineId: reconciliationItems.journalEntryLineId })
        .from(reconciliationItems)
        .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
        .where(
          and(
            eq(reconciliations.bankAccountId, recon.bankAccountId),
            eq(reconciliationItems.isCleared, true),
            sql`(${reconciliations.id} = ${reconciliationId} OR (${reconciliations.status} = 'completed' AND ${reconciliations.statementDate} <= ${recon.statementDate}))`,
          ),
        )
    ).map((r) => r.lineId),
  );
  let registerBalance = Money.zero();
  let unclearedTotal = Money.zero();
  const uncleared: ReconciliationReportLine[] = [];
  for (const r of accountRows) {
    const amount = naturalAmount(meta.glType, r.debit, r.credit);
    registerBalance = registerBalance.plus(amount);
    // A Home Currency Adjustment line has no amount in the account's currency: never on a statement.
    if (clearedThen.has(r.lineId) || (reportForeign && amount.isZero())) continue;
    unclearedTotal = unclearedTotal.plus(amount);
    uncleared.push({
      lineId: r.lineId,
      journalEntryId: r.journalEntryId,
      entryNumber: r.entryNumber,
      date: r.date,
      description: r.description,
      memo: r.memo,
      debit: r.debit,
      credit: r.credit,
      amount: toAmountString(amount),
      isVoided: false,
    });
  }

  return {
    id: recon.id,
    bankAccountId: recon.bankAccountId,
    bankName: meta.bankName,
    accountNumber: accountNumberFor(ctx, meta.accountNumber),
    glAccountName: meta.glAccountName,
    glAccountCode: meta.glAccountCode,
    glType: meta.glType,
    status: recon.status,
    statementDate: recon.statementDate,
    statementBalance: toAmountString(statementBalance),
    reconciledBalance: recon.reconciledBalance,
    createdAt: recon.createdAt,
    completedAt: recon.completedAt,
    beginningBalance: toAmountString(beginning),
    clearedTotal: toAmountString(clearedTotal),
    clearedBalance: toAmountString(clearedBalance),
    difference: toAmountString(statementBalance.minus(clearedBalance)),
    depositsCount,
    depositsTotal: toAmountString(depositsTotal),
    paymentsCount,
    paymentsTotal: toAmountString(paymentsTotal),
    lines,
    discrepancies: lines.filter((l) => l.isVoided),
    changes,
    uncleared,
    unclearedTotal: toAmountString(unclearedTotal),
    registerBalance: toAmountString(registerBalance),
    currency: reportCurrency,
  };
}

export interface DiscrepancyRow {
  reconciliationId: string;
  statementDate: Date;
  bankAccountId: string;
  bankName: string;
  accountNumber: string;
  journalEntryId: string;
  entryNumber: number;
  date: Date;
  description: string;
  debit: string | null;
  credit: string | null;
  /**
   * QB "Effect of Change": what the change did to the reconciled balance — new amount minus
   * reconciled amount for every kind of change (a voided −800.00 check: +800.00).
   */
  amount: string;
  voidedAt: Date | null;
  /**
   * QB "Type of Change": 'void' (the reconciled transaction was voided — possible before the
   * posting guard), 'amount' (changed after QB's warning), 'removed' (moved off this account).
   */
  changeType: 'void' | 'amount' | 'removed';
  /** Amount as reconciled (statement terms: + in, - out). */
  reconciledAmount: string;
  /** Amount now ('0.00' for a voided or removed transaction). */
  newAmount: string;
  /** When the change was made (the void date for a voided transaction). */
  changedAt: Date | null;
}

/**
 * Reconciliation Discrepancy report: every line that was cleared in a COMPLETED
 * reconciliation but whose journal entry is now void (i.e. it was voided after
 * being reconciled — possible historically, before posting.ts gained its guard).
 * Optionally filtered to one bank account.
 */
export async function reconciliationDiscrepancies(
  ctx: ServiceContext,
  bankAccountId?: string,
): Promise<DiscrepancyRow[]> {
  const conditions = [
    eq(bankAccounts.companyId, ctx.companyId),
    eq(reconciliations.status, 'completed'),
    eq(reconciliationItems.isCleared, true),
    eq(journalEntries.status, 'void'),
  ];
  if (bankAccountId) conditions.push(eq(reconciliations.bankAccountId, bankAccountId));

  const rows = await ctx.db
    .select({
      reconciliationId: reconciliations.id,
      statementDate: reconciliations.statementDate,
      bankAccountId: bankAccounts.id,
      bankName: bankAccounts.bankName,
      accountNumber: bankAccounts.accountNumber,
      glType: accounts.type,
      lineId: journalEntryLines.id,
      journalEntryId: journalEntries.id,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
      description: journalEntries.description,
      // p1 fx: in the account's own currency for a foreign-currency account (as reconciled).
      debit: sql<string | null>`CASE WHEN ${accounts.currency} IS NOT NULL AND ${journalEntryLines.debit} IS NOT NULL THEN COALESCE(${journalEntryLines.foreignAmount}, ${journalEntryLines.debit}) ELSE ${journalEntryLines.debit} END`,
      credit: sql<string | null>`CASE WHEN ${accounts.currency} IS NOT NULL AND ${journalEntryLines.credit} IS NOT NULL THEN COALESCE(${journalEntryLines.foreignAmount}, ${journalEntryLines.credit}) ELSE ${journalEntryLines.credit} END`,
      voidedAt: journalEntries.voidedAt,
    })
    .from(reconciliationItems)
    .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
    .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(...conditions))
    .orderBy(desc(reconciliations.statementDate));

  // purchbank: a line re-posted by a change made after QB's warning is listed as that change
  // (its amount and effect), not as a voided transaction.
  const replaced = await changedOldLineIds(ctx, [...new Set(rows.map((r) => r.reconciliationId))]);
  const voided: DiscrepancyRow[] = rows
    .filter((r) => !replaced.has(r.lineId))
    .map((r) => {
      const amount = naturalAmount(r.glType, r.debit, r.credit);
      return {
        reconciliationId: r.reconciliationId,
        statementDate: r.statementDate,
        bankAccountId: r.bankAccountId,
        bankName: r.bankName,
        accountNumber: accountNumberFor(ctx, r.accountNumber),
        journalEntryId: r.journalEntryId,
        entryNumber: r.entryNumber,
        date: r.date,
        description: r.description,
        debit: r.debit,
        credit: r.credit,
        // Effect of Change = 0.00 now − the reconciled amount (as for changed rows).
        amount: toAmountString(amount.negated()),
        voidedAt: r.voidedAt,
        changeType: 'void' as const,
        reconciledAmount: toAmountString(amount),
        newAmount: '0.00',
        changedAt: r.voidedAt,
      };
    });

  const changes = await reconciliationChangeRows(ctx, { bankAccountId });
  const meta = new Map<string, { statementDate: Date; bankName: string; accountNumber: string; bankAccountId: string }>();
  const metaIds = [...new Set(changes.map((c) => c.reconciliationId))];
  if (metaIds.length > 0) {
    const m = await ctx.db
      .select({
        id: reconciliations.id,
        statementDate: reconciliations.statementDate,
        bankAccountId: bankAccounts.id,
        bankName: bankAccounts.bankName,
        accountNumber: bankAccounts.accountNumber,
      })
      .from(reconciliations)
      .innerJoin(bankAccounts, eq(reconciliations.bankAccountId, bankAccounts.id))
      .where(and(eq(bankAccounts.companyId, ctx.companyId), inArray(reconciliations.id, metaIds)));
    for (const r of m) meta.set(r.id, { ...r, accountNumber: accountNumberFor(ctx, r.accountNumber) });
  }
  const changed: DiscrepancyRow[] = changes.flatMap((c) => {
    const r = meta.get(c.reconciliationId);
    if (!r) return [];
    return [
      {
        reconciliationId: c.reconciliationId,
        statementDate: r.statementDate,
        bankAccountId: r.bankAccountId,
        bankName: r.bankName,
        accountNumber: r.accountNumber,
        journalEntryId: c.journalEntryId ?? '',
        entryNumber: c.entryNumber ?? 0,
        date: c.date,
        description: c.description ?? '',
        debit: null,
        credit: null,
        amount: c.effect,
        voidedAt: null,
        changeType: c.changeType,
        reconciledAmount: c.reconciledAmount,
        newAmount: c.newAmount,
        changedAt: c.changedAt,
      },
    ];
  });

  return [...voided, ...changed].sort(
    (a, b) => b.statementDate.getTime() - a.statementDate.getTime() || a.date.getTime() - b.date.getTime(),
  );
}

/**
 * Pay a foreign-currency credit card's statement balance (amount in the card's currency): the card
 * line carries that amount plus its home value at the stated / list rate; the payment account must
 * be in the card's currency or the home currency.
 */
async function payForeignCreditCard(
  ctx: ServiceContext,
  recon: { id: string; glAccountId: string; statementBalance: string },
  cardName: string,
  cardCurrency: string,
  input: PayCreditCardBalanceInput & { date: Date },
) {
  const amt = Money.round2(input.amount ?? recon.statementBalance);
  if (!amt.greaterThan(0)) throw validation('Payment amount must be greater than zero.');
  if (!input.paymentAccountId) throw validation('paymentAccountId is required.');
  if (input.paymentAccountId === recon.glAccountId) {
    throw validation('Payment account must be different from the credit card account.');
  }
  const [pay] = await ctx.db
    .select({ id: accounts.id, currency: accounts.currency, name: accounts.name })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.paymentAccountId)));
  if (!pay) throw notFound('Payment account');
  const home = await homeCode(ctx);
  const payCur = foreignCode(pay.currency, home);
  if (payCur && payCur !== cardCurrency) {
    throw validation(
      `"${pay.name}" is a ${payCur} account. Pay this ${cardCurrency} card from a ${cardCurrency} account or a home-currency account.`,
    );
  }
  const sourceRef = `cc-payment:${recon.id}`;
  const [existing] = await ctx.db
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.sourceRef, sourceRef),
        eq(journalEntries.status, 'posted'),
      ),
    );
  if (existing) {
    throw new ServiceError('CONFLICT', 'A credit card payment for this reconciliation has already been recorded.');
  }
  const fx = await currencyRate(ctx, cardCurrency, input.exchangeRate);
  const amtStr = toAmountString(amt);
  const homeStr = toAmountString(toHome(amt, fx.rate));
  if (!Money.gt(homeStr, 0)) throw validation('This amount is too small to convert to your home currency.');
  return postJournalEntry(ctx, {
    date: input.date,
    description: input.memo?.trim() ? input.memo.trim() : `Credit card payment — ${cardName}`,
    sourceRef,
    currency: fx.currency,
    exchangeRate: fx.rate.toFixed(8),
    lines: [
      { accountId: recon.glAccountId, debit: homeStr, foreignAmount: amtStr },
      { accountId: input.paymentAccountId, credit: homeStr, ...(payCur ? { foreignAmount: amtStr } : {}) },
    ],
  });
}

export interface PayCreditCardBalanceInput {
  /** GL account (bank/checking asset) the payment is drawn from. */
  paymentAccountId: string;
  /** Defaults to the reconciliation's statement (ending) balance. */
  amount?: string | number;
  /** Defaults to today. */
  date?: Date | string;
  memo?: string | null;
  /** p1 fx: foreign-currency card — home units per 1 unit (default: the currency list's rate). */
  exchangeRate?: string | number | null;
}

/**
 * QB "Write a check for the balance" step after completing a credit-card
 * reconciliation: posts Dr CC liability / Cr bank for the statement balance via
 * payCreditCard (sourceRef "cc-payment:<reconciliationId>", duplicate-guarded).
 *
 * Runs in one transaction: the "one payment per reconciliation" check and the posting used to run
 * outside any, so a double-clicked Pay / two windows / a client retry each passed the check and the
 * card was paid twice (bank down 2x the balance, the card overpaid). PGlite serializes
 * transactions, so the second call now sees the first payment and gets a CONFLICT.
 */
export async function payCreditCardBalance(
  ctx: ServiceContext,
  reconciliationId: string,
  input: PayCreditCardBalanceInput,
) {
  // It writes a check: the Write Checks right, not only Reconcile.
  requirePermission(ctx, 'banking.write_checks', 'create');
  // Typed input from the "write a check for the balance" form: a non-number amount or an
  // unparseable date used to escape as MoneyParseError / RangeError → HTTP 500.
  if (typeof input.paymentAccountId !== 'string' || !input.paymentAccountId) throw validation('Choose the account to pay from.');
  if (input.amount !== undefined && input.amount !== null && String(input.amount).trim() !== '') {
    input = { ...input, amount: statementAmount(input.amount, 'The payment amount') };
  } else {
    input = { ...input, amount: undefined };
  }
  // Default: today's LOCAL calendar day at UTC midnight (the app's date convention) — `new Date()`
  // dated an evening payment west of UTC on tomorrow.
  const payDate =
    input.date !== undefined && input.date !== null && input.date !== ''
      ? statementDay(input.date, 'The payment date')
      : new Date(`${todayISO()}T00:00:00.000Z`);
  if (input.memo != null && typeof input.memo !== 'string') throw validation('The memo must be text.');
  const pay = { ...input, date: payDate };

  return inTransaction(ctx, async (tx) => {
    const recon = await loadReconciliation(tx, reconciliationId);
    if (recon.status !== 'completed') {
      throw validation('Pay Credit Card is only available after the reconciliation is completed.');
    }

    const [gl] = await tx.db
      .select({ type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.id, recon.glAccountId), eq(accounts.companyId, tx.companyId)));
    if (!gl) throw notFound('Credit card GL account');
    // QB offers Make Payment only after reconciling a Credit Card account. A reconciled loan, line
    // of credit or other liability used to be paid off in full from here (Dr Truck Loan 20,000 /
    // Cr Checking); loans are paid through Loan Manager or Write Checks.
    if (!isCreditCardAccount(gl)) {
      throw validation(
        `"${gl.name}" is not a credit card account, so there is no credit card balance to pay. Pay a loan or other liability with Loan Manager or Write Checks.`,
      );
    }

    // QB "Write a check for the balance": the check comes from a bank account (the same rule as
    // Write Checks). Paying from Undeposited Funds left every payment in the Make Deposits list
    // while the account went negative; Inventory Asset moved the valuation's account; an expense
    // or another card is not a check at all.
    const [from] = await tx.db
      .select({ type: accounts.type, subtype: accounts.subtype, name: accounts.name })
      .from(accounts)
      .where(and(eq(accounts.id, pay.paymentAccountId), eq(accounts.companyId, tx.companyId)));
    if (!from) throw notFound('Payment account');
    if (!isBankAccount(from)) {
      throw validation(`"${from.name}" is not a bank account. Pay the credit card from a checking or savings (bank) account.`);
    }

    // p1 fx: a foreign-currency card's statement balance is in the card's currency.
    const cardCurrency = await foreignCurrencyOfAccount(tx, recon.glAccountId);
    if (cardCurrency) return payForeignCreditCard(tx, recon, gl.name, cardCurrency, pay);

    return payCreditCard(tx, {
      creditCardAccountId: recon.glAccountId,
      paymentAccountId: pay.paymentAccountId,
      amount: pay.amount ?? recon.statementBalance,
      date: payDate,
      reconciliationId,
      memo: pay.memo ?? `Credit card payment — ${gl.name}`,
    });
  });
}
