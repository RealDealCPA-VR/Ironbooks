/**
 * Shared rules for editing a SAVED purchase / banking document that already posted to the GL
 * (QB "edit any saved transaction" for checks, bill payments, vendor credits, deposits,
 * transfers, item receipts).
 *
 * The sanctioned edit pattern (the same one updateBill / updateInvoice use) is:
 *   void the document's journal entry (voidJournalEntry: closing date + reconciliation guards)
 *   -> rewrite the document -> post a fresh entry (postJournalEntry: closing date on the NEW date)
 * all inside ONE transaction, so the books are never observed half-edited.
 *
 * Two refinements live here:
 *  1. When the edit does not change the ledger at all (same date and the same multiset of
 *     account / debit / credit / class lines) the entry is left untouched and only the
 *     document header changes. That is what lets a user fix the memo or payee of a check that
 *     has already been cleared in a bank reconciliation.
 *     Even a ledger-neutral edit of a transaction dated on/before the closing date needs the
 *     closing-date password (QB: any change to a closed-period transaction), and is recorded on
 *     the Closing Date Exception report — see assertClosedPeriodEdit.
 *  2. A ledger-changing edit of an entry that has a line cleared in a COMPLETED reconciliation
 *     gives QB's warning; once the user confirms (allowReconciledEdit) it is re-posted and stays
 *     reconciled at its new amount, with the change on the Previous Reconciliation Discrepancy
 *     report (reconciledEdits.ts). An edit that keeps the reconciled lines as they are needs no
 *     confirmation.
 */
import { and, eq, or, sql } from 'drizzle-orm';
import { auditLogs, companies, journalEntries, journalEntryLines } from '@/lib/db/schema';
import { Money } from '@/lib/money';
import { type ServiceContext, ServiceError } from './_base';
import type { PostingLine } from './posting';
import { assertPeriodOpen, recordClosingDateException } from './fiscalPeriods';
import { prepareReconciledRepost } from './reconciledEdits';

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CONDENSE_DESC_RE = /\(condensed through (\d{4}-\d{2}-\d{2})\)/;

/**
 * Latest Condense Data cutoff date ('YYYY-MM-DD', exclusive: entries dated strictly before this
 * date were summarized) recorded for this company, or null if Condense Data has never run.
 * Checks companies.settings.condensedBeforeDate, audit_logs (entity_type = 'condense'), and
 * condense summary journal entries so files condensed by earlier versions or with pruned audit
 * logs are still detected.
 */
export async function condensedBeforeDate(
  ctx: Pick<ServiceContext, 'db' | 'companyId'>,
): Promise<string | null> {
  let latest: string | null = null;
  const consider = (d: unknown) => {
    if (typeof d === 'string' && ISO_DAY_RE.test(d) && (!latest || d > latest)) latest = d;
  };

  const [co] = await ctx.db
    .select({ settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, ctx.companyId));
  consider((co?.settings as Record<string, unknown> | null)?.condensedBeforeDate);

  const [auditRow] = await ctx.db
    .select({ maxDate: sql<string | null>`MAX(${auditLogs.newValues}->>'beforeDate')` })
    .from(auditLogs)
    .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'condense')));
  consider(auditRow?.maxDate);

  const summaryRows = await ctx.db
    .select({ date: journalEntries.date, description: journalEntries.description })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        or(
          sql`COALESCE(${journalEntries.sourceRef}, '') LIKE 'condense:%'`,
          sql`COALESCE(${journalEntries.reference}, '') LIKE 'condense:%'`,
        ),
      ),
    );
  for (const row of summaryRows) {
    const match = row.description?.match(CONDENSE_DESC_RE);
    if (match) {
      consider(match[1]);
    } else if (row.date) {
      consider(new Date(new Date(row.date).getTime() + 86_400_000).toISOString().slice(0, 10));
    }
  }

  return latest;
}

/**
 * True when a non-draft posting document has no linked GL entry (`postedEntryId == null`) and is
 * dated on or before the company's Condense Data cutoff — meaning Condense Data summarized its
 * entry away. Do not call for documents that legitimately never post (draft invoices, credits-only
 * $0 customer payments, or non-posting payroll YTD adjustments).
 */
export async function isCondensedDocument(
  ctx: Pick<ServiceContext, 'db' | 'companyId'>,
  docDate: Date | string,
  postedEntryId: string | null | undefined,
): Promise<boolean> {
  if (postedEntryId) return false;
  const cutoff = await condensedBeforeDate(ctx);
  if (!cutoff) return false;
  const day = new Date(docDate).toISOString().slice(0, 10);
  return day <= cutoff;
}

/**
 * Refuse voiding or ledger-changing edits of a document whose GL entry was summarized by Condense
 * Data (`postedEntryId == null` on or before the company's condensed cutoff). Tells the user to
 * post a correcting journal entry instead, and never allows bypassing the closing-date lock.
 */
export async function assertNotCondensed(
  ctx: Pick<ServiceContext, 'db' | 'companyId'>,
  docDate: Date | string,
  postedEntryId: string | null | undefined,
  kind: string,
  action: 'edit' | 'void' = 'edit',
): Promise<void> {
  if (postedEntryId) return;
  const cutoff = await condensedBeforeDate(ctx);
  if (!cutoff) return;
  const day = new Date(docDate).toISOString().slice(0, 10);
  if (day <= cutoff) {
    const verb = action === 'void' ? 'voided' : 'edited';
    throw new ServiceError(
      'CONFLICT',
      `This ${kind} was summarized by Condense Data (before ${cutoff}), so it cannot be ${verb}. Post a correcting journal entry instead.`,
      { condensed: true, condensedBeforeDate: cutoff },
    );
  }
}

/** Canonical key of a posting line (2dp amounts, nulls normalised). */
export function lineKey(l: {
  accountId: string;
  debit?: string | number | null;
  credit?: string | number | null;
  classId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
}): string {
  const d = Money.round2(l.debit ?? 0);
  const c = Money.round2(l.credit ?? 0);
  // The line's name (customer / vendor / ...) is ledger data too: A/R / A/P by name reads it, so a
  // changed name must re-post. posting.ts stores entityId only together with entityType.
  const entity = l.entityType ? `${l.entityType}:${l.entityId ?? ''}` : '';
  return `${l.accountId}|${d.toFixed(2)}|${c.toFixed(2)}|${l.classId ?? ''}|${entity}`;
}

/** True when two sets of posting lines are the same multiset (order-insensitive). */
export function sameLedgerLines(a: PostingLine[], b: PostingLine[]): boolean {
  if (a.length !== b.length) return false;
  const ka = a.map(lineKey).sort();
  const kb = b.map(lineKey).sort();
  return ka.every((k, i) => k === kb[i]);
}

function sameDay(a: Date, b: Date): boolean {
  return new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}

export type EditPlan = 'unchanged' | 'repost';

/**
 * Decide how to apply an edit to a document whose GL entry is `entryId`:
 *  - 'unchanged' : the new posting is identical (same date + same lines) -> keep the entry.
 *  - 'repost'    : void + repost. An entry with reconciled lines needs `allowReconciledEdit` (the
 *                  user confirmed QB's warning) unless the edit keeps those lines as they are; the
 *                  caller then calls reconciledEdits.carryReconciledLines after posting the new entry.
 * A missing / already-void entry always means 'repost' (nothing to compare against).
 */
export async function planPostedEdit(
  ctx: ServiceContext,
  params: {
    entryId: string | null | undefined;
    date: Date;
    lines: PostingLine[];
    what: string;
    allowReconciledEdit?: boolean | null;
    /** When true, the caller rewrites reconciled offsets in place via rewriteReconciledOffsetsInPlace (do not arm a void+repost). */
    inPlace?: boolean;
    /** Existing document date (used to detect condensed documents and check the closing-date lock when entryId is null). */
    docDate?: Date | null;
  },
): Promise<EditPlan> {
  if (!params.entryId) {
    if (params.docDate) {
      await assertNotCondensed(ctx, params.docDate, null, params.what, 'edit');
    } else {
      const cutoff = await condensedBeforeDate(ctx);
      if (cutoff) {
        throw new ServiceError(
          'CONFLICT',
          `This ${params.what} was summarized by Condense Data (before ${cutoff}), so it cannot be edited. Post a correcting journal entry instead.`,
          { condensed: true, condensedBeforeDate: cutoff },
        );
      }
    }
    await assertClosedPeriodEdit(ctx, { entryId: null, what: params.what, date: params.docDate ?? params.date });
    return 'repost';
  }
  const [entry] = await ctx.db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, params.entryId), eq(journalEntries.companyId, ctx.companyId)));
  if (!entry || entry.status !== 'posted') return 'repost';

  const old = await ctx.db
    .select()
    .from(journalEntryLines)
    .where(eq(journalEntryLines.journalEntryId, entry.id));
  const oldLines: PostingLine[] = old.map((l) => ({
    accountId: l.accountId,
    debit: l.debit,
    credit: l.credit,
    classId: l.classId,
    entityType: (l.entityType ?? null) as PostingLine['entityType'],
    entityId: l.entityId ?? null,
  }));
  if (sameDay(entry.date, params.date) && sameLedgerLines(oldLines, params.lines)) {
    // The entry stays, so voidJournalEntry's period check never runs: check it here.
    await assertClosedPeriodEdit(ctx, { entryId: entry.id, what: params.what });
    return 'unchanged';
  }

  if (!params.inPlace) {
    await prepareReconciledRepost(ctx, {
      entryId: entry.id,
      date: params.date,
      lines: params.lines,
      what: params.what,
      allowReconciledEdit: params.allowReconciledEdit,
    });
  }
  return 'repost';
}

/** Update an entry header's description/reference (allowed on posted entries). */
export async function retitleEntry(
  ctx: ServiceContext,
  entryId: string | null | undefined,
  patch: { description?: string; reference?: string | null },
): Promise<void> {
  if (!entryId) return;
  await ctx.db
    .update(journalEntries)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, ctx.companyId)));
}

/**
 * Closing-date lock for an edit that keeps the posted journal entry (memo, payee, number,
 * customer:job, line description). QB requires the closing-date password for ANY change to a
 * transaction dated on/before the closing date, and lists it on the Closing Date Exception report.
 * Throws PERIOD_CLOSED without a valid password; records the exception when the password was used.
 * Call inside the edit's transaction.
 */
export async function assertClosedPeriodEdit(
  ctx: ServiceContext,
  params: { entryId: string | null | undefined; what: string; date?: Date },
): Promise<void> {
  let date = params.date;
  let entryNumber: number | null = null;
  let description: string | null = null;
  let sourceRef: string | null = null;
  let knownSource = false;
  if (params.entryId) {
    const [entry] = await ctx.db
      .select()
      .from(journalEntries)
      .where(and(eq(journalEntries.id, params.entryId), eq(journalEntries.companyId, ctx.companyId)));
    if (entry) {
      date = entry.date;
      entryNumber = entry.entryNumber ?? null;
      description = entry.description ?? null;
      sourceRef = entry.sourceRef ?? null;
      knownSource = true;
    }
  }
  if (!date) return;
  // The existing transaction's date: no "move the date" fix (it would not unlock the edit).
  const check = await assertPeriodOpen(ctx, date, { ...(knownSource ? { sourceRef } : {}), movable: false });
  if (params.entryId) {
    await recordClosingDateException(ctx, check, {
      entryId: params.entryId,
      operation: 'edit',
      transactionDate: date,
      entryNumber,
      description: description ?? `Edited ${params.what}`,
      sourceRef,
    });
  }
}
