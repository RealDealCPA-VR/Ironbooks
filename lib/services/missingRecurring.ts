/**
 * Missing-Recurring Radar (Pillar 3).
 *
 * Analyzes the last 6 months (configurable 3–12) of posted expenses, bills, invoices, and deposits
 * grouped by normalized payee/vendor/customer + account:
 *  - Identifies regular monthly patterns: appeared in ≥3 distinct prior months with consistent
 *    typical day-of-month (±6 days of median day-of-month) and non-zero amount.
 *  - Detects items overdue in the current month: reference day > typical day-of-month + 5 days
 *    (clamped to days in the current month) AND no transaction posted for that payee in the
 *    current month yet.
 *  - Returns structured `MissingRecurringItem[]` with 1-click `prefillHref` for direct entry.
 *
 * Security & performance invariants:
 *  - Strictly company-scoped (`ctx.companyId`) and date-windowed with query caps.
 *  - Respects `ctx.access` area permissions (never reads vendor/customer/banking tables for roles
 *    lacking view permission on that area) and selects zero sensitive/masked columns.
 */
import { createHash } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, ne } from 'drizzle-orm';
import {
  accounts,
  billLines,
  bills,
  customers,
  depositLines,
  deposits,
  expenseLines,
  expenses,
  invoiceLines,
  invoices,
  otherNames,
  vendors,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { normalizeDescription, patternNamesNoPayee } from '@/lib/bankRules/core';
import { canRef, type AccessRef } from '@/lib/permissions/model';
import { todayInTimeZone } from '@/lib/preferences';
import type { ServiceContext } from './_base';
import { getPreferences } from './company';

export type MissingRecurringKind = 'expense' | 'bill' | 'invoice' | 'deposit';

export interface MissingRecurringItem {
  /** Stable identifier for this recurring pattern (`<kind>:<partyKey>:<accountId>`). */
  id: string;
  kind: MissingRecurringKind;
  payeeName: string;
  normalizedPayee: string;
  vendorId: string | null;
  customerId: string | null;
  accountId: string | null;
  accountName: string | null;
  typicalAmount: string;
  typicalDay: number;
  lastSeenDate: string;
  monthsObserved: number;
  lookbackMonths: number;
  daysOverdue: number;
  expectedDate: string;
  prefillHref: string;
}

export interface MissingRecurringResult {
  asOf: string;
  items: MissingRecurringItem[];
}

export interface MissingRecurringOptions {
  /** Reference date 'YYYY-MM-DD' (defaults to today in company timezone). */
  asOf?: string;
  /** Number of prior calendar months to analyze (default 6, range 3–12). */
  lookbackMonths?: number;
  /** Days past typicalDay before flagging overdue (default 5). */
  overdueGraceDays?: number;
}

const DEFAULT_LOOKBACK_MONTHS = 6;
const DEFAULT_OVERDUE_GRACE_DAYS = 5;
const MIN_MONTHS_OBSERVED = 3;
const DAY_CONSISTENCY_TOLERANCE = 6;
const DAY_CONSISTENCY_MIN_PCT = 70;
const QUERY_ROW_CAP = 5000;

function canView(ctx: ServiceContext, ref: AccessRef): boolean {
  return !ctx.access || canRef(ctx.access, ref, 'view');
}

function isoDayOf(d: Date | string): string {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  return (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);
}

function daysInMonth(year: number, month1Based: number): number {
  return new Date(Date.UTC(year, month1Based, 0)).getUTCDate();
}

function shiftMonthStart(year: number, month1Based: number, deltaMonths: number): string {
  const dt = new Date(Date.UTC(year, month1Based - 1 + deltaMonths, 1));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

function medianNumber(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function medianMoney(values: string[]): string {
  const sorted = values.map((v) => Money.abs(v)).sort((a, b) => a.comparedTo(b));
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return toAmountString(sorted[mid]);
  return toAmountString(Money.round2(sorted[mid - 1].plus(sorted[mid]).div(2)));
}

/** Circular day-of-month distance (handles 31st vs 1st across month end cleanly). */
function dayDistance(a: number, b: number): number {
  const raw = Math.abs(a - b);
  return Math.min(raw, 30 - raw);
}

function normalizePayeeKey(raw: string | null | undefined): string {
  const norm = normalizeDescription(raw);
  if (norm && !patternNamesNoPayee(norm)) return norm;
  const fallback = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9&' ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!fallback || fallback.length < 2 || patternNamesNoPayee(fallback)) return '';
  return fallback;
}

/** Deterministic RFC-4122-shaped UUID derived from a key string (compatible with parseAttentionKey). */
export function deterministicUuid(seed: string): string {
  const hex = createHash('sha256').update(seed).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

function buildPrefillHref(item: {
  kind: MissingRecurringKind;
  payeeName: string;
  vendorId: string | null;
  customerId: string | null;
  accountId: string | null;
  typicalAmount: string;
}): string {
  const qs = new URLSearchParams({ new: '1' });
  if (item.kind === 'expense') {
    if (item.vendorId) qs.set('vendorId', item.vendorId);
    else qs.set('payeeName', item.payeeName);
    if (item.accountId) qs.set('accountId', item.accountId);
    qs.set('amount', item.typicalAmount);
    return `/expenses?${qs.toString()}`;
  }
  if (item.kind === 'bill') {
    if (item.vendorId) qs.set('vendorId', item.vendorId);
    if (item.accountId) qs.set('accountId', item.accountId);
    qs.set('amount', item.typicalAmount);
    return `/bills?${qs.toString()}`;
  }
  if (item.kind === 'invoice') {
    if (item.customerId) qs.set('customerId', item.customerId);
    qs.set('amount', item.typicalAmount);
    return `/invoices?${qs.toString()}`;
  }
  if (item.accountId) qs.set('accountId', item.accountId);
  qs.set('amount', item.typicalAmount);
  return `/deposits?${qs.toString()}`;
}

interface Observation {
  kind: MissingRecurringKind;
  direction: 'out' | 'in';
  partyKey: string;
  payeeName: string;
  normalizedPayee: string;
  vendorId: string | null;
  customerId: string | null;
  accountId: string | null;
  accountName: string | null;
  dateIso: string;
  monthKey: string;
  day: number;
  amount: string;
}

/**
 * Detect recurring monthly transactions that appear overdue in `asOf`'s calendar month.
 */
export async function detectMissingRecurring(
  ctx: ServiceContext,
  opts: MissingRecurringOptions = {},
): Promise<MissingRecurringResult> {
  const prefs = await getPreferences(ctx);
  const asOf = opts.asOf ?? todayInTimeZone(prefs.timezone);
  const lookbackMonths = Math.max(3, Math.min(12, Math.trunc(opts.lookbackMonths ?? DEFAULT_LOOKBACK_MONTHS)));
  const overdueGraceDays = Math.max(0, Math.min(25, Math.trunc(opts.overdueGraceDays ?? DEFAULT_OVERDUE_GRACE_DAYS)));

  const [curYear, curMonth, curDay] = asOf.split('-').map(Number);
  const curMonthKey = `${curYear}-${String(curMonth).padStart(2, '0')}`;
  const windowStartIso = shiftMonthStart(curYear, curMonth, -lookbackMonths);
  const windowStart = new Date(`${windowStartIso}T00:00:00.000Z`);
  const windowEnd = new Date(`${asOf}T23:59:59.999Z`);

  const acctRows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const acctLabelById = new Map(acctRows.map((a) => [a.id, a.code ? `${a.code} · ${a.name}` : a.name]));

  // Run all 4 independent table scans in parallel to keep /api/attention fast.
  const [expObs, billObs, invObs, depObs] = await Promise.all([
    // 1. Posted, non-void Expenses
    (async (): Promise<Observation[]> => {
      if (!canView(ctx, 'banking')) return [];
      const out: Observation[] = [];
      const expRows = await ctx.db
        .select({
          id: expenses.id,
          vendorId: expenses.vendorId,
          vendorName: vendors.displayName,
          otherName: otherNames.name,
          payeeName: expenses.payeeName,
          date: expenses.date,
          total: expenses.total,
        })
        .from(expenses)
        .leftJoin(vendors, eq(expenses.vendorId, vendors.id))
        .leftJoin(otherNames, eq(expenses.otherNameId, otherNames.id))
        .where(
          and(
            eq(expenses.companyId, ctx.companyId),
            isNull(expenses.voidedAt),
            isNotNull(expenses.postedEntryId),
            gte(expenses.date, windowStart),
            lte(expenses.date, windowEnd),
          ),
        )
        .orderBy(desc(expenses.date))
        .limit(QUERY_ROW_CAP);

      const expIds = expRows.map((r) => r.id);
      const primaryAcctByExp = new Map<string, string>();
      for (let i = 0; i < expIds.length; i += 500) {
        const chunk = expIds.slice(i, i + 500);
        const lines = await ctx.db
          .select({ expenseId: expenseLines.expenseId, accountId: expenseLines.accountId, amount: expenseLines.amount, lineOrder: expenseLines.lineOrder })
          .from(expenseLines)
          .where(inArray(expenseLines.expenseId, chunk));
        const best = new Map<string, { accountId: string; abs: number }>();
        for (const l of lines) {
          const abs = Math.abs(Number(l.amount) || 0);
          const cur = best.get(l.expenseId);
          if (!cur || abs > cur.abs) best.set(l.expenseId, { accountId: l.accountId, abs });
        }
        for (const [eid, val] of best) primaryAcctByExp.set(eid, val.accountId);
      }

      const allowVendors = canView(ctx, 'vendors');
      for (const r of expRows) {
        if (Money.isZero(r.total)) continue;
        const rawName = (allowVendors ? r.vendorName : null) || r.otherName || r.payeeName || '';
        const normalized = normalizePayeeKey(rawName);
        if (!(r.vendorId && allowVendors) && !normalized) continue;
        const partyKey = r.vendorId && allowVendors ? `vendor:${r.vendorId}` : `payee:${normalized}`;
        const accountId = primaryAcctByExp.get(r.id) ?? null;
        const dateIso = isoDayOf(r.date);
        out.push({
          kind: 'expense',
          direction: 'out',
          partyKey,
          payeeName: rawName.trim() || normalized,
          normalizedPayee: normalized || rawName.trim().toUpperCase(),
          vendorId: r.vendorId && allowVendors ? r.vendorId : null,
          customerId: null,
          accountId,
          accountName: accountId ? acctLabelById.get(accountId) ?? null : null,
          dateIso,
          monthKey: dateIso.slice(0, 7),
          day: Number(dateIso.slice(8, 10)),
          amount: toAmountString(Money.abs(r.total)),
        });
      }
      return out;
    })(),

    // 2. Posted, non-void Bills
    (async (): Promise<Observation[]> => {
      if (!canView(ctx, 'vendors')) return [];
      const out: Observation[] = [];
      const billRows = await ctx.db
        .select({
          id: bills.id,
          vendorId: bills.vendorId,
          vendorName: vendors.displayName,
          date: bills.date,
          total: bills.total,
        })
        .from(bills)
        .innerJoin(vendors, eq(bills.vendorId, vendors.id))
        .where(
          and(
            eq(bills.companyId, ctx.companyId),
            ne(bills.status, 'void'),
            ne(bills.status, 'draft'),
            isNotNull(bills.postedEntryId),
            gte(bills.date, windowStart),
            lte(bills.date, windowEnd),
          ),
        )
        .orderBy(desc(bills.date))
        .limit(QUERY_ROW_CAP);

      const billIds = billRows.map((r) => r.id);
      const primaryAcctByBill = new Map<string, string>();
      for (let i = 0; i < billIds.length; i += 500) {
        const chunk = billIds.slice(i, i + 500);
        const lines = await ctx.db
          .select({ billId: billLines.billId, accountId: billLines.accountId, amount: billLines.amount })
          .from(billLines)
          .where(inArray(billLines.billId, chunk));
        const best = new Map<string, { accountId: string; abs: number }>();
        for (const l of lines) {
          const abs = Math.abs(Number(l.amount) || 0);
          const cur = best.get(l.billId);
          if (!cur || abs > cur.abs) best.set(l.billId, { accountId: l.accountId, abs });
        }
        for (const [bid, val] of best) primaryAcctByBill.set(bid, val.accountId);
      }

      for (const r of billRows) {
        if (Money.isZero(r.total)) continue;
        const normalized = normalizePayeeKey(r.vendorName) || r.vendorName.trim().toUpperCase();
        const accountId = primaryAcctByBill.get(r.id) ?? null;
        const dateIso = isoDayOf(r.date);
        out.push({
          kind: 'bill',
          direction: 'out',
          partyKey: `vendor:${r.vendorId}`,
          payeeName: r.vendorName,
          normalizedPayee: normalized,
          vendorId: r.vendorId,
          customerId: null,
          accountId,
          accountName: accountId ? acctLabelById.get(accountId) ?? null : null,
          dateIso,
          monthKey: dateIso.slice(0, 7),
          day: Number(dateIso.slice(8, 10)),
          amount: toAmountString(Money.abs(r.total)),
        });
      }
      return out;
    })(),

    // 3. Posted, non-void Invoices
    (async (): Promise<Observation[]> => {
      if (!canView(ctx, 'customers')) return [];
      const out: Observation[] = [];
      const invRows = await ctx.db
        .select({
          id: invoices.id,
          customerId: invoices.customerId,
          customerName: customers.displayName,
          date: invoices.date,
          total: invoices.total,
        })
        .from(invoices)
        .innerJoin(customers, eq(invoices.customerId, customers.id))
        .where(
          and(
            eq(invoices.companyId, ctx.companyId),
            ne(invoices.status, 'void'),
            ne(invoices.status, 'draft'),
            isNotNull(invoices.postedEntryId),
            gte(invoices.date, windowStart),
            lte(invoices.date, windowEnd),
          ),
        )
        .orderBy(desc(invoices.date))
        .limit(QUERY_ROW_CAP);

      const invIds = invRows.map((r) => r.id);
      const primaryAcctByInv = new Map<string, string>();
      for (let i = 0; i < invIds.length; i += 500) {
        const chunk = invIds.slice(i, i + 500);
        const lines = await ctx.db
          .select({ invoiceId: invoiceLines.invoiceId, accountId: invoiceLines.accountId, amount: invoiceLines.amount })
          .from(invoiceLines)
          .where(and(inArray(invoiceLines.invoiceId, chunk), isNotNull(invoiceLines.accountId)));
        const best = new Map<string, { accountId: string; abs: number }>();
        for (const l of lines) {
          if (!l.accountId) continue;
          const abs = Math.abs(Number(l.amount) || 0);
          const cur = best.get(l.invoiceId);
          if (!cur || abs > cur.abs) best.set(l.invoiceId, { accountId: l.accountId, abs });
        }
        for (const [iid, val] of best) primaryAcctByInv.set(iid, val.accountId);
      }

      for (const r of invRows) {
        if (Money.isZero(r.total)) continue;
        const normalized = normalizePayeeKey(r.customerName) || r.customerName.trim().toUpperCase();
        const accountId = primaryAcctByInv.get(r.id) ?? null;
        const dateIso = isoDayOf(r.date);
        out.push({
          kind: 'invoice',
          direction: 'in',
          partyKey: `customer:${r.customerId}`,
          payeeName: r.customerName,
          normalizedPayee: normalized,
          vendorId: null,
          customerId: r.customerId,
          accountId,
          accountName: accountId ? acctLabelById.get(accountId) ?? null : null,
          dateIso,
          monthKey: dateIso.slice(0, 7),
          day: Number(dateIso.slice(8, 10)),
          amount: toAmountString(Money.abs(r.total)),
        });
      }
      return out;
    })(),

    // 4. Posted, non-void Deposits (direct income / extra lines with a non-generic payee/memo)
    (async (): Promise<Observation[]> => {
      if (!canView(ctx, 'banking')) return [];
      const out: Observation[] = [];
      const depRows = await ctx.db
        .select({
          id: deposits.id,
          date: deposits.date,
          total: deposits.total,
          memo: deposits.memo,
        })
        .from(deposits)
        .where(
          and(
            eq(deposits.companyId, ctx.companyId),
            isNull(deposits.voidedAt),
            isNotNull(deposits.postedEntryId),
            gte(deposits.date, windowStart),
            lte(deposits.date, windowEnd),
          ),
        )
        .orderBy(desc(deposits.date))
        .limit(QUERY_ROW_CAP);

      const depIds = depRows.map((r) => r.id);
      const extraByDep = new Map<
        string,
        { accountId: string; entityType: string | null; entityId: string | null; description: string | null; amount: string }
      >();
      for (let i = 0; i < depIds.length; i += 500) {
        const chunk = depIds.slice(i, i + 500);
        const lines = await ctx.db
          .select({
            depositId: depositLines.depositId,
            accountId: depositLines.accountId,
            entityType: depositLines.entityType,
            entityId: depositLines.entityId,
            description: depositLines.description,
            amount: depositLines.amount,
          })
          .from(depositLines)
          .where(and(inArray(depositLines.depositId, chunk), isNotNull(depositLines.accountId)));
        for (const l of lines) {
          if (!l.accountId || !Money.gt(l.amount, 0)) continue;
          const cur = extraByDep.get(l.depositId);
          if (!cur || Money.gt(l.amount, cur.amount)) {
            extraByDep.set(l.depositId, {
              accountId: l.accountId,
              entityType: l.entityType,
              entityId: l.entityId,
              description: l.description,
              amount: toAmountString(l.amount),
            });
          }
        }
      }

      const depCustIds = [
        ...new Set([...extraByDep.values()].filter((e) => e.entityType === 'customer' && e.entityId).map((e) => e.entityId!)),
      ];
      const depCustNames = new Map<string, string>();
      if (depCustIds.length > 0 && canView(ctx, 'customers')) {
        const cRows = await ctx.db
          .select({ id: customers.id, displayName: customers.displayName })
          .from(customers)
          .where(and(eq(customers.companyId, ctx.companyId), inArray(customers.id, depCustIds)));
        for (const c of cRows) depCustNames.set(c.id, c.displayName);
      }

      for (const r of depRows) {
        const extra = extraByDep.get(r.id);
        if (!extra || Money.isZero(r.total)) continue;
        const isCust = extra.entityType === 'customer' && extra.entityId && depCustNames.has(extra.entityId);
        const rawName = (isCust ? depCustNames.get(extra.entityId!) : null) || extra.description || r.memo || '';
        const normalized = normalizePayeeKey(rawName);
        if (!isCust && !normalized) continue;
        const partyKey = isCust ? `customer:${extra.entityId}` : `deposit:${normalized}`;
        const dateIso = isoDayOf(r.date);
        out.push({
          kind: 'deposit',
          direction: 'in',
          partyKey,
          payeeName: rawName.trim() || normalized,
          normalizedPayee: normalized || rawName.trim().toUpperCase(),
          vendorId: null,
          customerId: isCust ? extra.entityId : null,
          accountId: extra.accountId,
          accountName: acctLabelById.get(extra.accountId) ?? null,
          dateIso,
          monthKey: dateIso.slice(0, 7),
          day: Number(dateIso.slice(8, 10)),
          amount: extra.amount,
        });
      }
      return out;
    })(),
  ]);

  const observations: Observation[] = [...expObs, ...billObs, ...invObs, ...depObs];

  // Track every (direction, partyKey) already seen in the current month so e.g. paying a recurring
  // vendor via a Bill when they were previously paid via Check never raises a false alarm.
  const seenThisMonth = new Set<string>();
  for (const o of observations) {
    if (o.monthKey === curMonthKey) {
      seenThisMonth.add(`${o.direction}|${o.partyKey}`);
      if (o.normalizedPayee) seenThisMonth.add(`${o.direction}|norm:${o.normalizedPayee}`);
    }
  }

  // Group prior-month observations by (kind, partyKey, accountId).
  const groups = new Map<string, Observation[]>();
  for (const o of observations) {
    if (o.monthKey >= curMonthKey) continue;
    const key = `${o.kind}|${o.partyKey}|${o.accountId ?? 'none'}`;
    const arr = groups.get(key) ?? [];
    arr.push(o);
    groups.set(key, arr);
  }

  const maxDayInCurMonth = daysInMonth(curYear, curMonth);
  const items: MissingRecurringItem[] = [];
  const emittedPartyDirection = new Set<string>();

  for (const [groupKey, list] of groups) {
    const sample = list[0];
    const dirParty = `${sample.direction}|${sample.partyKey}`;
    if (seenThisMonth.has(dirParty)) continue;
    if (sample.normalizedPayee && seenThisMonth.has(`${sample.direction}|norm:${sample.normalizedPayee}`)) continue;

    // Collapse to per-month observations (if multiple in a month, pick the day closest to group median).
    const byMonth = new Map<string, Observation[]>();
    for (const o of list) {
      const arr = byMonth.get(o.monthKey) ?? [];
      arr.push(o);
      byMonth.set(o.monthKey, arr);
    }

    const monthsObserved = byMonth.size;
    if (monthsObserved < MIN_MONTHS_OBSERVED) continue;

    // Choose the best real observed anchor day (never averaging scattered multi-txn months into
    // a phantom midpoint like median([2, 29]) = 16). Each consistent month must actually contain
    // an observation within ±DAY_CONSISTENCY_TOLERANCE of the anchor, AND >=70% of all observed
    // transactions in the group must fall near that recurring day (filtering out frequent/irregular
    // multi-purchase vendors).
    const candidateDays = [...new Set(list.map((o) => o.day))];
    let bestAnchor = candidateDays[0];
    let bestConsistentMonths = 0;
    let bestConsistentObs = 0;
    for (const cand of candidateDays) {
      let cMonths = 0;
      for (const mObs of byMonth.values()) {
        if (mObs.some((o) => dayDistance(o.day, cand) <= DAY_CONSISTENCY_TOLERANCE)) cMonths += 1;
      }
      const cObs = list.filter((o) => dayDistance(o.day, cand) <= DAY_CONSISTENCY_TOLERANCE).length;
      if (
        cMonths > bestConsistentMonths ||
        (cMonths === bestConsistentMonths && cObs > bestConsistentObs)
      ) {
        bestAnchor = cand;
        bestConsistentMonths = cMonths;
        bestConsistentObs = cObs;
      }
    }

    if (bestConsistentMonths < MIN_MONTHS_OBSERVED) continue;
    if (bestConsistentMonths * 100 < monthsObserved * DAY_CONSISTENCY_MIN_PCT) continue;
    if (bestConsistentObs * 100 < list.length * DAY_CONSISTENCY_MIN_PCT) continue;

    // Refine typicalDay from the actual in-cluster observations (using raw days when non-wrapping).
    const inClusterDays = list
      .filter((o) => dayDistance(o.day, bestAnchor) <= DAY_CONSISTENCY_TOLERANCE)
      .map((o) => o.day);
    const wrapsMonthBoundary = inClusterDays.some((d) => d <= 6) && inClusterDays.some((d) => d >= 25);
    const typicalDay = wrapsMonthBoundary
      ? bestAnchor
      : Math.max(1, Math.min(31, Math.round(medianNumber(inClusterDays))));

    const effectiveDay = Math.min(typicalDay, maxDayInCurMonth);
    if (curDay <= effectiveDay + overdueGraceDays) continue;

    // Avoid emitting duplicate alerts for the same party+direction if split across two accounts.
    if (emittedPartyDirection.has(dirParty)) continue;
    emittedPartyDirection.add(dirParty);

    const sortedByDate = [...list].sort((a, b) => b.dateIso.localeCompare(a.dateIso));
    const latest = sortedByDate[0];
    const typicalAmount = medianMoney(list.map((o) => o.amount));
    const expectedDate = `${curMonthKey}-${String(effectiveDay).padStart(2, '0')}`;
    const daysOverdue = curDay - effectiveDay;

    items.push({
      id: groupKey,
      kind: sample.kind,
      payeeName: latest.payeeName,
      normalizedPayee: sample.normalizedPayee,
      vendorId: sample.vendorId,
      customerId: sample.customerId,
      accountId: sample.accountId,
      accountName: sample.accountName,
      typicalAmount,
      typicalDay,
      lastSeenDate: latest.dateIso,
      monthsObserved,
      lookbackMonths,
      daysOverdue,
      expectedDate,
      prefillHref: buildPrefillHref({
        kind: sample.kind,
        payeeName: latest.payeeName,
        vendorId: sample.vendorId,
        customerId: sample.customerId,
        accountId: sample.accountId,
        typicalAmount,
      }),
    });
  }

  items.sort(
    (a, b) =>
      b.daysOverdue - a.daysOverdue ||
      Money.of(b.typicalAmount).comparedTo(Money.of(a.typicalAmount)) ||
      a.payeeName.localeCompare(b.payeeName),
  );

  return { asOf, items };
}
