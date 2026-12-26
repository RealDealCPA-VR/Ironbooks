/**
 * Real-time non-blocking pre-save Entry Guardrails (Pillar 3).
 *
 * Checks draft transactions before the user saves and returns crisp, actionable,
 * non-blocking warnings (`EntryGuardrailWarning[]` from lib/types/uxSuite.ts):
 *  1. `duplicate`       — exact-penny match + matching payee/vendor/customer within ±3 days
 *                         (excluding voided entries and the current `excludeEntryId`/`excludeDocId`).
 *  2. `unusual_account` — vendor/payee coding memory over the last 5–10 posted expense/bill lines
 *                         (≥3 prior lines and ≥70% using one non-control account A while the draft
 *                         picks a different non-control account B).
 *  3. `year_boundary`   — classic Jan–Feb prior-year date typo, >90 days in the future,
 *                         or >2 years in the past.
 *  4. `unusual_sign`    — negative amount on expense/bill/deposit/invoice/sales_receipt/credit_memo
 *                         (unless refund), expense/bill coded to an income account, deposit coded
 *                         to an expense account, or A/R sales form coded to an expense account.
 *
 * Security & performance invariants:
 *  - Every query is company-scoped (`ctx.companyId`) and bounded by narrow date ranges / limits.
 *  - Respects `ctx.access` area permissions before reading vendor/customer/banking/accounting data,
 *    and never queries masked fields (SSN, taxId, accountNumber).
 *  - Strictly read-only and non-blocking (`hasBlocking: false`, `canOverride: true`).
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from 'drizzle-orm';
import {
  accounts,
  billLines,
  bills,
  creditMemos,
  customers,
  depositLines,
  deposits,
  expenseLines,
  expenses,
  invoices,
  journalEntries,
  journalEntryLines,
  otherNames,
  salesReceipts,
  vendors,
} from '@/lib/db/schema';
import { Money, formatCurrency, toAmountString } from '@/lib/money';
import { canRef, type AccessRef } from '@/lib/permissions/model';
import { addDaysIso, todayInTimeZone } from '@/lib/preferences';
import type { EntryGuardrailCheckResponse, EntryGuardrailWarning } from '@/lib/types/uxSuite';
import type { EntryGuardrailCheckInput } from '@/lib/validation/uxGuardrails';
import type { ServiceContext } from './_base';
import { getCompany, getPreferences } from './company';
import { controlAccountIds } from './accountant/reclassify';

export interface GuardrailWarning extends EntryGuardrailWarning {
  relatedEntryId?: string;
  relatedHref?: string;
  suggestedAccountId?: string;
  suggestedAccountLabel?: string;
}

export interface EntryGuardrailsResult extends EntryGuardrailCheckResponse {
  warnings: GuardrailWarning[];
  hasBlocking: false;
}

export interface EntryGuardrailsOptions {
  /** Override today ('YYYY-MM-DD') for deterministic tests. */
  today?: string;
}

const DUPLICATE_WINDOW_DAYS = 3;
const CODING_MEMORY_LIMIT = 10;
const CODING_MEMORY_MIN_LINES = 3;
const CODING_MEMORY_THRESHOLD_PCT = 70; // 70% exact integer check: topCount * 100 >= total * 70
const FUTURE_DAYS_LIMIT = 90;
const PAST_DAYS_LIMIT = 730; // 2 years

function canView(ctx: ServiceContext, ref: AccessRef): boolean {
  return !ctx.access || canRef(ctx.access, ref, 'view');
}

function normalizeText(raw: string | null | undefined): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9&'\s]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function namesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const na = normalizeText(a);
  const nb = normalizeText(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // Allow substring match when the shorter token is specific enough (>= 4 chars).
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  return shorter.length >= 4 && longer.includes(shorter);
}

function isoDayOf(d: Date | string): string {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  const dt = d instanceof Date ? d : new Date(d);
  return dt.toISOString().slice(0, 10);
}

function daysBetweenIso(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

function formatShortMmDd(iso: string, refYear?: number): string {
  const [y, m, d] = iso.split('-');
  if (refYear && Number(y) !== refYear) return `${m}/${d}/${y}`;
  return `${m}/${d}`;
}

function formatAccountLabel(a: { code: string; name: string }): string {
  return a.code ? `${a.code} · ${a.name}` : a.name;
}

function expenseDocLabel(method: string, reference: string | null): string {
  const ref = reference?.trim();
  if (method === 'credit_card') return ref ? `Card charge #${ref}` : 'Card charge';
  if (method === 'cash') return ref ? `Cash expense #${ref}` : 'Cash expense';
  return ref ? `Check #${ref}` : 'Check';
}

// ---------------------------------------------------------------------------
// 1. Duplicate Detector
// ---------------------------------------------------------------------------

async function checkDuplicates(
  ctx: ServiceContext,
  input: EntryGuardrailCheckInput,
  resolvedPayeeName: string | null,
  currency: string,
): Promise<GuardrailWarning | null> {
  const absAmount = Money.abs(input.amount);
  if (absAmount.isZero()) return null;
  const absStr = toAmountString(absAmount);
  const inputYear = Number(input.date.slice(0, 4));
  const winStart = new Date(`${addDaysIso(input.date, -DUPLICATE_WINDOW_DAYS)}T00:00:00.000Z`);
  const winEnd = new Date(`${addDaysIso(input.date, DUPLICATE_WINDOW_DAYS)}T23:59:59.999Z`);

  interface DupHit {
    dateDiff: number;
    docId: string;
    entryId: string | null;
    href: string;
    label: string;
    dateIso: string;
    amountStr: string;
  }
  const hits: DupHit[] = [];

  const targetPayee = resolvedPayeeName || input.payeeName?.trim() || null;

  if (input.kind === 'expense' || input.kind === 'bill') {
    const hasIdentity = Boolean(input.vendorId || targetPayee);
    if (!hasIdentity) return null;

    // Check posted non-void expenses within ±3 days with exact penny match.
    if (canView(ctx, 'banking')) {
      const expRows = await ctx.db
        .select({
          id: expenses.id,
          vendorId: expenses.vendorId,
          payeeName: expenses.payeeName,
          vendorName: vendors.displayName,
          otherName: otherNames.name,
          date: expenses.date,
          method: expenses.method,
          reference: expenses.reference,
          total: expenses.total,
          postedEntryId: expenses.postedEntryId,
        })
        .from(expenses)
        .leftJoin(vendors, eq(expenses.vendorId, vendors.id))
        .leftJoin(otherNames, eq(expenses.otherNameId, otherNames.id))
        .where(
          and(
            eq(expenses.companyId, ctx.companyId),
            isNull(expenses.voidedAt),
            isNotNull(expenses.postedEntryId),
            gte(expenses.date, winStart),
            lte(expenses.date, winEnd),
            sql`ABS(${expenses.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      for (const r of expRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId === input.excludeEntryId) continue;
        const rowPayee = r.vendorName || r.otherName || r.payeeName;
        const matchesParty =
          (Boolean(input.vendorId) && r.vendorId === input.vendorId) ||
          namesMatch(targetPayee, rowPayee);
        if (!matchesParty || !r.postedEntryId) continue;
        const dateIso = isoDayOf(r.date);
        hits.push({
          dateDiff: Math.abs(daysBetweenIso(input.date, dateIso)),
          docId: r.id,
          entryId: r.postedEntryId,
          href: `/expenses?focus=${r.id}`,
          label: expenseDocLabel(r.method, r.reference),
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }

    // Check posted non-void bills within ±3 days with exact penny match.
    if (canView(ctx, 'vendors')) {
      const billRows = await ctx.db
        .select({
          id: bills.id,
          vendorId: bills.vendorId,
          vendorName: vendors.displayName,
          billNumber: bills.billNumber,
          date: bills.date,
          total: bills.total,
          postedEntryId: bills.postedEntryId,
        })
        .from(bills)
        .innerJoin(vendors, eq(bills.vendorId, vendors.id))
        .where(
          and(
            eq(bills.companyId, ctx.companyId),
            ne(bills.status, 'void'),
            ne(bills.status, 'draft'),
            isNotNull(bills.postedEntryId),
            gte(bills.date, winStart),
            lte(bills.date, winEnd),
            sql`ABS(${bills.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      for (const r of billRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId === input.excludeEntryId) continue;
        const matchesParty =
          (Boolean(input.vendorId) && r.vendorId === input.vendorId) ||
          namesMatch(targetPayee, r.vendorName);
        if (!matchesParty || !r.postedEntryId) continue;
        const dateIso = isoDayOf(r.date);
        const ref = r.billNumber?.trim();
        hits.push({
          dateDiff: Math.abs(daysBetweenIso(input.date, dateIso)),
          docId: r.id,
          entryId: r.postedEntryId,
          href: `/bills?open=${r.id}`,
          label: ref ? `Bill #${ref}` : 'Bill',
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }
  } else if (input.kind === 'deposit') {
    if (canView(ctx, 'banking')) {
      const depRows = await ctx.db
        .select({
          id: deposits.id,
          date: deposits.date,
          total: deposits.total,
          memo: deposits.memo,
          postedEntryId: deposits.postedEntryId,
        })
        .from(deposits)
        .where(
          and(
            eq(deposits.companyId, ctx.companyId),
            isNull(deposits.voidedAt),
            isNotNull(deposits.postedEntryId),
            gte(deposits.date, winStart),
            lte(deposits.date, winEnd),
            sql`ABS(${deposits.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      const candidateIds = depRows
        .filter((r) => !(input.excludeDocId && r.id === input.excludeDocId) && !(input.excludeEntryId && r.postedEntryId === input.excludeEntryId))
        .map((r) => r.id);

      // Load deposit line entityIds for customer matching when needed.
      const depEntities = new Map<string, Set<string>>();
      if (candidateIds.length > 0 && input.customerId) {
        const lineRows = await ctx.db
          .select({ depositId: depositLines.depositId, entityId: depositLines.entityId })
          .from(depositLines)
          .where(and(inArray(depositLines.depositId, candidateIds), isNotNull(depositLines.entityId)));
        for (const lr of lineRows) {
          if (!lr.entityId) continue;
          const set = depEntities.get(lr.depositId) ?? new Set<string>();
          set.add(lr.entityId);
          depEntities.set(lr.depositId, set);
        }
      }

      for (const r of depRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId === input.excludeEntryId) continue;
        if (!r.postedEntryId) continue;
        const dateIso = isoDayOf(r.date);
        const dateDiff = Math.abs(daysBetweenIso(input.date, dateIso));
        const hasIdentity = Boolean(input.customerId || targetPayee);
        let matchesParty = false;
        if (hasIdentity) {
          if (input.customerId && depEntities.get(r.id)?.has(input.customerId)) matchesParty = true;
          else if (targetPayee && namesMatch(targetPayee, r.memo)) matchesParty = true;
        } else {
          // Without a customer/memo on a deposit, only flag exact-day exact-amount duplicates.
          matchesParty = dateDiff === 0;
        }
        if (!matchesParty) continue;
        hits.push({
          dateDiff,
          docId: r.id,
          entryId: r.postedEntryId,
          href: `/deposits?open=${r.id}`,
          label: 'Deposit',
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }
  } else if (input.kind === 'journal') {
    const hasIdentity = Boolean(input.vendorId || input.customerId || targetPayee);
    if (hasIdentity && canView(ctx, 'accounting')) {
      const jeRows = await ctx.db
        .select({
          id: journalEntries.id,
          entryNumber: journalEntries.entryNumber,
          date: journalEntries.date,
          description: journalEntries.description,
          reference: journalEntries.reference,
          totalDebit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
        })
        .from(journalEntries)
        .innerJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(
          and(
            eq(journalEntries.companyId, ctx.companyId),
            eq(journalEntries.status, 'posted'),
            isNull(journalEntries.voidedAt),
            isNull(journalEntries.deletedAt),
            gte(journalEntries.date, winStart),
            lte(journalEntries.date, winEnd),
          ),
        )
        .groupBy(journalEntries.id)
        .having(sql`COALESCE(SUM(${journalEntryLines.debit}), 0) = ${absStr}::numeric`)
        .limit(50);

      const candidateIds = jeRows
        .filter((r) => !(input.excludeEntryId && r.id === input.excludeEntryId))
        .map((r) => r.id);

      const jeEntities = new Map<string, Set<string>>();
      if (candidateIds.length > 0 && (input.vendorId || input.customerId)) {
        const lineEntities = await ctx.db
          .select({ entryId: journalEntryLines.journalEntryId, entityId: journalEntryLines.entityId })
          .from(journalEntryLines)
          .where(and(inArray(journalEntryLines.journalEntryId, candidateIds), isNotNull(journalEntryLines.entityId)));
        for (const le of lineEntities) {
          if (!le.entityId) continue;
          const set = jeEntities.get(le.entryId) ?? new Set<string>();
          set.add(le.entityId);
          jeEntities.set(le.entryId, set);
        }
      }

      for (const r of jeRows) {
        if (input.excludeEntryId && r.id === input.excludeEntryId) continue;
        const ents = jeEntities.get(r.id);
        const matchesParty =
          (Boolean(input.vendorId) && Boolean(ents?.has(input.vendorId!))) ||
          (Boolean(input.customerId) && Boolean(ents?.has(input.customerId!))) ||
          namesMatch(targetPayee, r.description);
        if (!matchesParty) continue;
        const dateIso = isoDayOf(r.date);
        hits.push({
          dateDiff: Math.abs(daysBetweenIso(input.date, dateIso)),
          docId: r.id,
          entryId: r.id,
          href: `/journal?focus=${r.id}`,
          label: `Journal Entry #${r.entryNumber}`,
          dateIso,
          amountStr: toAmountString(Money.abs(r.totalDebit)),
        });
      }
    }
  } else if (input.kind === 'invoice') {
    const hasIdentity = Boolean(input.customerId || targetPayee);
    if (hasIdentity && canView(ctx, 'customers')) {
      const invRows = await ctx.db
        .select({
          id: invoices.id,
          customerId: invoices.customerId,
          customerName: customers.displayName,
          invoiceNumber: invoices.invoiceNumber,
          refNumber: invoices.refNumber,
          date: invoices.date,
          total: invoices.total,
          postedEntryId: invoices.postedEntryId,
        })
        .from(invoices)
        .innerJoin(customers, eq(invoices.customerId, customers.id))
        .where(
          and(
            eq(invoices.companyId, ctx.companyId),
            ne(invoices.status, 'void'),
            gte(invoices.date, winStart),
            lte(invoices.date, winEnd),
            sql`ABS(${invoices.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      for (const r of invRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId && r.postedEntryId === input.excludeEntryId) continue;
        const matchesParty = input.customerId
          ? r.customerId === input.customerId
          : namesMatch(targetPayee, r.customerName);
        if (!matchesParty) continue;
        const dateIso = isoDayOf(r.date);
        const num = r.refNumber?.trim() || String(r.invoiceNumber);
        hits.push({
          dateDiff: Math.abs(daysBetweenIso(input.date, dateIso)),
          docId: r.id,
          entryId: r.postedEntryId ?? null,
          href: `/invoices?open=${r.id}`,
          label: `Invoice #${num}`,
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }
  } else if (input.kind === 'sales_receipt') {
    if (canView(ctx, 'customers')) {
      const srRows = await ctx.db
        .select({
          id: salesReceipts.id,
          customerId: salesReceipts.customerId,
          customerName: customers.displayName,
          receiptNumber: salesReceipts.receiptNumber,
          refNumber: salesReceipts.refNumber,
          date: salesReceipts.date,
          total: salesReceipts.total,
          memo: salesReceipts.memo,
          postedEntryId: salesReceipts.postedEntryId,
        })
        .from(salesReceipts)
        .leftJoin(customers, eq(salesReceipts.customerId, customers.id))
        .where(
          and(
            eq(salesReceipts.companyId, ctx.companyId),
            ne(salesReceipts.status, 'void'),
            gte(salesReceipts.date, winStart),
            lte(salesReceipts.date, winEnd),
            sql`ABS(${salesReceipts.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      for (const r of srRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId && r.postedEntryId === input.excludeEntryId) continue;
        const dateIso = isoDayOf(r.date);
        const dateDiff = Math.abs(daysBetweenIso(input.date, dateIso));
        let matchesParty = false;
        if (input.customerId) {
          matchesParty = r.customerId === input.customerId;
        } else if (targetPayee) {
          matchesParty = namesMatch(targetPayee, r.customerName) || namesMatch(targetPayee, r.memo);
        } else {
          // Walk-in sales receipts without a customer: only flag exact-day walk-in duplicates.
          matchesParty = dateDiff === 0 && r.customerId === null;
        }
        if (!matchesParty) continue;
        const num = r.refNumber?.trim() || String(r.receiptNumber);
        hits.push({
          dateDiff,
          docId: r.id,
          entryId: r.postedEntryId ?? null,
          href: `/sales-receipts?open=${r.id}`,
          label: `Sales Receipt #${num}`,
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }
  } else if (input.kind === 'credit_memo') {
    const hasIdentity = Boolean(input.customerId || targetPayee);
    if (hasIdentity && canView(ctx, 'customers')) {
      const cmRows = await ctx.db
        .select({
          id: creditMemos.id,
          customerId: creditMemos.customerId,
          customerName: customers.displayName,
          memoNumber: creditMemos.memoNumber,
          refNumber: creditMemos.refNumber,
          date: creditMemos.date,
          total: creditMemos.total,
          postedEntryId: creditMemos.postedEntryId,
        })
        .from(creditMemos)
        .innerJoin(customers, eq(creditMemos.customerId, customers.id))
        .where(
          and(
            eq(creditMemos.companyId, ctx.companyId),
            ne(creditMemos.status, 'void'),
            gte(creditMemos.date, winStart),
            lte(creditMemos.date, winEnd),
            sql`ABS(${creditMemos.total}) = ${absStr}::numeric`,
          ),
        )
        .limit(50);

      for (const r of cmRows) {
        if (input.excludeDocId && r.id === input.excludeDocId) continue;
        if (input.excludeEntryId && r.postedEntryId && r.postedEntryId === input.excludeEntryId) continue;
        const matchesParty = input.customerId
          ? r.customerId === input.customerId
          : namesMatch(targetPayee, r.customerName);
        if (!matchesParty) continue;
        const dateIso = isoDayOf(r.date);
        const num = r.refNumber?.trim() || String(r.memoNumber);
        hits.push({
          dateDiff: Math.abs(daysBetweenIso(input.date, dateIso)),
          docId: r.id,
          entryId: r.postedEntryId ?? null,
          href: `/credit-memos?open=${r.id}`,
          label: `Credit Memo #${num}`,
          dateIso,
          amountStr: toAmountString(Money.abs(r.total)),
        });
      }
    }
  }

  if (hits.length === 0) return null;
  hits.sort((a, b) => a.dateDiff - b.dateDiff || b.dateIso.localeCompare(a.dateIso));
  const best = hits[0];
  const msg = `Looks identical to ${best.label} on ${formatShortMmDd(best.dateIso, inputYear)} for ${formatCurrency(best.amountStr, currency)}`;
  const relatedKey = best.entryId ?? best.docId;

  return {
    id: `duplicate:${relatedKey}`,
    code: 'duplicate',
    severity: 'warning',
    title: 'Possible duplicate transaction',
    message: msg,
    field: 'amount',
    href: best.href,
    ...(best.entryId ? { relatedId: best.entryId, relatedEntryId: best.entryId } : {}),
    relatedHref: best.href,
    canOverride: true,
    metadata: {
      relatedDocId: best.docId,
      ...(best.entryId ? { relatedEntryId: best.entryId } : {}),
      relatedHref: best.href,
      date: best.dateIso,
      amount: best.amountStr,
      dateDiffDays: best.dateDiff,
    },
  };
}

// ---------------------------------------------------------------------------
// 2. Vendor Coding Memory
// ---------------------------------------------------------------------------

async function checkVendorCodingMemory(
  ctx: ServiceContext,
  input: EntryGuardrailCheckInput,
  resolvedPayeeName: string | null,
  selectedAccounts: Array<{ id: string; code: string; name: string; type: string; subtype: string; isActive: boolean }>,
  controlIds: Set<string>,
): Promise<GuardrailWarning | null> {
  if (input.kind !== 'expense' && input.kind !== 'bill' && !(input.kind === 'journal' && input.vendorId)) {
    return null;
  }
  const payeeLabel = resolvedPayeeName || input.payeeName?.trim() || null;
  if (!input.vendorId && (!payeeLabel || normalizeText(payeeLabel).length < 2)) return null;

  const selectedNonControl = selectedAccounts.filter((a) => !controlIds.has(a.id));
  if (selectedNonControl.length === 0) return null;

  // Match vendorId if given, or resolve vendorId by normalized displayName (ignoring punctuation/case/whitespace) when only payeeName is typed.
  let matchedVendorId = input.vendorId ?? null;
  let displayPayee = payeeLabel ?? 'This vendor';
  if (!matchedVendorId && payeeLabel && canView(ctx, 'vendors')) {
    const normTarget = normalizeText(payeeLabel);
    const vRows = await ctx.db
      .select({ id: vendors.id, displayName: vendors.displayName })
      .from(vendors)
      .where(
        and(
          eq(vendors.companyId, ctx.companyId),
          sql`TRIM(regexp_replace(regexp_replace(LOWER(COALESCE(${vendors.displayName}, '')), '[^a-z0-9&''\\s]+', ' ', 'g'), '\\s+', ' ', 'g')) = ${normTarget}`,
        ),
      )
      .limit(1);
    if (vRows[0]) {
      matchedVendorId = vRows[0].id;
      displayPayee = vRows[0].displayName;
    }
  }

  interface HistoryLine {
    accountId: string;
    dateMs: number;
    createdMs: number;
  }
  const history: HistoryLine[] = [];

  if (canView(ctx, 'banking')) {
    const expCond = matchedVendorId
      ? eq(expenses.vendorId, matchedVendorId)
      : sql`TRIM(regexp_replace(regexp_replace(LOWER(COALESCE(${expenses.payeeName}, '')), '[^a-z0-9&''\\s]+', ' ', 'g'), '\\s+', ' ', 'g')) = ${normalizeText(payeeLabel)}`;
    const expHist = await ctx.db
      .select({
        expenseId: expenses.id,
        postedEntryId: expenses.postedEntryId,
        accountId: expenseLines.accountId,
        date: expenses.date,
        createdAt: expenses.createdAt,
      })
      .from(expenseLines)
      .innerJoin(expenses, eq(expenseLines.expenseId, expenses.id))
      .where(
        and(
          eq(expenses.companyId, ctx.companyId),
          isNull(expenses.voidedAt),
          isNotNull(expenses.postedEntryId),
          expCond,
        ),
      )
      .orderBy(desc(expenses.date), desc(expenses.createdAt))
      .limit(CODING_MEMORY_LIMIT * 2);

    for (const r of expHist) {
      if (input.excludeDocId && r.expenseId === input.excludeDocId) continue;
      if (input.excludeEntryId && r.postedEntryId === input.excludeEntryId) continue;
      if (controlIds.has(r.accountId)) continue;
      history.push({
        accountId: r.accountId,
        dateMs: r.date.getTime(),
        createdMs: r.createdAt.getTime(),
      });
    }
  }

  if (matchedVendorId && canView(ctx, 'vendors')) {
    const billHist = await ctx.db
      .select({
        billId: bills.id,
        postedEntryId: bills.postedEntryId,
        accountId: billLines.accountId,
        date: bills.date,
        createdAt: bills.createdAt,
      })
      .from(billLines)
      .innerJoin(bills, eq(billLines.billId, bills.id))
      .where(
        and(
          eq(bills.companyId, ctx.companyId),
          ne(bills.status, 'void'),
          ne(bills.status, 'draft'),
          isNotNull(bills.postedEntryId),
          eq(bills.vendorId, matchedVendorId),
        ),
      )
      .orderBy(desc(bills.date), desc(bills.createdAt))
      .limit(CODING_MEMORY_LIMIT * 2);

    for (const r of billHist) {
      if (input.excludeDocId && r.billId === input.excludeDocId) continue;
      if (input.excludeEntryId && r.postedEntryId === input.excludeEntryId) continue;
      if (controlIds.has(r.accountId)) continue;
      history.push({
        accountId: r.accountId,
        dateMs: r.date.getTime(),
        createdMs: r.createdAt.getTime(),
      });
    }
  }

  if (history.length < CODING_MEMORY_MIN_LINES) return null;

  history.sort((a, b) => b.dateMs - a.dateMs || b.createdMs - a.createdMs);
  const recent = history.slice(0, CODING_MEMORY_LIMIT);
  const counts = new Map<string, number>();
  for (const h of recent) {
    counts.set(h.accountId, (counts.get(h.accountId) ?? 0) + 1);
  }

  let topAccountId: string | null = null;
  let topCount = 0;
  for (const [acctId, count] of counts) {
    if (count > topCount) {
      topAccountId = acctId;
      topCount = count;
    }
  }
  if (!topAccountId) return null;
  if (topCount * 100 < recent.length * CODING_MEMORY_THRESHOLD_PCT) return null;

  // If any selected line already uses the usual account (e.g. a split), don't nag.
  if (selectedNonControl.some((a) => a.id === topAccountId)) return null;

  const [suggestedAcct] = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, topAccountId)))
    .limit(1);
  if (!suggestedAcct || !suggestedAcct.isActive) return null;

  const suggestedLabel = formatAccountLabel(suggestedAcct);
  return {
    id: `unusual_account:${topAccountId}`,
    code: 'unusual_account',
    severity: 'info',
    title: 'Unusual account for this payee',
    message: `${displayPayee} is usually coded to ${suggestedLabel} (${topCount} of ${recent.length} times)`,
    field: 'accountIds',
    suggestedAccountId: suggestedAcct.id,
    suggestedAccountLabel: suggestedLabel,
    canOverride: true,
    metadata: {
      suggestedAccountId: suggestedAcct.id,
      suggestedAccountLabel: suggestedLabel,
      matchedCount: topCount,
      sampleSize: recent.length,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Year-Boundary Typo & Stale/Future Date
// ---------------------------------------------------------------------------

export function checkDateGuardrail(dateIso: string, todayIso: string): GuardrailWarning | null {
  const [ty, tm] = todayIso.split('-').map(Number);
  const [dy, dm, dd] = dateIso.split('-').map(Number);
  const diffDays = daysBetweenIso(todayIso, dateIso);

  // Classic Jan–Feb prior-year typo (e.g. typing 2025 in Jan/Feb 2026).
  if ((tm === 1 || tm === 2) && dy === ty - 1) {
    const maybeThisYear =
      dm === 1 || dm === 2
        ? ` Did you mean ${ty}-${String(dm).padStart(2, '0')}-${String(dd).padStart(2, '0')}?`
        : '';
    return {
      id: `year_boundary:prior_year:${dateIso}`,
      code: 'year_boundary',
      severity: 'warning',
      title: 'Prior-year date',
      message: `Date ${dateIso} is in ${dy} (last year).${maybeThisYear} Double-check the year before saving.`,
      field: 'date',
      canOverride: true,
      metadata: { reason: 'jan_feb_prior_year', date: dateIso, today: todayIso, diffDays },
    };
  }

  if (diffDays > FUTURE_DAYS_LIMIT) {
    return {
      id: `year_boundary:future:${dateIso}`,
      code: 'year_boundary',
      severity: 'warning',
      title: 'Date is far in the future',
      message: `Date ${dateIso} is ${diffDays} days in the future. Double-check the year before saving.`,
      field: 'date',
      canOverride: true,
      metadata: { reason: 'far_future', date: dateIso, today: todayIso, diffDays },
    };
  }

  if (diffDays < -PAST_DAYS_LIMIT) {
    return {
      id: `year_boundary:stale:${dateIso}`,
      code: 'year_boundary',
      severity: 'warning',
      title: 'Date is more than 2 years ago',
      message: `Date ${dateIso} is over 2 years in the past (${Math.abs(diffDays)} days ago). Double-check the year before saving.`,
      field: 'date',
      canOverride: true,
      metadata: { reason: 'stale_past', date: dateIso, today: todayIso, diffDays },
    };
  }

  return null;
}

// ---------------------------------------------------------------------------
// 4. Sign / Direction Guardrail
// ---------------------------------------------------------------------------

function checkSignAndDirection(
  input: EntryGuardrailCheckInput,
  selectedAccounts: Array<{ id: string; code: string; name: string; type: string; subtype: string }>,
  currency: string,
): GuardrailWarning[] {
  const out: GuardrailWarning[] = [];

  if (
    (input.kind === 'expense' ||
      input.kind === 'bill' ||
      input.kind === 'deposit' ||
      input.kind === 'invoice' ||
      input.kind === 'sales_receipt' ||
      input.kind === 'credit_memo') &&
    !input.isRefund &&
    Money.isNegative(input.amount)
  ) {
    const formatted = formatCurrency(input.amount, currency);
    const message =
      input.kind === 'expense'
        ? `Amount is negative (${formatted}). For a refund or card credit, switch to CC Credit or enter a Vendor Credit instead.`
        : input.kind === 'bill'
          ? `Bill amount is negative (${formatted}). Use a Vendor Credit instead of a negative bill.`
          : input.kind === 'deposit'
            ? `Net deposit is negative (${formatted}). Deposits are normally positive — check cash back or fee deductions.`
            : input.kind === 'invoice'
              ? `Invoice total is negative (${formatted}). Use a Credit Memo instead of a negative invoice.`
              : input.kind === 'sales_receipt'
                ? `Sales receipt total is negative (${formatted}). Use a Credit Memo or customer refund instead of a negative sales receipt.`
                : `Credit memo total is negative (${formatted}). Enter credit memo line amounts as positive numbers — the credit memo automatically reduces A/R.`;
    out.push({
      id: `unusual_sign:negative:${input.kind}`,
      code: 'unusual_sign',
      severity: 'warning',
      title: 'Negative transaction amount',
      message,
      field: 'amount',
      canOverride: true,
      metadata: { reason: 'negative_amount', amount: input.amount },
    });
  }

  if ((input.kind === 'expense' || input.kind === 'bill') && !input.isRefund) {
    const incomeAcct = selectedAccounts.find((a) => a.type === 'revenue');
    if (incomeAcct) {
      const label = formatAccountLabel(incomeAcct);
      out.push({
        id: `unusual_sign:account_direction:${incomeAcct.id}`,
        code: 'unusual_sign',
        severity: 'warning',
        title: 'Income account selected on a spend transaction',
        message: `${label} is an Income account. ${input.kind === 'bill' ? 'Bills' : 'Expenses'} are normally coded to an Expense, COGS, or Asset account.`,
        field: 'accountIds',
        canOverride: true,
        metadata: { reason: 'expense_coded_to_revenue', accountId: incomeAcct.id, accountLabel: label },
      });
    }
  } else if (input.kind === 'deposit') {
    const expenseAcct = selectedAccounts.find((a) => a.type === 'expense');
    if (expenseAcct) {
      const label = formatAccountLabel(expenseAcct);
      out.push({
        id: `unusual_sign:account_direction:${expenseAcct.id}`,
        code: 'unusual_sign',
        severity: 'warning',
        title: 'Expense account selected on a deposit',
        message: `${label} is an Expense account. Deposits are normally coded to an Income, Equity, or Liability account (use a negative line amount for processing fees).`,
        field: 'accountIds',
        canOverride: true,
        metadata: { reason: 'deposit_coded_to_expense', accountId: expenseAcct.id, accountLabel: label },
      });
    }
  } else if (
    input.kind === 'invoice' ||
    input.kind === 'sales_receipt' ||
    input.kind === 'credit_memo'
  ) {
    const expenseAcct = selectedAccounts.find((a) => a.type === 'expense');
    if (expenseAcct) {
      const label = formatAccountLabel(expenseAcct);
      const kindNoun =
        input.kind === 'invoice'
          ? 'Invoices'
          : input.kind === 'sales_receipt'
            ? 'Sales receipts'
            : 'Credit memos';
      const kindSingular =
        input.kind === 'invoice'
          ? 'an invoice'
          : input.kind === 'sales_receipt'
            ? 'a sales receipt'
            : 'a credit memo';
      out.push({
        id: `unusual_sign:account_direction:${expenseAcct.id}`,
        code: 'unusual_sign',
        severity: 'info',
        title: `Expense account selected on ${kindSingular}`,
        message: `${label} is an Expense account. ${kindNoun} are normally coded to an Income / Revenue account (unless offsetting a reimbursable cost).`,
        field: 'accountIds',
        canOverride: true,
        metadata: {
          reason: 'ar_coded_to_expense',
          kind: input.kind,
          accountId: expenseAcct.id,
          accountLabel: label,
        },
      });
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function checkEntryGuardrails(
  ctx: ServiceContext,
  input: EntryGuardrailCheckInput,
  opts: EntryGuardrailsOptions = {},
): Promise<EntryGuardrailsResult> {
  const [prefs, company] = await Promise.all([getPreferences(ctx), getCompany(ctx)]);
  const todayIso = opts.today ?? todayInTimeZone(prefs.timezone);
  const currency =
    typeof company?.settings?.currency === 'string' && /^[A-Z]{3}$/.test(company.settings.currency)
      ? company.settings.currency
      : 'USD';

  const uniqueAccountIds = [...new Set(input.accountIds ?? [])];

  // Resolve vendor/customer display name and selected account metadata in parallel.
  const [vendorRow, customerRow, selectedAccounts, controlIds] = await Promise.all([
    input.vendorId && canView(ctx, 'vendors')
      ? ctx.db
          .select({ displayName: vendors.displayName })
          .from(vendors)
          .where(and(eq(vendors.companyId, ctx.companyId), eq(vendors.id, input.vendorId)))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    input.customerId && canView(ctx, 'customers')
      ? ctx.db
          .select({ displayName: customers.displayName })
          .from(customers)
          .where(and(eq(customers.companyId, ctx.companyId), eq(customers.id, input.customerId)))
          .limit(1)
          .then((r) => r[0] ?? null)
      : Promise.resolve(null),
    uniqueAccountIds.length > 0
      ? ctx.db
          .select({
            id: accounts.id,
            code: accounts.code,
            name: accounts.name,
            type: accounts.type,
            subtype: accounts.subtype,
            isActive: accounts.isActive,
          })
          .from(accounts)
          .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, uniqueAccountIds)))
      : Promise.resolve([]),
    uniqueAccountIds.length > 0 ? controlAccountIds(ctx) : Promise.resolve(new Set<string>()),
  ]);

  const resolvedPayeeName =
    vendorRow?.displayName ?? customerRow?.displayName ?? (input.payeeName?.trim() || null);

  const [dupWarning, codingWarning] = await Promise.all([
    checkDuplicates(ctx, input, resolvedPayeeName, currency),
    checkVendorCodingMemory(ctx, input, resolvedPayeeName, selectedAccounts, controlIds),
  ]);

  const dateWarning = checkDateGuardrail(input.date, todayIso);
  const signWarnings = checkSignAndDirection(input, selectedAccounts, currency);

  const warnings: GuardrailWarning[] = [
    ...(dupWarning ? [dupWarning] : []),
    ...(codingWarning ? [codingWarning] : []),
    ...(dateWarning ? [dateWarning] : []),
    ...signWarnings,
  ];

  return { warnings, hasBlocking: false };
}
