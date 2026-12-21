/**
 * Editing a transaction that has been cleared in a COMPLETED bank reconciliation.
 *
 * Strict accounting integrity policy:
 *  - Reconciled numbers (the reconciled bank/card account, the reconciled amount on that account,
 *    and the transaction date) are UNCONDITIONALLY LOCKED until Undo Reconciliation is performed.
 *    There is no "Change it anyway" override.
 *  - Everything else MAY be edited freely — including changing the expense/income/offset account(s)
 *    AND splitting a check/deposit/journal entry across as many accounts as desired, as long as the
 *    total matches the reconciled amount and the date + reconciled bank/card account stay unchanged.
 *
 * Two sanctioned mechanisms live here:
 *  1. rewriteReconciledOffsetsInPlace — for checks/expenses, deposits, transfers, vendor credits,
 *     and manual journal entries whose reconciled line(s) and date are preserved verbatim: uses
 *     `allowLedgerRewrite(tx, 'reclassify')` to replace ONLY the non-reconciled offset lines in
 *     place on the existing journal entry. The entry id, entry number, date, and every reconciled
 *     `journal_entry_lines` row remain completely untouched; DB triggers update all affected
 *     `accounts.balance` values and validate debits == credits at COMMIT.
 *  2. armReconciledRepost / confirmReconciledRepost — for subledger-applied documents whose new
 *     posting is computed only after rolling back applications (bill payments re-applied to other
 *     bills for the same total, customer payments re-applied, sales receipts recategorized).
 *     Date changes are refused immediately; after re-posting, every reconciled line must match
 *     the original account, side, home amount, and foreign amount verbatim — otherwise the throw
 *     rolls the entire database transaction back.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import Decimal from 'decimal.js';
import {
  accounts,
  bankAccounts,
  classes,
  journalEntries,
  journalEntryLines,
  journalItemApplications,
  reconciliationChanges,
  reconciliationItems,
  reconciliations,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, notFound, validation, writeAudit } from './_base';
import {
  allowLedgerRewrite,
  assertBalanced,
  assertControlAccountNames,
  JOURNAL_ENTITY_TYPES,
  type PostingLine,
} from './posting';
import { foreignCode, foreignLineColumns, homeCode } from './fxLines';
import { activeCopy } from './accountantCopy/guard';
import { assertPeriodOpen, recordClosingDateException } from './fiscalPeriods';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ReconciledLockReason = 'date' | 'amount' | 'account';

export interface EntryReconciliationStatus {
  isReconciled: true;
  reconciliationId: string;
  statementDate: string;
  bankAccountId: string;
  glAccountId: string;
  glAccountName: string;
  reconciledAmount: string;
  reconciledLines: Array<{
    lineId: string;
    accountId: string;
    accountName: string;
    debit: string | null;
    credit: string | null;
    foreignAmount: string | null;
    reconciliationId: string;
    statementDate: string;
  }>;
}

/**
 * Unconditional refusal when an edit attempts to change the date, reconciled amount, or
 * reconciled bank/card account of a cleared transaction. No "Change it anyway" retry is offered:
 * the user must undo the reconciliation first (or keep the date, bank/card account, and total
 * matching the reconciled amount).
 */
export function reconciledLockedError(
  what: string,
  entryId: string,
  reason: ReconciledLockReason,
  statementDate?: Date | string | null,
): ServiceError {
  const stmt =
    statementDate != null
      ? ` (reconciled on statement dated ${
          statementDate instanceof Date ? statementDate.toISOString().slice(0, 10) : String(statementDate).slice(0, 10)
        })`
      : '';
  let message: string;
  if (reason === 'date') {
    message = `This ${what} has been reconciled${stmt}. Its date is locked and cannot be changed until you undo the reconciliation first.`;
  } else if (reason === 'account') {
    message = `This ${what} has been reconciled${stmt}. Its reconciled bank or credit card account is locked and cannot be changed until you undo the reconciliation first. You can still change or split its category accounts as long as the total matches the reconciled amount.`;
  } else {
    message = `This ${what} has been reconciled${stmt}. Its reconciled amount is locked and cannot be changed until you undo the reconciliation first. You can still recategorize or split it across multiple accounts as long as the total matches the reconciled amount.`;
  }
  return new ServiceError('CONFLICT', message, {
    reconciledLocked: true,
    reconciledEdit: true,
    entryId,
    reason,
  });
}

/** Kept as an alias for callers that previously imported reconciledEditWarning. */
export function reconciledEditWarning(what: string, entryId: string): ServiceError {
  return reconciledLockedError(what, entryId, 'amount');
}

interface ReconciledLine {
  lineId: string;
  accountId: string;
  accountName: string;
  debit: string | null;
  credit: string | null;
  foreignAmount: string | null;
  reconciliationId: string;
  statementDate: Date;
  bankAccountId: string;
  glType: string;
  currency: string | null;
  date: Date;
  entryNumber: number | null;
  description: string | null;
  sourceRef: string | null;
}

async function reconciledLinesOf(ctx: ServiceContext, entryId: string): Promise<ReconciledLine[]> {
  return ctx.db
    .select({
      lineId: journalEntryLines.id,
      accountId: journalEntryLines.accountId,
      accountName: accounts.name,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      foreignAmount: journalEntryLines.foreignAmount,
      reconciliationId: reconciliationItems.reconciliationId,
      statementDate: reconciliations.statementDate,
      bankAccountId: reconciliations.bankAccountId,
      glType: accounts.type,
      currency: accounts.currency,
      date: journalEntries.date,
      entryNumber: journalEntries.entryNumber,
      description: journalEntries.description,
      sourceRef: journalEntries.sourceRef,
    })
    .from(reconciliationItems)
    .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
    .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(
      and(
        eq(journalEntryLines.journalEntryId, entryId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(reconciliationItems.isCleared, true),
        eq(reconciliations.status, 'completed'),
      ),
    );
}

/**
 * Reconciliation status for a document's posted journal entry (null when not cleared in any
 * completed reconciliation). Attached to GET responses so edit forms can display a Reconciled
 * banner, lock date + reconciled bank/card account, and enforce the reconciled total on splits.
 */
export async function getEntryReconciliationStatus(
  ctx: ServiceContext,
  entryId: string | null | undefined,
): Promise<EntryReconciliationStatus | null> {
  if (!entryId) return null;
  const rows = await reconciledLinesOf(ctx, entryId);
  if (rows.length === 0) return null;
  const home = await homeCode(ctx);
  const primary = rows[0];
  const foreign = !!foreignCode(primary.currency, home);
  const amt = statementAmount(primary, primary.glType, foreign).abs();
  return {
    isReconciled: true,
    reconciliationId: primary.reconciliationId,
    statementDate: primary.statementDate.toISOString().slice(0, 10),
    bankAccountId: primary.bankAccountId,
    glAccountId: primary.accountId,
    glAccountName: primary.accountName,
    reconciledAmount: toAmountString(amt),
    reconciledLines: rows.map((r) => ({
      lineId: r.lineId,
      accountId: r.accountId,
      accountName: r.accountName,
      debit: r.debit,
      credit: r.credit,
      foreignAmount: r.foreignAmount,
      reconciliationId: r.reconciliationId,
      statementDate: r.statementDate.toISOString().slice(0, 10),
    })),
  };
}

/**
 * A line's amount in statement terms (bank / asset: money in +, money out -; card / liability:
 * charge +, payment -), in the account's own currency for a foreign-currency account (as reconciled).
 */
function statementAmount(
  l: { debit?: string | number | null; credit?: string | number | null; foreignAmount?: string | number | null },
  glType: string,
  foreign: boolean,
): Decimal {
  const d = Money.of(l.debit ?? 0);
  const c = Money.of(l.credit ?? 0);
  let debit = d;
  let credit = c;
  if (foreign && l.foreignAmount != null && String(l.foreignAmount).trim() !== '') {
    const f = Money.of(l.foreignAmount).abs();
    if (d.greaterThan(0)) debit = f;
    else credit = f;
  }
  return glType === 'liability' ? credit.minus(debit) : debit.minus(credit);
}

function sameSideAndAmount(
  a: { debit?: string | number | null; credit?: string | number | null },
  b: { debit?: string | number | null; credit?: string | number | null },
): boolean {
  return (
    Money.round2(a.debit ?? 0).equals(Money.round2(b.debit ?? 0)) &&
    Money.round2(a.credit ?? 0).equals(Money.round2(b.credit ?? 0))
  );
}

function sameDay(a: Date, b: Date): boolean {
  return new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}

/**
 * Check whether an edit preserves the entry's date and every reconciled line verbatim.
 * Returns matched index mapping on success, or throws CONFLICT (reconciledLocked) on any violation.
 */
async function matchReconciledLinesOrThrow(
  ctx: ServiceContext,
  reconciled: ReconciledLine[],
  params: { entryId: string; date?: Date | null; lines: ReadonlyArray<PostingLine>; what: string },
): Promise<Map<string, number>> {
  const copy = await activeCopy(ctx.db, ctx.companyId);
  if (copy?.side === 'accountant') {
    throw new ServiceError(
      'FORBIDDEN',
      `This ${params.what} was cleared in your client's bank reconciliation, so its amount, accounts and date can't be changed in an Accountant's Copy (the change could not be sent back while the statement stays reconciled). You can still change the memo, payee or number.`,
      { accountantCopy: true, side: copy.side, reconciled: true },
    );
  }

  if (params.date && !sameDay(reconciled[0].date, params.date)) {
    throw reconciledLockedError(params.what, params.entryId, 'date', reconciled[0].statementDate);
  }

  const home = await homeCode(ctx);
  const used = new Set<number>();
  const matched = new Map<string, number>();

  for (const r of reconciled) {
    const foreign = !!foreignCode(r.currency, home);
    const idx = params.lines.findIndex(
      (n, i) =>
        !used.has(i) &&
        n.accountId === r.accountId &&
        sameSideAndAmount(n, r) &&
        (!foreign || statementAmount(n, r.glType, true).equals(statementAmount(r, r.glType, true))),
    );
    if (idx < 0) {
      const sameAccount = params.lines.some((n, i) => !used.has(i) && n.accountId === r.accountId);
      throw reconciledLockedError(
        params.what,
        params.entryId,
        sameAccount ? 'amount' : 'account',
        r.statementDate,
      );
    }
    used.add(idx);
    matched.set(r.lineId, idx);
  }
  return matched;
}

/**
 * True when this transaction armed the void of `entryId` (prepareReconciledRepost or
 * armReconciledRepost ran for it in the same database transaction). posting.voidJournalEntry lets
 * such an entry go although it has reconciled lines.
 */
export async function isReconciledRepostArmed(ctx: ServiceContext, entryId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: reconciliationChanges.id })
    .from(reconciliationChanges)
    .where(
      and(
        eq(reconciliationChanges.companyId, ctx.companyId),
        eq(reconciliationChanges.oldEntryId, entryId),
        eq(reconciliationChanges.changeType, 'pending'),
        sql`${reconciliationChanges.txId} = txid_current()::text`,
      ),
    )
    .limit(1);
  return Boolean(row);
}

/**
 * Check reconciled locks before voiding + re-posting an entry.
 * Unconditionally refuses any edit that changes the date, reconciled bank/card account, or
 * reconciled amount (regardless of `allowReconciledEdit`). When every reconciled line and the date
 * are preserved verbatim, arms the void+carry for this transaction.
 */
export async function prepareReconciledRepost(
  ctx: ServiceContext,
  params: {
    entryId: string | null | undefined;
    date?: Date | null;
    lines: ReadonlyArray<PostingLine>;
    what: string;
    allowReconciledEdit?: boolean | null;
  },
): Promise<void> {
  if (!params.entryId) return;
  const reconciled = await reconciledLinesOf(ctx, params.entryId);
  if (reconciled.length === 0) return;
  if (await isReconciledRepostArmed(ctx, params.entryId)) return;

  await matchReconciledLinesOrThrow(ctx, reconciled, {
    entryId: params.entryId,
    date: params.date,
    lines: params.lines,
    what: params.what,
  });

  const home = await homeCode(ctx);
  await ctx.db.insert(reconciliationChanges).values(
    reconciled.map((r) => ({
      companyId: ctx.companyId,
      reconciliationId: r.reconciliationId,
      bankAccountId: r.bankAccountId,
      oldEntryId: params.entryId!,
      oldLineId: r.lineId,
      transactionDate: r.date,
      entryNumber: r.entryNumber,
      description: r.description,
      sourceRef: r.sourceRef ? r.sourceRef.slice(0, 100) : null,
      reconciledAmount: toAmountString(statementAmount(r, r.glType, !!foreignCode(r.currency, home))),
      changeType: 'pending',
      txId: sql<string>`txid_current()::text`,
      createdBy: ctx.userId,
    })),
  );
}

/**
 * Rewrite ONLY the non-reconciled offset lines of an existing posted journal entry in place,
 * keeping `journal_entries.id`, `entry_number`, `date`, and every reconciled `journal_entry_lines`
 * row completely untouched.
 *
 * Returns `false` if `entryId` has no completed reconciled lines (caller proceeds with its normal
 * void + repost path). Throws `CONFLICT` (`reconciledLocked: true`) if the date, reconciled
 * bank/card account, or reconciled amount changed. Otherwise rewrites the non-reconciled lines
 * (supporting 1-to-N multi-account splits totaling the exact reconciled amount) and returns `true`.
 *
 * Must be called inside a database transaction (`inTransaction`).
 */
export async function rewriteReconciledOffsetsInPlace(
  tx: ServiceContext,
  params: {
    entryId: string | null | undefined;
    date: Date;
    lines: PostingLine[];
    description: string;
    reference?: string | null;
    isAdjusting?: boolean;
    sourceRef?: string | null;
    currency?: string | null;
    exchangeRate?: string | number | { toString(): string } | null;
    what: string;
    /** Accepted for schema compatibility; unconditionally ignored (reconciled date/amount/account cannot be bypassed). */
    allowReconciledEdit?: boolean | null;
  },
): Promise<boolean> {
  if (!params.entryId) return false;
  const reconciled = await reconciledLinesOf(tx, params.entryId);
  if (reconciled.length === 0) return false;

  const [entry] = await tx.db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, params.entryId), eq(journalEntries.companyId, tx.companyId)));
  if (!entry || entry.status !== 'posted') return false;

  // 1. Enforce strict reconciled lock: date + every reconciled line must be preserved verbatim.
  const matchedReconciled = await matchReconciledLinesOrThrow(tx, reconciled, {
    entryId: params.entryId,
    date: params.date,
    lines: params.lines,
    what: params.what,
  });

  // 2. Enforce closing-date lock (since we don't call voidJournalEntry / postJournalEntry).
  const periodCheck = await assertPeriodOpen(tx, entry.date, {
    sourceRef: entry.sourceRef ?? params.sourceRef ?? null,
    movable: false,
  });

  // 3. Validate all submitted lines identically to postJournalEntry.
  assertBalanced(params.lines);
  const accountIds = [...new Set(params.lines.map((l) => l.accountId))];
  const accountRows = await tx.db
    .select({
      id: accounts.id,
      type: accounts.type,
      subtype: accounts.subtype,
      name: accounts.name,
      currency: accounts.currency,
    })
    .from(accounts)
    .where(and(eq(accounts.companyId, tx.companyId), inArray(accounts.id, accountIds)));
  const acctById = new Map(accountRows.map((a) => [a.id, a]));
  for (const id of accountIds) {
    if (!acctById.has(id)) throw notFound(`Account ${id}`);
  }
  const nonPosting = accountRows.find((a) => a.subtype === 'non_posting');
  if (nonPosting) {
    throw validation(
      `"${nonPosting.name}" is a non-posting account (used for estimates and purchase orders) and cannot be used in a transaction.`,
    );
  }
  const classIds = [...new Set(params.lines.map((l) => l.classId).filter((c): c is string => Boolean(c)))];
  if (classIds.length) {
    const badFormat = classIds.find((c) => typeof c !== 'string' || !UUID_RE.test(c));
    const found = badFormat
      ? []
      : await tx.db
          .select({ id: classes.id })
          .from(classes)
          .where(and(eq(classes.companyId, tx.companyId), inArray(classes.id, classIds)));
    const known = new Set(found.map((c) => c.id));
    const missing = badFormat ?? classIds.find((c) => !known.has(c));
    if (missing) {
      const lineIdx = params.lines.findIndex((l) => l.classId === missing) + 1;
      throw validation(`Line ${lineIdx}: that class does not exist in this company.`);
    }
  }
  for (const [i, l] of params.lines.entries()) {
    if (Boolean(l.entityType) !== Boolean(l.entityId)) {
      throw validation(`Line ${i + 1}: a name needs both its kind and its id.`);
    }
    if (l.entityType && !JOURNAL_ENTITY_TYPES.includes(l.entityType)) {
      throw validation(`Line ${i + 1}: unknown name kind "${l.entityType}".`);
    }
    if (l.entityId && !UUID_RE.test(l.entityId)) {
      throw validation(`Line ${i + 1}: that name was not found.`);
    }
  }
  assertControlAccountNames(
    { lines: params.lines, sourceRef: params.sourceRef ?? entry.sourceRef ?? undefined },
    accountRows,
  );
  const fxCols = await foreignLineColumns(
    tx,
    {
      lines: params.lines,
      currency: params.currency ?? null,
      exchangeRate: params.exchangeRate == null ? null : String(params.exchangeRate),
    },
    new Map(accountRows.map((a) => [a.id, a.currency ?? null])),
  );

  // 4. Identify non-reconciled existing lines to replace.
  const existingLines = await tx.db
    .select()
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, entry.id));
  const reconciledLineIds = new Set(reconciled.map((r) => r.lineId));
  const oldNonReconciled = existingLines.filter((l) => !reconciledLineIds.has(l.id));
  const oldNonReconciledIds = oldNonReconciled.map((l) => l.id);

  // Guard: refuse to delete an offset A/R or A/P line that already has payments/credits applied.
  if (oldNonReconciledIds.length > 0) {
    const [applied] = await tx.db
      .select({ id: journalItemApplications.id })
      .from(journalItemApplications)
      .where(
        and(
          eq(journalItemApplications.companyId, tx.companyId),
          inArray(journalItemApplications.journalLineId, oldNonReconciledIds),
        ),
      )
      .limit(1);
    if (applied) {
      throw new ServiceError(
        'CONFLICT',
        `This ${params.what} can't be recategorized because payments or credits were applied to its customer or vendor lines. Remove those first.`,
      );
    }
  }

  // Capture any in-progress reconciliation ticks on non-reconciled lines and detach non-completed
  // reconciliation_items rows before deleting those lines (FK is ON DELETE NO ACTION).
  const inProgressTicks: Array<{
    reconciliationId: string;
    accountId: string;
    debit: string | null;
    credit: string | null;
    foreignAmount: string | null;
    statementDate: Date;
  }> = [];
  if (oldNonReconciledIds.length > 0) {
    const oldReconItems = await tx.db
      .select({
        itemId: reconciliationItems.id,
        reconciliationId: reconciliationItems.reconciliationId,
        isCleared: reconciliationItems.isCleared,
        status: reconciliations.status,
        statementDate: reconciliations.statementDate,
        accountId: journalEntryLines.accountId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        foreignAmount: journalEntryLines.foreignAmount,
      })
      .from(reconciliationItems)
      .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
      .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
      .where(inArray(reconciliationItems.journalEntryLineId, oldNonReconciledIds));

    for (const r of oldReconItems) {
      if (r.status === 'in_progress' && r.isCleared) {
        inProgressTicks.push({
          reconciliationId: r.reconciliationId,
          accountId: r.accountId,
          debit: r.debit,
          credit: r.credit,
          foreignAmount: r.foreignAmount,
          statementDate: r.statementDate,
        });
      }
    }
    if (oldReconItems.length > 0) {
      await tx.db
        .delete(reconciliationItems)
        .where(inArray(reconciliationItems.id, oldReconItems.map((r) => r.itemId)));
    }
  }

  // 5. Authorize sanctioned ledger rewrite (DB triggers update accounts.balance and verify
  //    debits == credits at COMMIT).
  await allowLedgerRewrite(tx, 'reclassify');

  if (oldNonReconciledIds.length > 0) {
    await tx.db
      .delete(journalEntryLines)
      .where(inArray(journalEntryLines.id, oldNonReconciledIds));
  }

  // Update memo only on the kept reconciled line(s) if changed (amounts/accounts untouched).
  const matchedIndices = new Set(matchedReconciled.values());
  for (const r of reconciled) {
    const idx = matchedReconciled.get(r.lineId)!;
    const newMemo = params.lines[idx].memo ?? null;
    const existingLine = existingLines.find((l) => l.id === r.lineId);
    if (existingLine && (existingLine.memo ?? null) !== newMemo) {
      await tx.db
        .update(journalEntryLines)
        .set({ memo: newMemo })
        .where(eq(journalEntryLines.id, r.lineId));
    }
  }

  // Insert the replacement non-reconciled offset lines (supports 1-to-N multi-account splits).
  const newOffsetPayload = params.lines
    .map((l, i) => ({ l, i }))
    .filter(({ i }) => !matchedIndices.has(i))
    .map(({ l, i }) => ({
      journalEntryId: entry.id,
      accountId: l.accountId,
      debit: l.debit != null && Money.gt(l.debit, 0) ? toAmountString(l.debit) : null,
      credit: l.credit != null && Money.gt(l.credit, 0) ? toAmountString(l.credit) : null,
      memo: l.memo ?? null,
      classId: l.classId ?? null,
      entityType: l.entityType ?? null,
      entityId: l.entityType ? (l.entityId ?? null) : null,
      ...fxCols[i],
    }));

  const insertedOffsets =
    newOffsetPayload.length > 0
      ? await tx.db.insert(journalEntryLines).values(newOffsetPayload).returning({
          id: journalEntryLines.id,
          accountId: journalEntryLines.accountId,
          debit: journalEntryLines.debit,
          credit: journalEntryLines.credit,
          foreignAmount: journalEntryLines.foreignAmount,
        })
      : [];

  // Carry any in-progress reconciliation ticks on non-reconciled lines that kept their exact values.
  if (inProgressTicks.length > 0 && insertedOffsets.length > 0) {
    const sameVal = (a: string | number | null | undefined, b: string | number | null | undefined) =>
      Money.of(a ?? 0).equals(Money.of(b ?? 0));
    const entryDay = entry.date.toISOString().slice(0, 10);
    const usedNew = new Set<string>();
    for (const t of inProgressTicks) {
      if (entryDay > t.statementDate.toISOString().slice(0, 10)) continue;
      const match = insertedOffsets.find(
        (n) =>
          !usedNew.has(n.id) &&
          n.accountId === t.accountId &&
          sameVal(n.debit, t.debit) &&
          sameVal(n.credit, t.credit) &&
          sameVal(n.foreignAmount, t.foreignAmount),
      );
      if (match) {
        usedNew.add(match.id);
        await tx.db.insert(reconciliationItems).values({
          reconciliationId: t.reconciliationId,
          journalEntryLineId: match.id,
          isCleared: true,
          clearedDate: new Date(),
        });
      }
    }
  }

  // Update entry header (description, reference, optional isAdjusting; date stays untouched).
  await tx.db
    .update(journalEntries)
    .set({
      description: params.description,
      ...(params.reference !== undefined ? { reference: params.reference } : {}),
      ...(params.isAdjusting !== undefined ? { isAdjusting: params.isAdjusting } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(journalEntries.id, entry.id), eq(journalEntries.companyId, tx.companyId)));

  // Audit & closing-date exception logging.
  await writeAudit(tx, {
    action: 'update',
    entityType: 'journal_entry',
    entityId: entry.id,
    oldValues: {
      entryNumber: entry.entryNumber,
      date: entry.date,
      description: entry.description,
      reference: entry.reference,
      lines: existingLines.map((l) => ({
        accountId: l.accountId,
        debit: l.debit,
        credit: l.credit,
        classId: l.classId,
        entityType: l.entityType,
        entityId: l.entityId,
        memo: l.memo,
      })),
    },
    newValues: {
      reclassifiedInPlace: true,
      entryNumber: entry.entryNumber,
      date: entry.date,
      description: params.description,
      reference: params.reference !== undefined ? params.reference : entry.reference,
      lines: params.lines.map((l) => ({
        accountId: l.accountId,
        debit: l.debit != null && Money.gt(l.debit, 0) ? toAmountString(l.debit) : null,
        credit: l.credit != null && Money.gt(l.credit, 0) ? toAmountString(l.credit) : null,
        classId: l.classId ?? null,
        entityType: l.entityType ?? null,
        entityId: l.entityType ? (l.entityId ?? null) : null,
        memo: l.memo ?? null,
      })),
    },
  });

  await recordClosingDateException(tx, periodCheck, {
    entryId: entry.id,
    operation: 'edit',
    transactionDate: entry.date,
    entryNumber: entry.entryNumber,
    description: params.description,
    sourceRef: entry.sourceRef ?? params.sourceRef ?? null,
  });

  return true;
}

/**
 * A line ticked in a reconciliation still IN PROGRESS keeps its tick when the transaction is
 * edited (void + re-post): the tick moves onto the matching new line (same account, same amounts).
 * Left on the voided line it silently dropped out of the cleared balance (QB keeps the mark).
 */
async function carryInProgressTicks(
  ctx: ServiceContext,
  oldEntryId: string,
  newEntryId: string | null | undefined,
): Promise<void> {
  if (!newEntryId) return;
  const ticks = await ctx.db
    .select({
      itemId: reconciliationItems.id,
      accountId: journalEntryLines.accountId,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      foreignAmount: journalEntryLines.foreignAmount,
      statementDate: reconciliations.statementDate,
    })
    .from(reconciliationItems)
    .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
    .innerJoin(journalEntryLines, eq(reconciliationItems.journalEntryLineId, journalEntryLines.id))
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(
      and(
        eq(journalEntryLines.journalEntryId, oldEntryId),
        eq(journalEntries.companyId, ctx.companyId),
        eq(reconciliations.status, 'in_progress'),
        eq(reconciliationItems.isCleared, true),
      ),
    );
  if (ticks.length === 0) return;
  const fresh = await ctx.db
    .select({
      id: journalEntryLines.id,
      accountId: journalEntryLines.accountId,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      foreignAmount: journalEntryLines.foreignAmount,
      date: journalEntries.date,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(eq(journalEntryLines.journalEntryId, newEntryId), eq(journalEntries.companyId, ctx.companyId)));
  const same = (a: string | number | null | undefined, b: string | number | null | undefined) =>
    Money.of(a ?? 0).equals(Money.of(b ?? 0));
  const used = new Set<string>();
  for (const t of ticks) {
    const day = (x: Date) => x.toISOString().slice(0, 10);
    const match = fresh.find(
      (l) =>
        !used.has(l.id) &&
        l.accountId === t.accountId &&
        same(l.debit, t.debit) &&
        same(l.credit, t.credit) &&
        same(l.foreignAmount, t.foreignAmount) &&
        day(l.date) <= day(t.statementDate),
    );
    if (!match) continue;
    used.add(match.id);
    await ctx.db
      .update(reconciliationItems)
      .set({ journalEntryLineId: match.id })
      .where(eq(reconciliationItems.id, t.itemId));
  }
}

export async function carryReconciledLines(
  ctx: ServiceContext,
  params: { oldEntryId: string | null | undefined; newEntryId: string | null | undefined },
): Promise<{ changed: boolean; reason?: ReconciledLockReason; statementDate?: Date }> {
  if (!params.oldEntryId) return { changed: false };
  await carryInProgressTicks(ctx, params.oldEntryId, params.newEntryId);
  const pending = await ctx.db
    .select({
      id: reconciliationChanges.id,
      reconciliationId: reconciliationChanges.reconciliationId,
      bankAccountId: reconciliationChanges.bankAccountId,
      oldLineId: reconciliationChanges.oldLineId,
      transactionDate: reconciliationChanges.transactionDate,
      reconciledAmount: reconciliationChanges.reconciledAmount,
      statementDate: reconciliations.statementDate,
      glAccountId: bankAccounts.accountId,
      glType: accounts.type,
      currency: accounts.currency,
    })
    .from(reconciliationChanges)
    .innerJoin(reconciliations, eq(reconciliationChanges.reconciliationId, reconciliations.id))
    .innerJoin(bankAccounts, eq(reconciliationChanges.bankAccountId, bankAccounts.id))
    .innerJoin(accounts, eq(bankAccounts.accountId, accounts.id))
    .where(
      and(
        eq(reconciliationChanges.companyId, ctx.companyId),
        eq(reconciliationChanges.oldEntryId, params.oldEntryId),
        eq(reconciliationChanges.changeType, 'pending'),
        sql`${reconciliationChanges.txId} = txid_current()::text`,
      ),
    );
  if (pending.length === 0) return { changed: false };

  let changed = false;
  let reason: ReconciledLockReason | undefined;
  let statementDate: Date | undefined;

  const newEntryDate = params.newEntryId
    ? (
        await ctx.db
          .select({ date: journalEntries.date })
          .from(journalEntries)
          .where(and(eq(journalEntries.id, params.newEntryId), eq(journalEntries.companyId, ctx.companyId)))
          .limit(1)
      )[0]?.date
    : null;

  const oldLineIds = pending.map((p) => p.oldLineId).filter((x): x is string => Boolean(x));
  const oldLinesMap = new Map<string, { debit: string | null; credit: string | null }>();
  if (oldLineIds.length > 0) {
    const rows = await ctx.db
      .select({ id: journalEntryLines.id, debit: journalEntryLines.debit, credit: journalEntryLines.credit })
      .from(journalEntryLines)
      .where(inArray(journalEntryLines.id, oldLineIds));
    for (const r of rows) oldLinesMap.set(r.id, r);
  }

  const newLines = params.newEntryId
    ? await ctx.db
        .select({
          id: journalEntryLines.id,
          accountId: journalEntryLines.accountId,
          debit: journalEntryLines.debit,
          credit: journalEntryLines.credit,
          foreignAmount: journalEntryLines.foreignAmount,
        })
        .from(journalEntryLines)
        .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(and(eq(journalEntryLines.journalEntryId, params.newEntryId), eq(journalEntries.companyId, ctx.companyId)))
    : [];
  const home = await homeCode(ctx);
  const used = new Set<string>();
  for (const p of pending) {
    if (newEntryDate && p.transactionDate && !sameDay(p.transactionDate, newEntryDate)) {
      changed = true;
      reason = reason ?? 'date';
      statementDate = statementDate ?? p.statementDate;
    }
    const foreign = !!foreignCode(p.currency, home);
    const old = Money.of(p.reconciledAmount);
    const oldLine = p.oldLineId ? oldLinesMap.get(p.oldLineId) : undefined;
    const candidates = newLines.filter((l) => l.accountId === p.glAccountId && !used.has(l.id));
    const match =
      candidates.find((l) => statementAmount(l, p.glType, foreign).isNegative() === old.isNegative()) ?? candidates[0];
    if (match) {
      used.add(match.id);
      const amount = statementAmount(match, p.glType, foreign);
      const effect = Money.round2(amount.minus(old));
      const homeChanged = oldLine ? !sameSideAndAmount(match, oldLine) : false;
      if (!effect.isZero() || homeChanged) {
        changed = true;
        reason = reason ?? 'amount';
        statementDate = statementDate ?? p.statementDate;
      }
      await ctx.db.insert(reconciliationItems).values({
        reconciliationId: p.reconciliationId,
        journalEntryLineId: match.id,
        isCleared: true,
        clearedDate: new Date(),
      });
      await ctx.db
        .update(reconciliationChanges)
        .set({
          newEntryId: params.newEntryId ?? null,
          newLineId: match.id,
          newAmount: toAmountString(amount),
          effect: toAmountString(effect),
          changeType: effect.isZero() && !homeChanged ? 'unchanged' : 'amount',
          txId: null,
        })
        .where(eq(reconciliationChanges.id, p.id));
    } else {
      changed = true;
      reason = reason ?? 'account';
      statementDate = statementDate ?? p.statementDate;
      await ctx.db
        .update(reconciliationChanges)
        .set({
          newEntryId: params.newEntryId ?? null,
          newAmount: '0.00',
          effect: toAmountString(old.negated()),
          changeType: 'removed',
          txId: null,
        })
        .where(eq(reconciliationChanges.id, p.id));
    }
  }
  return { changed, reason, statementDate };
}

/**
 * For documents whose new posting is only built after the old one is undone (a sales receipt, a
 * received payment, a bill payment re-applied to its bills):
 *  - Refuses immediately if the date changed on a reconciled entry or in an Accountant's Copy.
 *  - Arms the void of `entryId` inside this transaction so the subledger can re-post; then
 *    `confirmReconciledRepost` unconditionally verifies that every reconciled bank/card line kept
 *    its exact account, side, home amount, and foreign amount (rolling back on any mismatch).
 */
export async function armReconciledRepost(
  ctx: ServiceContext,
  params: { entryId: string | null | undefined; newDate?: Date | null; what: string },
): Promise<void> {
  if (!params.entryId) return;
  const reconciled = await reconciledLinesOf(ctx, params.entryId);
  if (reconciled.length === 0) return;
  if (await isReconciledRepostArmed(ctx, params.entryId)) return;

  const copy = await activeCopy(ctx.db, ctx.companyId);
  if (copy?.side === 'accountant') {
    throw new ServiceError(
      'FORBIDDEN',
      `This ${params.what} was cleared in your client's bank reconciliation, so its amount, accounts and date can't be changed in an Accountant's Copy (the change could not be sent back while the statement stays reconciled). You can still change the memo, payee or number.`,
      { accountantCopy: true, side: copy.side, reconciled: true },
    );
  }
  if (params.newDate && !sameDay(reconciled[0].date, params.newDate)) {
    throw reconciledLockedError(params.what, params.entryId, 'date', reconciled[0].statementDate);
  }

  const home = await homeCode(ctx);
  await ctx.db.insert(reconciliationChanges).values(
    reconciled.map((r) => ({
      companyId: ctx.companyId,
      reconciliationId: r.reconciliationId,
      bankAccountId: r.bankAccountId,
      oldEntryId: params.entryId!,
      oldLineId: r.lineId,
      transactionDate: r.date,
      entryNumber: r.entryNumber,
      description: r.description,
      sourceRef: r.sourceRef ? r.sourceRef.slice(0, 100) : null,
      reconciledAmount: toAmountString(statementAmount(r, r.glType, !!foreignCode(r.currency, home))),
      changeType: 'pending',
      txId: sql<string>`txid_current()::text`,
      createdBy: ctx.userId,
    })),
  );
}

/**
 * After posting the new entry of an edit armed with `armReconciledRepost`: carries the reconciled
 * marks over, and UNCONDITIONALLY refuses (rolling back the whole transaction) if the date,
 * reconciled bank/card account, or reconciled amount changed. An edit that preserves the date and
 * bank line verbatim (e.g., re-applying a bill payment to other bills for the same total, or
 * recategorizing a sales receipt's income account) succeeds cleanly with zero discrepancy.
 */
export async function confirmReconciledRepost(
  ctx: ServiceContext,
  params: {
    oldEntryId: string | null | undefined;
    newEntryId: string | null | undefined;
    what: string;
    allowReconciledEdit?: boolean | null;
  },
): Promise<void> {
  const { changed, reason, statementDate } = await carryReconciledLines(ctx, params);
  if (changed) {
    throw reconciledLockedError(params.what, params.oldEntryId!, reason ?? 'amount', statementDate);
  }
}

/** Line ids of a reconciliation that were carried onto it by a later edit (not reconciled as such). */
export async function carriedLineIds(ctx: ServiceContext, reconciliationIds: string[]): Promise<Set<string>> {
  if (reconciliationIds.length === 0) return new Set();
  const rows = await ctx.db
    .select({ lineId: reconciliationChanges.newLineId })
    .from(reconciliationChanges)
    .where(
      and(
        eq(reconciliationChanges.companyId, ctx.companyId),
        inArray(reconciliationChanges.reconciliationId, reconciliationIds),
      ),
    );
  return new Set(rows.map((r) => r.lineId).filter((x): x is string => !!x));
}
