/**
 * Accountant Review Tickmarks & "Ask the Client" Workflow (Pillar 2A).
 *
 * Lets accountants stamp GL / detail report lines, journal entries, or report rows as:
 *  - 'reviewed'     — verified workpaper tickmark
 *  - 'needs_client' — flagged for the client with a question ("Ask the Client")
 *  - 'adjusted'     — reclassified or resolved following review / client answer
 *
 * All reads and writes are strictly company-scoped via ctx.companyId, write operations run
 * inside transactions with audit_logs entries (entityType: 'review_tickmark'), and applying
 * client answers delegates ledger + source-document reclassification to `reclassifyLines`
 * (`mode: 'skip_ineligible'`) so every accounting invariant, closing-date lock, and control
 * account guard holds identically to Batch Reclassify.
 */
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import Papa from 'papaparse';
import {
  accounts,
  classes,
  journalEntries,
  journalEntryLines,
  reconciliationItems,
  reconciliations,
  reviewTickmarks,
  users,
  type ReviewTickmark,
} from '@/lib/db/schema';
import {
  TICKMARK_ENTITY_TYPES,
  TICKMARK_STATUSES,
  type ReviewTickmarkDTO,
  type TickmarkEntityType,
  type TickmarkStatus,
  type TickmarkSummaryCounts,
  type UpsertReviewTickmarkInput,
} from '@/lib/types/uxSuite';
import { Money, toAmountString } from '@/lib/money';
import { csvFile, csvQuoted, csvUnsafeText } from '@/lib/csv';
import { buildReportPdf, type PdfCell } from '@/lib/export/reportPdf';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from '../_base';
import { assertWrite } from '../rbac';
import { requirePermission } from '../access';
import { getCompany } from '../company';
import { loadBrand } from '../branding';
import { resolveEntityNames } from '../journal';
import { resolveEntryNames } from '../reportEngine';
import {
  controlAccountIds,
  reclassifyLines,
  sourceTypeOf,
  type ReclassifyResult,
  type ReclassifySkippedItem,
} from './reclassify';
import { preflightLineEligibility } from './reclassifySync';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTITY_TYPE_SET = new Set<string>(TICKMARK_ENTITY_TYPES);
const STATUS_SET = new Set<string>(TICKMARK_STATUSES);

function toDto(row: ReviewTickmark): ReviewTickmarkDTO {
  return {
    id: row.id,
    companyId: row.companyId,
    entityType: row.entityType as TickmarkEntityType,
    entityKey: row.entityKey,
    status: row.status as TickmarkStatus,
    note: row.note ?? null,
    clientQuestion: row.clientQuestion ?? null,
    clientAnswer: row.clientAnswer ?? null,
    updatedBy: row.updatedBy ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function cleanText(value: string | null | undefined, maxLen: number, label: string): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw validation(`${label} must be at most ${maxLen} characters.`);
  return trimmed;
}

async function resolveActorLabel(ctx: ServiceContext, override?: string | null): Promise<string | null> {
  if (override && override.trim()) return override.trim().slice(0, 120);
  if (ctx.agent?.name) return ctx.agent.name.slice(0, 120);
  if (!ctx.userId) return null;
  const [u] = await ctx.db
    .select({ name: users.name })
    .from(users)
    .where(eq(users.id, ctx.userId))
    .limit(1);
  return u?.name ?? null;
}

async function computeCounts(
  ctx: ServiceContext,
  entityType?: TickmarkEntityType,
): Promise<TickmarkSummaryCounts> {
  const conds: SQL[] = [eq(reviewTickmarks.companyId, ctx.companyId)];
  if (entityType) conds.push(eq(reviewTickmarks.entityType, entityType));
  const rows = await ctx.db
    .select({
      status: reviewTickmarks.status,
      n: sql<number>`COUNT(*)::int`,
    })
    .from(reviewTickmarks)
    .where(and(...conds))
    .groupBy(reviewTickmarks.status);

  const counts: TickmarkSummaryCounts = { reviewed: 0, needsClient: 0, adjusted: 0, total: 0 };
  for (const r of rows) {
    const n = Number(r.n ?? 0);
    if (r.status === 'reviewed') counts.reviewed += n;
    else if (r.status === 'needs_client') counts.needsClient += n;
    else if (r.status === 'adjusted') counts.adjusted += n;
    counts.total += n;
  }
  return counts;
}

// ---------------------------------------------------------------------------
// CRUD & Bulk Tickmarks
// ---------------------------------------------------------------------------

export interface ListTickmarksInput {
  entityType?: TickmarkEntityType;
  entityKeys?: string[];
  status?: TickmarkStatus;
  search?: string;
  limit?: number;
}

export interface ListTickmarksResult {
  tickmarks: ReviewTickmarkDTO[];
  counts: TickmarkSummaryCounts;
}

export async function listTickmarks(
  ctx: ServiceContext,
  input: ListTickmarksInput = {},
): Promise<ListTickmarksResult> {
  requirePermission(ctx, 'accounting.accountant_tools', 'view');

  if (input.entityType && !ENTITY_TYPE_SET.has(input.entityType)) {
    throw validation(`Invalid entityType "${input.entityType}".`);
  }
  if (input.status && !STATUS_SET.has(input.status)) {
    throw validation(`Invalid status "${input.status}".`);
  }

  const conds: SQL[] = [eq(reviewTickmarks.companyId, ctx.companyId)];
  if (input.entityType) conds.push(eq(reviewTickmarks.entityType, input.entityType));
  if (input.status) conds.push(eq(reviewTickmarks.status, input.status));

  const keys = input.entityKeys?.map((k) => k.trim()).filter(Boolean) ?? [];
  if (keys.length > 0) {
    conds.push(inArray(reviewTickmarks.entityKey, keys.slice(0, 2000)));
  }

  const cap = Math.max(1, Math.min(input.limit ?? 2000, 5000));
  const [rows, counts] = await Promise.all([
    ctx.db
      .select()
      .from(reviewTickmarks)
      .where(and(...conds))
      .orderBy(desc(reviewTickmarks.updatedAt))
      .limit(cap),
    computeCounts(ctx, input.entityType),
  ]);

  let list = rows.map(toDto);
  if (input.search?.trim()) {
    const q = input.search.trim().toLowerCase();
    list = list.filter(
      (t) =>
        t.entityKey.toLowerCase().includes(q) ||
        (t.note ?? '').toLowerCase().includes(q) ||
        (t.clientQuestion ?? '').toLowerCase().includes(q) ||
        (t.clientAnswer ?? '').toLowerCase().includes(q) ||
        (t.updatedBy ?? '').toLowerCase().includes(q),
    );
  }

  return { tickmarks: list, counts };
}

function validateUpsertInput(input: UpsertReviewTickmarkInput): {
  entityType: TickmarkEntityType;
  entityKey: string;
  status: TickmarkStatus;
  note: string | null | undefined;
  clientQuestion: string | null | undefined;
  clientAnswer: string | null | undefined;
} {
  if (!ENTITY_TYPE_SET.has(input.entityType)) {
    throw validation(`Invalid entityType "${String(input.entityType)}".`);
  }
  const entityKey = typeof input.entityKey === 'string' ? input.entityKey.trim() : '';
  if (!entityKey || entityKey.length > 200) {
    throw validation('entityKey is required and must be at most 200 characters.');
  }
  if (!STATUS_SET.has(input.status)) {
    throw validation(`Invalid status "${String(input.status)}".`);
  }
  return {
    entityType: input.entityType,
    entityKey,
    status: input.status,
    note: input.note === undefined ? undefined : cleanText(input.note, 4000, 'note'),
    clientQuestion:
      input.clientQuestion === undefined ? undefined : cleanText(input.clientQuestion, 2000, 'clientQuestion'),
    clientAnswer:
      input.clientAnswer === undefined ? undefined : cleanText(input.clientAnswer, 4000, 'clientAnswer'),
  };
}

export async function upsertTickmark(
  ctx: ServiceContext,
  input: UpsertReviewTickmarkInput,
): Promise<ReviewTickmarkDTO> {
  assertWrite(ctx);
  requirePermission(ctx, 'accounting.accountant_tools', 'modify');

  const clean = validateUpsertInput(input);
  const actor = await resolveActorLabel(ctx, input.updatedBy);

  const saved = await inTransaction(ctx, async (tx) => {
    const [existing] = await tx.db
      .select()
      .from(reviewTickmarks)
      .where(
        and(
          eq(reviewTickmarks.companyId, tx.companyId),
          eq(reviewTickmarks.entityType, clean.entityType),
          eq(reviewTickmarks.entityKey, clean.entityKey),
        ),
      )
      .limit(1);

    const now = new Date();
    let row: ReviewTickmark;
    if (existing) {
      const nextNote = clean.note === undefined ? existing.note : clean.note;
      const nextQ = clean.clientQuestion === undefined ? existing.clientQuestion : clean.clientQuestion;
      const nextA = clean.clientAnswer === undefined ? existing.clientAnswer : clean.clientAnswer;
      const [updated] = await tx.db
        .update(reviewTickmarks)
        .set({
          status: clean.status,
          note: nextNote,
          clientQuestion: nextQ,
          clientAnswer: nextA,
          updatedBy: actor,
          updatedAt: now,
        })
        .where(and(eq(reviewTickmarks.id, existing.id), eq(reviewTickmarks.companyId, tx.companyId)))
        .returning();
      row = updated;
      await writeAudit(tx, {
        action: 'update',
        entityType: 'review_tickmark',
        entityId: row.id,
        oldValues: {
          entityType: existing.entityType,
          entityKey: existing.entityKey,
          status: existing.status,
          note: existing.note,
          clientQuestion: existing.clientQuestion,
          clientAnswer: existing.clientAnswer,
        },
        newValues: {
          entityType: row.entityType,
          entityKey: row.entityKey,
          status: row.status,
          note: row.note,
          clientQuestion: row.clientQuestion,
          clientAnswer: row.clientAnswer,
        },
      });
    } else {
      const [inserted] = await tx.db
        .insert(reviewTickmarks)
        .values({
          companyId: tx.companyId,
          entityType: clean.entityType,
          entityKey: clean.entityKey,
          status: clean.status,
          note: clean.note ?? null,
          clientQuestion: clean.clientQuestion ?? null,
          clientAnswer: clean.clientAnswer ?? null,
          updatedBy: actor,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      row = inserted;
      await writeAudit(tx, {
        action: 'create',
        entityType: 'review_tickmark',
        entityId: row.id,
        newValues: {
          entityType: row.entityType,
          entityKey: row.entityKey,
          status: row.status,
          note: row.note,
          clientQuestion: row.clientQuestion,
          clientAnswer: row.clientAnswer,
        },
      });
    }
    return row;
  });

  return toDto(saved);
}

export async function bulkUpsertTickmarks(
  ctx: ServiceContext,
  items: UpsertReviewTickmarkInput[],
): Promise<{ tickmarks: ReviewTickmarkDTO[]; updatedCount: number }> {
  assertWrite(ctx);
  requirePermission(ctx, 'accounting.accountant_tools', 'modify');

  if (!Array.isArray(items) || items.length === 0) {
    throw validation('Provide at least one tickmark to update.');
  }
  if (items.length > 500) {
    throw validation('Bulk tickmark updates support at most 500 items at once.');
  }

  // Deduplicate by (entityType, entityKey), preserving the last occurrence in the batch.
  const deduped = new Map<string, ReturnType<typeof validateUpsertInput>>();
  for (const item of items) {
    const clean = validateUpsertInput(item);
    deduped.set(`${clean.entityType}:${clean.entityKey}`, clean);
  }
  const cleanItems = [...deduped.values()];
  const actor = await resolveActorLabel(ctx, items[0]?.updatedBy);

  const savedRows = await inTransaction(ctx, async (tx) => {
    const out: ReviewTickmark[] = [];
    const now = new Date();
    for (const clean of cleanItems) {
      const [existing] = await tx.db
        .select()
        .from(reviewTickmarks)
        .where(
          and(
            eq(reviewTickmarks.companyId, tx.companyId),
            eq(reviewTickmarks.entityType, clean.entityType),
            eq(reviewTickmarks.entityKey, clean.entityKey),
          ),
        )
        .limit(1);

      if (existing) {
        const [updated] = await tx.db
          .update(reviewTickmarks)
          .set({
            status: clean.status,
            note: clean.note === undefined ? existing.note : clean.note,
            clientQuestion: clean.clientQuestion === undefined ? existing.clientQuestion : clean.clientQuestion,
            clientAnswer: clean.clientAnswer === undefined ? existing.clientAnswer : clean.clientAnswer,
            updatedBy: actor,
            updatedAt: now,
          })
          .where(and(eq(reviewTickmarks.id, existing.id), eq(reviewTickmarks.companyId, tx.companyId)))
          .returning();
        out.push(updated);
        await writeAudit(tx, {
          action: 'update',
          entityType: 'review_tickmark',
          entityId: updated.id,
          oldValues: { status: existing.status, clientQuestion: existing.clientQuestion, note: existing.note },
          newValues: { status: updated.status, clientQuestion: updated.clientQuestion, note: updated.note },
        });
      } else {
        const [inserted] = await tx.db
          .insert(reviewTickmarks)
          .values({
            companyId: tx.companyId,
            entityType: clean.entityType,
            entityKey: clean.entityKey,
            status: clean.status,
            note: clean.note ?? null,
            clientQuestion: clean.clientQuestion ?? null,
            clientAnswer: clean.clientAnswer ?? null,
            updatedBy: actor,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        out.push(inserted);
        await writeAudit(tx, {
          action: 'create',
          entityType: 'review_tickmark',
          entityId: inserted.id,
          newValues: {
            entityType: inserted.entityType,
            entityKey: inserted.entityKey,
            status: inserted.status,
            clientQuestion: inserted.clientQuestion,
          },
        });
      }
    }
    return out;
  });

  return { tickmarks: savedRows.map(toDto), updatedCount: savedRows.length };
}

export async function deleteTickmark(
  ctx: ServiceContext,
  target: { id?: string; entityType?: TickmarkEntityType; entityKey?: string },
): Promise<{ deleted: true; id: string }> {
  assertWrite(ctx);
  requirePermission(ctx, 'accounting.accountant_tools', 'modify');

  const id = target.id?.trim();
  const entityType = target.entityType;
  const entityKey = target.entityKey?.trim();

  if (!id && !(entityType && entityKey)) {
    throw validation('Provide either tickmark id or both entityType and entityKey.');
  }
  if (id && !UUID_RE.test(id)) {
    throw validation('Tickmark id must be a valid uuid.');
  }
  if (entityType && !ENTITY_TYPE_SET.has(entityType)) {
    throw validation(`Invalid entityType "${String(entityType)}".`);
  }

  const deletedId = await inTransaction(ctx, async (tx) => {
    const whereClause = id
      ? and(eq(reviewTickmarks.companyId, tx.companyId), eq(reviewTickmarks.id, id))
      : and(
          eq(reviewTickmarks.companyId, tx.companyId),
          eq(reviewTickmarks.entityType, entityType!),
          eq(reviewTickmarks.entityKey, entityKey!),
        );

    const [existing] = await tx.db.select().from(reviewTickmarks).where(whereClause).limit(1);
    if (!existing) throw notFound('Tickmark');

    await tx.db
      .delete(reviewTickmarks)
      .where(and(eq(reviewTickmarks.companyId, tx.companyId), eq(reviewTickmarks.id, existing.id)));

    await writeAudit(tx, {
      action: 'delete',
      entityType: 'review_tickmark',
      entityId: existing.id,
      oldValues: {
        entityType: existing.entityType,
        entityKey: existing.entityKey,
        status: existing.status,
        note: existing.note,
        clientQuestion: existing.clientQuestion,
        clientAnswer: existing.clientAnswer,
      },
    });
    return existing.id;
  });

  return { deleted: true, id: deletedId };
}

// ---------------------------------------------------------------------------
// Enriched "Ask the Client" Questions List, Export (CSV / PDF), and Apply
// ---------------------------------------------------------------------------

export interface ClientQuestionItem {
  id: string;
  entityType: TickmarkEntityType;
  entityKey: string;
  status: TickmarkStatus;
  note: string | null;
  clientQuestion: string | null;
  clientAnswer: string | null;
  updatedBy: string | null;
  updatedAt: string;
  lineId: string | null;
  entryId: string | null;
  entryNumber: number | null;
  date: string | null;
  type: string;
  num: string;
  payee: string;
  memo: string;
  accountId: string | null;
  accountCode: string;
  accountName: string;
  accountLabel: string;
  classId: string | null;
  className: string | null;
  debit: string | null;
  credit: string | null;
  amount: string;
  canReclassifyAccount: boolean;
  canReclassifyClass: boolean;
  blockReason: string | null;
}

export interface ListClientQuestionsInput {
  status?: TickmarkStatus | 'all';
  includeAnswered?: boolean;
  tickmarkIds?: string[];
  search?: string;
}

export interface ListClientQuestionsResult {
  items: ClientQuestionItem[];
  counts: TickmarkSummaryCounts;
  controlAccountIds: string[];
  totalAmount: string;
}

export async function listClientQuestions(
  ctx: ServiceContext,
  input: ListClientQuestionsInput = {},
): Promise<ListClientQuestionsResult> {
  requirePermission(ctx, 'accounting.accountant_tools', 'view');

  const statusFilter = input.status ?? 'needs_client';
  if (statusFilter !== 'all' && !STATUS_SET.has(statusFilter)) {
    throw validation(`Invalid status filter "${String(statusFilter)}".`);
  }
  if (input.tickmarkIds) {
    for (const id of input.tickmarkIds) {
      if (!UUID_RE.test(id)) throw validation(`Invalid tickmark id "${id}".`);
    }
  }

  const conds: SQL[] = [eq(reviewTickmarks.companyId, ctx.companyId)];
  if (statusFilter !== 'all') conds.push(eq(reviewTickmarks.status, statusFilter));
  if (input.tickmarkIds && input.tickmarkIds.length > 0) {
    conds.push(inArray(reviewTickmarks.id, input.tickmarkIds.slice(0, 1000)));
  }

  const [tmRows, counts, control] = await Promise.all([
    ctx.db
      .select()
      .from(reviewTickmarks)
      .where(and(...conds))
      .orderBy(desc(reviewTickmarks.updatedAt))
      .limit(2000),
    computeCounts(ctx),
    controlAccountIds(ctx),
  ]);

  const filteredTm =
    input.includeAnswered === false
      ? tmRows.filter((t) => !t.clientAnswer || !t.clientAnswer.trim())
      : tmRows;

  // Separate journal_line UUIDs and journal_entry UUIDs for batch ledger joins.
  const lineUuidKeys = [
    ...new Set(
      filteredTm
        .filter((t) => t.entityType === 'journal_line' && UUID_RE.test(t.entityKey))
        .map((t) => t.entityKey),
    ),
  ];
  const entryUuidKeys = [
    ...new Set(
      filteredTm
        .filter((t) => t.entityType === 'journal_entry' && UUID_RE.test(t.entityKey))
        .map((t) => t.entityKey),
    ),
  ];

  // Fetch line details joined with journal entries, accounts, and classes.
  const lineById = new Map<
    string,
    {
      lineId: string;
      entryId: string;
      entryNumber: number;
      date: Date;
      description: string;
      reference: string | null;
      sourceRef: string | null;
      accountId: string;
      accountCode: string;
      accountName: string;
      accountType: string;
      memo: string | null;
      debit: string | null;
      credit: string | null;
      classId: string | null;
      className: string | null;
      entityType: string | null;
      entityId: string | null;
    }
  >();

  for (let i = 0; i < lineUuidKeys.length; i += 500) {
    const chunk = lineUuidKeys.slice(i, i + 500);
    const rows = await ctx.db
      .select({
        lineId: journalEntryLines.id,
        entryId: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        date: journalEntries.date,
        description: journalEntries.description,
        reference: journalEntries.reference,
        sourceRef: journalEntries.sourceRef,
        accountId: journalEntryLines.accountId,
        accountCode: accounts.code,
        accountName: accounts.name,
        accountType: accounts.type,
        memo: journalEntryLines.memo,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        classId: journalEntryLines.classId,
        className: classes.name,
        entityType: journalEntryLines.entityType,
        entityId: journalEntryLines.entityId,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
      .leftJoin(classes, eq(journalEntryLines.classId, classes.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), inArray(journalEntryLines.id, chunk)));

    for (const r of rows) lineById.set(r.lineId, r);
  }

  // Fetch standalone journal_entry tickmarks too (if any).
  const entryById = new Map<
    string,
    {
      entryId: string;
      entryNumber: number;
      date: Date;
      description: string;
      reference: string | null;
      sourceRef: string | null;
      totalDebit: string;
    }
  >();
  for (let i = 0; i < entryUuidKeys.length; i += 500) {
    const chunk = entryUuidKeys.slice(i, i + 500);
    const rows = await ctx.db
      .select({
        entryId: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
        date: journalEntries.date,
        description: journalEntries.description,
        reference: journalEntries.reference,
        sourceRef: journalEntries.sourceRef,
        totalDebit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      })
      .from(journalEntries)
      .leftJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), inArray(journalEntries.id, chunk)))
      .groupBy(journalEntries.id);
    for (const r of rows) entryById.set(r.entryId, r);
  }

  const lineList = [...lineById.values()];
  const distinctEntries = [
    ...new Map(
      [
        ...lineList.map((r) => ({ id: r.entryId, sourceRef: r.sourceRef, reference: r.reference })),
        ...[...entryById.values()].map((r) => ({ id: r.entryId, sourceRef: r.sourceRef, reference: r.reference })),
      ].map((e) => [e.id, e]),
    ).values(),
  ];

  const [entryNames, entityNames, clearedMap] = await Promise.all([
    distinctEntries.length ? resolveEntryNames(ctx, distinctEntries) : Promise.resolve(new Map()),
    lineList.some((r) => r.entityType && r.entityId)
      ? resolveEntityNames(
          ctx,
          lineList
            .filter((r) => r.entityType && r.entityId)
            .map((r) => ({ entityType: r.entityType!, entityId: r.entityId! })),
        )
      : Promise.resolve(new Map<string, string>()),
    (async () => {
      const m = new Map<string, 'reconciled' | 'cleared'>();
      for (let i = 0; i < lineUuidKeys.length; i += 500) {
        const chunk = lineUuidKeys.slice(i, i + 500);
        const ticked = await ctx.db
          .select({ lineId: reconciliationItems.journalEntryLineId, status: reconciliations.status })
          .from(reconciliationItems)
          .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
          .where(and(inArray(reconciliationItems.journalEntryLineId, chunk), eq(reconciliationItems.isCleared, true)));
        for (const t of ticked) {
          if (t.status === 'completed') m.set(t.lineId, 'reconciled');
          else if (t.status === 'in_progress' && !m.has(t.lineId)) m.set(t.lineId, 'cleared');
        }
      }
      return m;
    })(),
  ]);

  const { eligibility } = lineList.length
    ? await preflightLineEligibility(
        ctx,
        lineList.map((r) => ({
          lineId: r.lineId,
          entryId: r.entryId,
          accountId: r.accountId,
          date: r.date,
          sourceRef: r.sourceRef,
          memo: r.memo,
          debit: r.debit,
          credit: r.credit,
          cleared: clearedMap.get(r.lineId) ?? null,
        })),
        control,
      )
    : { eligibility: new Map() };

  let items: ClientQuestionItem[] = filteredTm.map((t) => {
    if (t.entityType === 'journal_line') {
      const l = lineById.get(t.entityKey);
      if (l) {
        const resolved = entryNames.get(l.entryId);
        const lineEntityName = l.entityType && l.entityId ? entityNames.get(`${l.entityType}:${l.entityId}`) : null;
        const payee = lineEntityName || resolved?.name || '';
        const docNum = resolved?.num || l.reference || `#${l.entryNumber}`;
        const debit = Money.of(l.debit ?? 0);
        const credit = Money.of(l.credit ?? 0);
        const debitNormal = l.accountType === 'asset' || l.accountType === 'expense';
        const natural = debitNormal ? debit.minus(credit) : credit.minus(debit);
        const el = eligibility.get(l.lineId);
        const accountLabel = l.accountCode ? `${l.accountCode} · ${l.accountName}` : l.accountName;
        return {
          id: t.id,
          entityType: t.entityType as TickmarkEntityType,
          entityKey: t.entityKey,
          status: t.status as TickmarkStatus,
          note: t.note ?? null,
          clientQuestion: t.clientQuestion ?? null,
          clientAnswer: t.clientAnswer ?? null,
          updatedBy: t.updatedBy ?? null,
          updatedAt: t.updatedAt.toISOString(),
          lineId: l.lineId,
          entryId: l.entryId,
          entryNumber: l.entryNumber,
          date: l.date.toISOString().slice(0, 10),
          type: sourceTypeOf(l.sourceRef),
          num: docNum,
          payee,
          memo: l.memo || l.description || '',
          accountId: l.accountId,
          accountCode: l.accountCode,
          accountName: l.accountName,
          accountLabel,
          classId: l.classId ?? null,
          className: l.className ?? null,
          debit: l.debit,
          credit: l.credit,
          amount: toAmountString(natural),
          canReclassifyAccount: el?.canAccount ?? false,
          canReclassifyClass: el?.canClass ?? false,
          blockReason: el?.blockReason ?? null,
        };
      }
    }

    if (t.entityType === 'journal_entry') {
      const e = entryById.get(t.entityKey);
      if (e) {
        const resolved = entryNames.get(e.entryId);
        return {
          id: t.id,
          entityType: t.entityType as TickmarkEntityType,
          entityKey: t.entityKey,
          status: t.status as TickmarkStatus,
          note: t.note ?? null,
          clientQuestion: t.clientQuestion ?? null,
          clientAnswer: t.clientAnswer ?? null,
          updatedBy: t.updatedBy ?? null,
          updatedAt: t.updatedAt.toISOString(),
          lineId: null,
          entryId: e.entryId,
          entryNumber: e.entryNumber,
          date: e.date.toISOString().slice(0, 10),
          type: sourceTypeOf(e.sourceRef),
          num: resolved?.num || e.reference || `#${e.entryNumber}`,
          payee: resolved?.name || '',
          memo: e.description || '',
          accountId: null,
          accountCode: '',
          accountName: '',
          accountLabel: '(Entry-level flag)',
          classId: null,
          className: null,
          debit: e.totalDebit,
          credit: null,
          amount: toAmountString(e.totalDebit),
          canReclassifyAccount: false,
          canReclassifyClass: false,
          blockReason: 'Open the entry to reclassify individual lines.',
        };
      }
    }

    // Report row or orphaned/deleted line fallback.
    return {
      id: t.id,
      entityType: t.entityType as TickmarkEntityType,
      entityKey: t.entityKey,
      status: t.status as TickmarkStatus,
      note: t.note ?? null,
      clientQuestion: t.clientQuestion ?? null,
      clientAnswer: t.clientAnswer ?? null,
      updatedBy: t.updatedBy ?? null,
      updatedAt: t.updatedAt.toISOString(),
      lineId: null,
      entryId: null,
      entryNumber: null,
      date: null,
      type: t.entityType === 'report_row' ? 'Report Row' : 'Unavailable',
      num: '',
      payee: '',
      memo: t.entityKey,
      accountId: null,
      accountCode: '',
      accountName: '',
      accountLabel: '',
      classId: null,
      className: null,
      debit: null,
      credit: null,
      amount: '0.00',
      canReclassifyAccount: false,
      canReclassifyClass: false,
      blockReason: 'Not linked to a posted journal line.',
    };
  });

  if (input.search?.trim()) {
    const q = input.search.trim().toLowerCase();
    items = items.filter(
      (it) =>
        it.payee.toLowerCase().includes(q) ||
        it.memo.toLowerCase().includes(q) ||
        it.accountLabel.toLowerCase().includes(q) ||
        it.num.toLowerCase().includes(q) ||
        it.type.toLowerCase().includes(q) ||
        (it.clientQuestion ?? '').toLowerCase().includes(q) ||
        (it.clientAnswer ?? '').toLowerCase().includes(q) ||
        (it.note ?? '').toLowerCase().includes(q),
    );
  }

  // Sort chronologically by transaction date (newest first), then updatedAt desc.
  items.sort(
    (a, b) =>
      (b.date ?? '').localeCompare(a.date ?? '') ||
      b.updatedAt.localeCompare(a.updatedAt),
  );

  const total = items.reduce((s, it) => s.plus(Money.of(it.amount).abs()), Money.zero());

  return {
    items,
    counts,
    controlAccountIds: [...control],
    totalAmount: toAmountString(total),
  };
}

export interface ExportClientQuestionsOptions {
  status?: TickmarkStatus | 'all';
  tickmarkIds?: string[];
  includeAnswered?: boolean;
  title?: string;
}

export async function exportClientQuestionsCsv(
  ctx: ServiceContext,
  opts: ExportClientQuestionsOptions = {},
): Promise<{ csv: string; filename: string; count: number }> {
  const { items } = await listClientQuestions(ctx, {
    status: opts.status ?? 'needs_client',
    tickmarkIds: opts.tickmarkIds,
    includeAnswered: opts.includeAnswered,
  });

  const headers = [
    'Date',
    'Type',
    'Num',
    'Payee',
    'Memo',
    'Current Account',
    'Amount',
    'Status',
    'Question',
    'Client Answer',
    'Suggested Account',
    'Tickmark ID',
  ];

  const lines = [
    headers.map(csvQuoted).join(','),
    ...items.map((it) =>
      [
        it.date ?? '',
        it.type,
        it.num,
        it.payee,
        it.memo,
        it.accountLabel,
        it.amount,
        it.status,
        it.clientQuestion ?? '',
        it.clientAnswer ?? '',
        '',
        it.id,
      ]
        .map(csvQuoted)
        .join(','),
    ),
  ];

  const stamp = new Date().toISOString().slice(0, 10);
  return {
    csv: csvFile(lines),
    filename: `client-questions-${stamp}.csv`,
    count: items.length,
  };
}

// ---------------------------------------------------------------------------
// 1-Click CSV Re-Import Round-Trip for "Ask the Client"
// ---------------------------------------------------------------------------

const MAX_IMPORT_CSV_ROWS = 2000;

export interface ImportClientQuestionsCsvInput {
  csvText: string;
}

export interface ImportClientQuestionsSkippedRow {
  rowNumber: number;
  reason: string;
}

export interface ImportClientQuestionsMatchedItem {
  tickmarkId: string;
  lineId: string | null;
  clientAnswer: string;
  suggestedAccountId: string | null;
  suggestedAccountLabel: string | null;
}

export interface ImportClientQuestionsCsvResult {
  matched: number;
  updated: number;
  skipped: ImportClientQuestionsSkippedRow[];
  items: ImportClientQuestionsMatchedItem[];
}

function normalizeCsvHeader(header: string): string {
  return header
    .replace(/^\uFEFF/, '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function findHeaderKey(fields: string[], aliases: readonly string[]): string | null {
  const aliasSet = new Set(aliases);
  for (const field of fields) {
    if (aliasSet.has(normalizeCsvHeader(field))) return field;
  }
  return null;
}

function normalizeDocNum(raw: string | null | undefined): string {
  return String(raw ?? '')
    .trim()
    .replace(/^entry\s*#?/i, '')
    .replace(/^#/, '')
    .trim()
    .toLowerCase();
}

function parseFlexibleIsoDay(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;

  let year: number;
  let month: number;
  let day: number;

  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(s);
  if (isoMatch) {
    year = Number(isoMatch[1]);
    month = Number(isoMatch[2]);
    day = Number(isoMatch[3]);
  } else {
    const usMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{2}|\d{4})$/.exec(s);
    if (!usMatch) return null;
    month = Number(usMatch[1]);
    day = Number(usMatch[2]);
    const yRaw = Number(usMatch[3]);
    year = usMatch[3].length === 2 ? 2000 + yRaw : yRaw;
  }

  if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseCsvAmountString(raw: string): string | null {
  let s = raw.trim();
  if (!s) return null;
  let negative = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[$,\s]/g, '');
  if (s.startsWith('-')) {
    negative = !negative;
    s = s.slice(1);
  } else if (s.startsWith('+')) {
    s = s.slice(1);
  }
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  return toAmountString(negative ? `-${s}` : s);
}

function normalizeAccountText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

interface CompanyAccountCandidate {
  id: string;
  code: string;
  name: string;
  label: string;
  isBlocked: boolean;
  normCode: string;
  normName: string;
  normLabel: string;
}

function matchSuggestedAccount(
  raw: string,
  candidates: CompanyAccountCandidate[],
): { id: string; label: string } | null {
  const cleaned = csvUnsafeText(raw).trim();
  if (!cleaned || cleaned.length > 300) return null;

  // 1. Exact UUID match.
  if (UUID_RE.test(cleaned)) {
    const byId = candidates.find((a) => a.id.toLowerCase() === cleaned.toLowerCase());
    if (!byId || byId.isBlocked) return null;
    return { id: byId.id, label: byId.label };
  }

  const lower = cleaned.toLowerCase();
  const norm = normalizeAccountText(cleaned);

  // 2. Exact code match across ALL company accounts first (so control or inactive codes never fuzzy-match another account).
  const byExactCode = candidates.find((a) => a.normCode && a.normCode === lower);
  if (byExactCode) {
    return byExactCode.isBlocked ? null : { id: byExactCode.id, label: byExactCode.label };
  }

  // 3. Leading code prefix match: "6450 · Software Subscriptions", "6450 - Software", "6450 Software".
  const prefixMatch = /^([a-z0-9.-]+)(?:\s*[·•—–\-:]\s*|\s+)(.+)$/i.exec(cleaned);
  if (prefixMatch) {
    const codePart = prefixMatch[1].trim().toLowerCase();
    const byPrefixCode = candidates.find((a) => a.normCode && a.normCode === codePart);
    if (byPrefixCode) {
      return byPrefixCode.isBlocked ? null : { id: byPrefixCode.id, label: byPrefixCode.label };
    }
  }

  // 4. Exact account name or formatted label match across ALL company accounts (rejects inactive/control verbatim names before fuzzy matching).
  const exactNameMatches = candidates.filter((a) => a.normName === norm || a.normLabel === norm);
  if (exactNameMatches.length === 1) {
    return exactNameMatches[0].isBlocked
      ? null
      : { id: exactNameMatches[0].id, label: exactNameMatches[0].label };
  }
  if (exactNameMatches.length > 1) {
    const eligibleExact = exactNameMatches.filter((a) => !a.isBlocked);
    return eligibleExact.length === 1
      ? { id: eligibleExact[0].id, label: eligibleExact[0].label }
      : null;
  }

  // 5. Unambiguous fuzzy substring / token match across active non-control accounts only.
  if (norm.length < 3) return null;
  const eligible = candidates.filter((a) => !a.isBlocked);

  const subMatches = eligible.filter((a) => a.normName.includes(norm) || a.normLabel.includes(norm));
  if (subMatches.length === 1) {
    return { id: subMatches[0].id, label: subMatches[0].label };
  }

  const tokens = norm.split(' ').filter((t) => t.length >= 2);
  if (tokens.length > 0) {
    const tokenMatches = eligible.filter((a) => tokens.every((tok) => a.normLabel.includes(tok)));
    if (tokenMatches.length === 1) {
      return { id: tokenMatches[0].id, label: tokenMatches[0].label };
    }
  }

  return null;
}

/**
 * Import client answers (and optional suggested accounts) from a client-edited CSV packet.
 *
 * Matching is strictly company-scoped via `ctx.companyId`:
 *  1. Primary: `Tickmark ID` (UUID) within this company.
 *  2. Fallback: `Line ID` (UUID) among open `needs_client` tickmarks.
 *  3. Fallback: `(Num / Entry # + Date + exact Amount)` among open `needs_client` tickmarks.
 *
 * Preserves each tickmark's status (keeping `'needs_client'` open so the accountant reviews
 * imported answers & pre-filled accounts before clicking Apply & Reclassify) and logs an
 * `'review_tickmark'` audit entry for every updated tickmark.
 */
export async function importClientQuestionsCsv(
  ctx: ServiceContext,
  input: ImportClientQuestionsCsvInput,
): Promise<ImportClientQuestionsCsvResult> {
  assertWrite(ctx);
  requirePermission(ctx, 'accounting.accountant_tools', 'modify');

  const rawText = typeof input.csvText === 'string' ? input.csvText.replace(/^\uFEFF/, '') : '';
  if (!rawText.trim()) {
    throw validation('CSV text cannot be empty.');
  }

  const parsed = Papa.parse<Record<string, unknown>>(rawText, {
    header: true,
    skipEmptyLines: 'greedy',
    transformHeader: (h) => h.replace(/^\uFEFF/, '').trim(),
  });

  const quoteErr = parsed.errors.find((e) => e.type === 'Quotes');
  if (quoteErr) {
    throw validation(`Malformed CSV near row ${(quoteErr.row ?? 0) + 2}: ${quoteErr.message}`);
  }

  const fields = (parsed.meta.fields ?? []).filter((f) => f.trim().length > 0);
  if (fields.length === 0) {
    throw validation('CSV is missing a header row.');
  }

  const tickmarkCol = findHeaderKey(fields, ['tickmark id', 'tickmarkid', 'id']);
  const lineIdCol = findHeaderKey(fields, ['line id', 'lineid', 'journal line id']);
  const answerCol = findHeaderKey(fields, [
    'client answer',
    'clientanswer',
    'client response',
    'clientresponse',
    'answer',
    'response',
    'reply',
    'your reply',
  ]);
  const suggestedAcctCol = findHeaderKey(fields, [
    'suggested account',
    'suggestedaccount',
    'target account',
    'targetaccount',
    'new account',
    'newaccount',
    'destination account',
    'reclassify to',
  ]);
  const numCol = findHeaderKey(fields, ['num', 'entry #', 'entry#', 'entry number', 'ref', 'reference', 'doc #', 'number', 'txn #']);
  const dateCol = findHeaderKey(fields, ['date', 'txn date', 'transaction date']);
  const amountCol = findHeaderKey(fields, ['amount', 'total', 'amt']);

  const hasMatcher = Boolean(tickmarkCol || lineIdCol || (numCol && dateCol && amountCol));
  if (!answerCol || !hasMatcher) {
    throw validation(
      'CSV header must include a "Client Answer" (or "Client Response") column and either "Tickmark ID", "Line ID", or "Num" + "Date" + "Amount" columns.',
    );
  }

  const rows = parsed.data ?? [];
  if (rows.length > MAX_IMPORT_CSV_ROWS) {
    throw validation(`CSV import supports at most ${MAX_IMPORT_CSV_ROWS.toLocaleString()} rows per upload.`);
  }

  if (rows.length === 0) {
    return { matched: 0, updated: 0, skipped: [], items: [] };
  }

  // Load company tickmarks, enriched open client questions (for fallback matching), all company accounts
  // (including inactive so verbatim inactive account names are rejected instead of fuzzy-matching siblings),
  // and control accounts.
  const [companyTickmarks, openQuestions, companyAccounts, controlIds, actor] = await Promise.all([
    ctx.db.select().from(reviewTickmarks).where(eq(reviewTickmarks.companyId, ctx.companyId)),
    listClientQuestions(ctx, { status: 'needs_client' }),
    ctx.db
      .select({ id: accounts.id, code: accounts.code, name: accounts.name, isActive: accounts.isActive })
      .from(accounts)
      .where(eq(accounts.companyId, ctx.companyId)),
    controlAccountIds(ctx),
    resolveActorLabel(ctx),
  ]);

  const tickmarkById = new Map<string, ReviewTickmark>(companyTickmarks.map((t) => [t.id.toLowerCase(), t]));
  const openByLineId = new Map<string, ReviewTickmark>();
  for (const t of companyTickmarks) {
    if (t.status === 'needs_client' && t.entityType === 'journal_line' && UUID_RE.test(t.entityKey)) {
      openByLineId.set(t.entityKey.toLowerCase(), t);
    }
  }

  const accountCandidates: CompanyAccountCandidate[] = companyAccounts.map((a) => {
    const label = a.code ? `${a.code} · ${a.name}` : a.name;
    return {
      id: a.id,
      code: a.code,
      name: a.name,
      label,
      isBlocked: !a.isActive || controlIds.has(a.id),
      normCode: a.code.trim().toLowerCase(),
      normName: normalizeAccountText(a.name),
      normLabel: normalizeAccountText(label),
    };
  });

  const cellText = (row: Record<string, unknown>, col: string | null): string => {
    if (!col) return '';
    const v = row[col];
    return v === null || v === undefined ? '' : String(v).trim();
  };

  const skipped: ImportClientQuestionsSkippedRow[] = [];
  const planned: Array<{
    existing: ReviewTickmark;
    lineId: string | null;
    clientAnswer: string;
    suggestedAccountId: string | null;
    suggestedAccountLabel: string | null;
  }> = [];
  const seenTickmarkIds = new Set<string>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const rowNumber = i + 2; // 1-based line number including header row

    const rawAnswer = cellText(row, answerCol);
    const clientAnswer = csvUnsafeText(rawAnswer).trim();
    if (!clientAnswer) {
      skipped.push({ rowNumber, reason: 'Blank Client Answer.' });
      continue;
    }
    if (clientAnswer.length > 4000) {
      skipped.push({ rowNumber, reason: 'Client Answer exceeds 4,000 characters.' });
      continue;
    }

    let matchedTm: ReviewTickmark | null = null;
    const rawTickmarkId = cellText(row, tickmarkCol);
    const rawLineId = cellText(row, lineIdCol);

    if (rawTickmarkId) {
      if (!UUID_RE.test(rawTickmarkId)) {
        skipped.push({ rowNumber, reason: `Invalid Tickmark ID "${rawTickmarkId}".` });
        continue;
      }
      matchedTm = tickmarkById.get(rawTickmarkId.toLowerCase()) ?? null;
      if (!matchedTm) {
        skipped.push({ rowNumber, reason: 'Tickmark ID not found in this company.' });
        continue;
      }
    } else if (rawLineId) {
      if (!UUID_RE.test(rawLineId)) {
        skipped.push({ rowNumber, reason: `Invalid Line ID "${rawLineId}".` });
        continue;
      }
      matchedTm = openByLineId.get(rawLineId.toLowerCase()) ?? null;
      if (!matchedTm) {
        skipped.push({ rowNumber, reason: 'No open client question found for this Line ID.' });
        continue;
      }
    } else {
      const normNum = normalizeDocNum(csvUnsafeText(cellText(row, numCol)));
      const isoDay = parseFlexibleIsoDay(cellText(row, dateCol));
      const amtStr = parseCsvAmountString(cellText(row, amountCol));
      if (!normNum || !isoDay || !amtStr) {
        skipped.push({
          rowNumber,
          reason: 'Missing Tickmark ID, Line ID, or valid (Num + Date + Amount) to match an open client question.',
        });
        continue;
      }

      const rowMoney = Money.of(amtStr);
      const hits = openQuestions.items.filter((q) => {
        if (q.date !== isoDay) return false;
        if (!Money.of(q.amount).equals(rowMoney)) return false;
        const qNum = normalizeDocNum(q.num);
        const qEntryNum = q.entryNumber !== null ? String(q.entryNumber) : '';
        return (qNum !== '' && qNum === normNum) || (qEntryNum !== '' && qEntryNum === normNum);
      });

      if (hits.length === 0) {
        skipped.push({
          rowNumber,
          reason: `No open client question matched Num "${cellText(row, numCol)}", Date ${isoDay}, Amount ${amtStr}.`,
        });
        continue;
      }
      if (hits.length > 1) {
        skipped.push({
          rowNumber,
          reason: 'Multiple open client questions match this Num, Date, and Amount; include Tickmark ID to disambiguate.',
        });
        continue;
      }
      matchedTm = tickmarkById.get(hits[0].id.toLowerCase()) ?? null;
      if (!matchedTm) {
        skipped.push({ rowNumber, reason: 'Matched tickmark could not be loaded.' });
        continue;
      }
    }

    if (seenTickmarkIds.has(matchedTm.id)) {
      skipped.push({ rowNumber, reason: 'Duplicate row for the same tickmark in this CSV.' });
      continue;
    }
    seenTickmarkIds.add(matchedTm.id);

    const rawSuggested = cellText(row, suggestedAcctCol);
    const suggested = rawSuggested ? matchSuggestedAccount(rawSuggested, accountCandidates) : null;
    const lineId =
      matchedTm.entityType === 'journal_line' && UUID_RE.test(matchedTm.entityKey)
        ? matchedTm.entityKey
        : null;

    planned.push({
      existing: matchedTm,
      lineId,
      clientAnswer,
      suggestedAccountId: suggested?.id ?? null,
      suggestedAccountLabel: suggested?.label ?? null,
    });
  }

  let updated = 0;
  if (planned.length > 0) {
    await inTransaction(ctx, async (tx) => {
      const now = new Date();
      for (const p of planned) {
        if ((p.existing.clientAnswer ?? '') === p.clientAnswer) continue;
        await tx.db
          .update(reviewTickmarks)
          .set({
            clientAnswer: p.clientAnswer,
            updatedBy: actor,
            updatedAt: now,
          })
          .where(and(eq(reviewTickmarks.id, p.existing.id), eq(reviewTickmarks.companyId, tx.companyId)));

        await writeAudit(tx, {
          action: 'update',
          entityType: 'review_tickmark',
          entityId: p.existing.id,
          oldValues: {
            status: p.existing.status,
            clientAnswer: p.existing.clientAnswer,
          },
          newValues: {
            status: p.existing.status,
            clientAnswer: p.clientAnswer,
            source: 'csv_import',
          },
        });
        updated += 1;
      }
    });
  }

  return {
    matched: planned.length,
    updated,
    skipped,
    items: planned.map((p) => ({
      tickmarkId: p.existing.id,
      lineId: p.lineId,
      clientAnswer: p.clientAnswer,
      suggestedAccountId: p.suggestedAccountId,
      suggestedAccountLabel: p.suggestedAccountLabel,
    })),
  };
}

function fmtMoneyDisplay(amount: string): string {
  const s = toAmountString(amount);
  const neg = s.startsWith('-');
  const [i, f] = (neg ? s.slice(1) : s).split('.');
  return `${neg ? '-' : ''}$${i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`;
}

export async function exportClientQuestionsPdf(
  ctx: ServiceContext,
  opts: ExportClientQuestionsOptions = {},
): Promise<{ bytes: Uint8Array; filename: string; count: number }> {
  const [{ items, totalAmount }, company, brand] = await Promise.all([
    listClientQuestions(ctx, {
      status: opts.status ?? 'needs_client',
      tickmarkIds: opts.tickmarkIds,
      includeAnswered: opts.includeAnswered,
    }),
    getCompany(ctx),
    loadBrand(ctx),
  ]);

  const title = opts.title?.trim() || 'Client Questions Packet';
  const rows: PdfCell[][] = items.length
    ? items.map((it) => {
        const txn = [it.type === 'Check / Expense' ? 'Expense' : it.type, it.num ? `#${it.num.replace(/^#/, '')}` : '']
          .filter(Boolean)
          .join(' ');
        const payeeDesc = [it.payee || '(No payee)', it.memo && it.memo !== it.payee ? it.memo : '']
          .filter(Boolean)
          .join(' — ');
        return [
          it.date ?? '',
          txn,
          payeeDesc,
          it.accountLabel,
          fmtMoneyDisplay(it.amount),
          it.clientQuestion || 'Please clarify what this charge was for.',
          it.clientAnswer || '',
        ];
      })
    : [['No flagged client questions match the selected filter.', '', '', '', '', '', '']];

  const bytes = await buildReportPdf({
    title,
    company: company?.name ?? undefined,
    brand,
    subtitle: `${items.length} item${items.length === 1 ? '' : 's'} · Total ${fmtMoneyDisplay(totalAmount)} · Please reply with details or receipts`,
    landscape: true,
    columns: [
      { header: 'Date' },
      { header: 'Txn' },
      { header: 'Payee / Memo' },
      { header: 'Current Account' },
      { header: 'Amount', numeric: true },
      { header: 'Question' },
      { header: 'Client Response' },
    ],
    rows,
    totals: items.length
      ? [['TOTAL', '', `${items.length} item(s)`, '', fmtMoneyDisplay(totalAmount), '', '']]
      : undefined,
    notes: [
      'Please write your response in the "Client Response" column (or reply by email referencing the Date, Payee, and Amount) so we can classify each transaction accurately.',
    ],
  });

  const stamp = new Date().toISOString().slice(0, 10);
  return {
    bytes,
    filename: `client-questions-${stamp}.pdf`,
    count: items.length,
  };
}

export interface ApplyClientQuestionItemInput {
  tickmarkId?: string;
  lineId: string;
  newAccountId?: string | null;
  newClassId?: string | null;
  clientAnswer?: string | null;
  note?: string | null;
  markStatus?: 'adjusted' | 'reviewed';
}

export interface ApplyClientQuestionsInput {
  items: ApplyClientQuestionItemInput[];
  defaultMarkStatus?: 'adjusted' | 'reviewed';
}

export interface ApplyClientQuestionsResult {
  linesReclassified: number;
  entriesChanged: number;
  documentsUpdated: number;
  tickmarksUpdated: number;
  batches: Array<{ batchId: string | null; linesChanged: number; newAccountId: string | null; newClassId: string | null | undefined }>;
  skipped: ReclassifySkippedItem[];
}

/**
 * Apply client responses in bulk:
 *  - Groups lines requesting a target account / class and executes `reclassifyLines` with
 *    `mode: 'skip_ineligible'` so every accounting & source-document invariant holds.
 *  - Marks successfully reclassified lines `'adjusted'` (or requested `markStatus`) and persists
 *    `clientAnswer` + `note`.
 *  - Items without an account/class change still save `clientAnswer` and mark `'reviewed'` (or
 *    requested `markStatus`).
 *  - Skipped/ineligible lines preserve their `clientAnswer` without losing work, stay
 *    `'needs_client'`, and are returned in `skipped` with exact Entry # and reason.
 */
export async function applyClientQuestionAnswers(
  ctx: ServiceContext,
  input: ApplyClientQuestionsInput,
): Promise<ApplyClientQuestionsResult> {
  assertWrite(ctx);
  requirePermission(ctx, 'accounting.accountant_tools', 'modify');

  if (!Array.isArray(input.items) || input.items.length === 0) {
    throw validation('Select at least one client question item to apply.');
  }
  if (input.items.length > 500) {
    throw validation('Apply supports at most 500 items per request.');
  }

  // Deduplicate by lineId (keep last entry) and validate UUIDs & text lengths early before any write.
  const byLineId = new Map<string, ApplyClientQuestionItemInput>();
  for (const item of input.items) {
    if (!UUID_RE.test(item.lineId)) throw validation(`Invalid lineId "${item.lineId}".`);
    if (item.tickmarkId && !UUID_RE.test(item.tickmarkId)) {
      throw validation(`Invalid tickmarkId "${item.tickmarkId}".`);
    }
    if (item.newAccountId && !UUID_RE.test(item.newAccountId)) {
      throw validation(`Invalid newAccountId "${item.newAccountId}".`);
    }
    if (item.newClassId && !UUID_RE.test(item.newClassId)) {
      throw validation(`Invalid newClassId "${item.newClassId}".`);
    }
    if (item.clientAnswer !== undefined) cleanText(item.clientAnswer, 4000, 'clientAnswer');
    if (item.note !== undefined) cleanText(item.note, 4000, 'note');
    byLineId.set(item.lineId, item);
  }
  const items = [...byLineId.values()];

  // Verify every line belongs to ctx.companyId and pre-validate all target accounts & classes up
  // front BEFORE mutating any group so an invalid target in Group 2 can never leave Group 1 committed.
  const lineIds = items.map((i) => i.lineId);
  const distinctTargetAccountIds = [
    ...new Set(items.map((i) => i.newAccountId).filter((id): id is string => Boolean(id))),
  ];
  const distinctTargetClassIds = [
    ...new Set(items.map((i) => i.newClassId).filter((id): id is string => Boolean(id))),
  ];

  const [ownedLines, control, targetAccountRows, targetClassRows] = await Promise.all([
    ctx.db
      .select({
        id: journalEntryLines.id,
        accountId: journalEntryLines.accountId,
        classId: journalEntryLines.classId,
        entryId: journalEntries.id,
        entryNumber: journalEntries.entryNumber,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, ctx.companyId), inArray(journalEntryLines.id, lineIds))),
    controlAccountIds(ctx),
    distinctTargetAccountIds.length > 0
      ? ctx.db
          .select({ id: accounts.id, isActive: accounts.isActive })
          .from(accounts)
          .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, distinctTargetAccountIds)))
      : Promise.resolve([]),
    distinctTargetClassIds.length > 0
      ? ctx.db
          .select({ id: classes.id })
          .from(classes)
          .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, distinctTargetClassIds)))
      : Promise.resolve([]),
  ]);
  if (ownedLines.length !== lineIds.length) {
    throw notFound('One or more journal lines');
  }
  const targetAccountById = new Map(targetAccountRows.map((a) => [a.id, a]));
  for (const acctId of distinctTargetAccountIds) {
    const target = targetAccountById.get(acctId);
    if (!target) throw notFound('New account');
    if (!target.isActive) throw validation('The new account is inactive.');
    if (control.has(target.id)) {
      throw validation(
        'That account is tied to a sub-ledger (bank, receivables, payables, credit card, inventory, sales tax or payroll) and cannot be a reclassify target.',
      );
    }
  }
  const targetClassIdsFound = new Set(targetClassRows.map((c) => c.id));
  for (const clsId of distinctTargetClassIds) {
    if (!targetClassIdsFound.has(clsId)) throw notFound('Class');
  }

  const ownedById = new Map(ownedLines.map((l) => [l.id, l]));

  let linesReclassified = 0;
  let entriesChanged = 0;
  let documentsUpdated = 0;
  const batches: ApplyClientQuestionsResult['batches'] = [];
  const skipped: ReclassifySkippedItem[] = [];
  const skippedLineIds = new Set<string>();
  const reclassifiedLineIds = new Set<string>();
  let nonReclassItemCount = 0;

  // Group items needing reclassification by exact (newAccountId, newClassId) target.
  // Skip control-account lines requesting an account move up front so a control line on the same
  // journal entry never blocks an eligible sibling line in reclassifyLines' per-entry check.
  const reclassGroups = new Map<
    string,
    { newAccountId: string | null; newClassId: string | null | undefined; lineIds: string[] }
  >();
  for (const item of items) {
    const cur = ownedById.get(item.lineId)!;
    const changeAcct = Boolean(item.newAccountId) && item.newAccountId !== cur.accountId;
    const changeClass = item.newClassId !== undefined && item.newClassId !== cur.classId;
    if (!changeAcct && !changeClass) {
      nonReclassItemCount += 1;
      continue;
    }
    if (changeAcct && control.has(cur.accountId)) {
      skippedLineIds.add(item.lineId);
      skipped.push({
        lineId: item.lineId,
        entryId: cur.entryId,
        entryNumber: cur.entryNumber,
        reason: `Entry #${cur.entryNumber}: lines on bank, receivable, payable, credit card, inventory, sales tax or payroll accounts cannot be reclassified.`,
        code: 'VALIDATION',
      });
      continue;
    }
    const acctKey = changeAcct ? item.newAccountId! : '';
    const clsKey = changeClass ? (item.newClassId === null ? '__clear__' : item.newClassId!) : '__keep__';
    const gk = `${acctKey}|${clsKey}`;
    const existing = reclassGroups.get(gk);
    if (existing) {
      existing.lineIds.push(item.lineId);
    } else {
      reclassGroups.set(gk, {
        newAccountId: changeAcct ? item.newAccountId! : null,
        newClassId: changeClass ? item.newClassId : undefined,
        lineIds: [item.lineId],
      });
    }
  }

  let firstPeriodClosedErr: ServiceError | null = null;
  let periodClosedGroups = 0;
  for (const grp of reclassGroups.values()) {
    try {
      const res: ReclassifyResult = await reclassifyLines(ctx, {
        lineIds: grp.lineIds,
        newAccountId: grp.newAccountId ?? undefined,
        newClassId: grp.newClassId,
        mode: 'skip_ineligible',
      });
      linesReclassified += res.linesChanged;
      entriesChanged += res.entriesChanged;
      documentsUpdated += res.documentsUpdated;
      batches.push({
        batchId: res.batchId,
        linesChanged: res.linesChanged,
        newAccountId: grp.newAccountId,
        newClassId: grp.newClassId,
      });
      const grpSkipped = new Set<string>();
      for (const s of res.skipped) {
        skipped.push(s);
        skippedLineIds.add(s.lineId);
        grpSkipped.add(s.lineId);
      }
      for (const lid of grp.lineIds) {
        if (!grpSkipped.has(lid)) reclassifiedLineIds.add(lid);
      }
    } catch (err) {
      if (err instanceof ServiceError && err.code === 'PERIOD_CLOSED') {
        if (!firstPeriodClosedErr) firstPeriodClosedErr = err;
        periodClosedGroups += 1;
        for (const lid of grp.lineIds) {
          const cur = ownedById.get(lid)!;
          skippedLineIds.add(lid);
          skipped.push({
            lineId: lid,
            entryId: cur.entryId,
            entryNumber: cur.entryNumber,
            reason: err.message,
            code: 'PERIOD_CLOSED',
          });
        }
        continue;
      }
      throw err;
    }
  }

  // If every reclass group failed solely due to PERIOD_CLOSED and nothing else was resolved,
  // re-throw PERIOD_CLOSED so lib/client.ts prompts for the closing-date password.
  if (
    firstPeriodClosedErr &&
    reclassGroups.size > 0 &&
    periodClosedGroups === reclassGroups.size &&
    linesReclassified === 0 &&
    nonReclassItemCount === 0
  ) {
    throw firstPeriodClosedErr;
  }

  // Update tickmarks in one transaction.
  const actor = await resolveActorLabel(ctx);
  let tickmarksUpdated = 0;
  await inTransaction(ctx, async (tx) => {
    const now = new Date();
    for (const item of items) {
      const wasSkipped = skippedLineIds.has(item.lineId);
      const wasReclassified = reclassifiedLineIds.has(item.lineId);
      const targetStatus: TickmarkStatus = wasSkipped
        ? 'needs_client'
        : item.markStatus ?? input.defaultMarkStatus ?? (wasReclassified ? 'adjusted' : 'reviewed');

      const [existing] = await tx.db
        .select()
        .from(reviewTickmarks)
        .where(
          and(
            eq(reviewTickmarks.companyId, tx.companyId),
            eq(reviewTickmarks.entityType, 'journal_line'),
            eq(reviewTickmarks.entityKey, item.lineId),
          ),
        )
        .limit(1);

      const nextAnswer =
        item.clientAnswer === undefined
          ? (existing?.clientAnswer ?? null)
          : cleanText(item.clientAnswer, 4000, 'clientAnswer');
      const nextNote =
        item.note === undefined ? (existing?.note ?? null) : cleanText(item.note, 4000, 'note');

      if (existing) {
        const [updated] = await tx.db
          .update(reviewTickmarks)
          .set({
            status: targetStatus,
            clientAnswer: nextAnswer,
            note: nextNote,
            updatedBy: actor,
            updatedAt: now,
          })
          .where(and(eq(reviewTickmarks.id, existing.id), eq(reviewTickmarks.companyId, tx.companyId)))
          .returning();
        await writeAudit(tx, {
          action: 'update',
          entityType: 'review_tickmark',
          entityId: updated.id,
          oldValues: { status: existing.status, clientAnswer: existing.clientAnswer, note: existing.note },
          newValues: { status: updated.status, clientAnswer: updated.clientAnswer, note: updated.note },
        });
      } else {
        const [inserted] = await tx.db
          .insert(reviewTickmarks)
          .values({
            companyId: tx.companyId,
            entityType: 'journal_line',
            entityKey: item.lineId,
            status: targetStatus,
            clientAnswer: nextAnswer,
            note: nextNote,
            updatedBy: actor,
            createdAt: now,
            updatedAt: now,
          })
          .returning();
        await writeAudit(tx, {
          action: 'create',
          entityType: 'review_tickmark',
          entityId: inserted.id,
          newValues: {
            entityType: inserted.entityType,
            entityKey: inserted.entityKey,
            status: inserted.status,
            clientAnswer: inserted.clientAnswer,
          },
        });
      }
      tickmarksUpdated += 1;
    }
  });

  return {
    linesReclassified,
    entriesChanged,
    documentsUpdated,
    tickmarksUpdated,
    batches,
    skipped,
  };
}
