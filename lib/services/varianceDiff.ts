/**
 * Comparative P&L Variance Diff Drilldown (Pillar 2B).
 *
 * Given a P&L account or summary row and two periods (Period A = current, Period B = comparison),
 * fetches the underlying transactions for both periods on the exact report basis (accrual/cash)
 * and computes:
 *  - Period A total, Period B total, $ Change, % Change
 *  - New Vendors (present in Period A, $0 in Period B)
 *  - Missing Recurring Vendors (present in Period B, $0 in Period A — e.g. missing Rent!)
 *  - Top Vendor / Payee Deltas sorted by |dollarChange| desc, with underlying transactions
 *    and QuickZoom source-form links for every entry
 *  - Top Transaction Deltas (individual transactions across both periods)
 *
 * Read-only: never writes to the ledger.
 */
import type Decimal from 'decimal.js';
import { Money, toAmountString } from '@/lib/money';
import { sourceFormHref } from '@/lib/reports/drilldown';
import { parseDateInput } from '@/lib/validation/helpers';
import { type ServiceContext, notFound, validation } from './_base';
import { requirePermission } from './access';
import {
  PL_SECTIONS,
  SECTION_LABELS,
  companyFiscalYearEnd,
  dayStr,
  fetchGlLines,
  isPLSection,
  loadAccountMeta,
  parseDay,
  payeeGroupOf,
  resolveDateMacro,
  resolveRange,
  splitPeriods,
  DATE_MACROS,
  type AccountMeta,
  type DateMacro,
  type GlLine,
  type PLSection,
} from './reportEngine';
import { previousPeriod, rangeLabel, shiftYears } from './reportsStandard';
import { treeMembers } from './reportDrilldown';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROW_ACCOUNT_RE = new RegExp(`^(.*):a:(${UUID_RE.source.slice(1, -1)})(:other|:total)?$`, 'i');

const PL_NET_ROW_SIGNS: Record<string, { label: string; signs: Partial<Record<PLSection, number>> }> = {
  'pl:net': { label: 'Net Income', signs: { income: 1, other_income: 1, cogs: -1, expense: -1, other_expense: -1 } },
  'pl:gross': { label: 'Gross Profit', signs: { income: 1, cogs: -1 } },
  'pl:netordinary': { label: 'Net Ordinary Income', signs: { income: 1, cogs: -1, expense: -1 } },
  'pl:netother': { label: 'Net Other Income', signs: { other_income: 1, other_expense: -1 } },
};

const SUPPORTED_REPORTS = new Set([
  'profit-loss',
  'profit-loss-prev-year',
  'pl-comparative',
  'profit-loss-by-month',
  'profit-loss-percent',
  'profit-loss-ytd',
]);

export interface VarianceDiffInput {
  report?: string;
  accountId?: string;
  rowId?: string;
  rowLabel?: string;
  column?: string;
  columns?: string;
  compare?: 'prev_period' | 'prev_year' | string;
  dates?: string;
  from?: string;
  to?: string;
  compareFrom?: string;
  compareTo?: string;
  basis?: 'accrual' | 'cash' | string;
  classId?: string;
}

export interface VarianceDiffTransaction {
  key: string;
  entryId: string | null;
  sourceRef: string | null;
  period: 'current' | 'prior';
  date: string;
  type: string;
  num: string;
  name: string;
  memo: string;
  account: string;
  amount: string;
  href: string | null;
}

export interface VarianceVendorDelta {
  payeeKey: string;
  payeeName: string;
  periodAAmount: string;
  periodBAmount: string;
  dollarChange: string;
  percentChange: string | null;
  periodACount: number;
  periodBCount: number;
  kind: 'new' | 'missing' | 'changed';
  transactions: VarianceDiffTransaction[];
}

export interface VarianceDiffResult {
  report: string;
  rowId: string | null;
  accountId: string | null;
  rowLabel: string;
  basis: 'accrual' | 'cash';
  periodA: { from: string; to: string; label: string; total: string; transactionCount: number };
  periodB: { from: string; to: string; label: string; total: string; transactionCount: number };
  dollarChange: string;
  percentChange: string | null;
  newVendors: VarianceVendorDelta[];
  missingRecurringVendors: VarianceVendorDelta[];
  topDeltas: VarianceVendorDelta[];
  topTransactionDeltas: VarianceDiffTransaction[];
  truncated: boolean;
}

function pctChange(change: Decimal, prior: Decimal): string | null {
  if (prior.isZero()) return null;
  return change.dividedBy(prior.abs()).times(100).toFixed(2);
}

function parseOptionalDay(raw: string | undefined, name: string, endOfDay = false): Date | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    throw validation(`Invalid ${name} date: use YYYY-MM-DD.`);
  }
  if (!parseDateInput(trimmed)) {
    throw validation(`Invalid ${name} date: use a real calendar day (YYYY-MM-DD) in years 1900-9999.`);
  }
  const d = parseDay(trimmed, endOfDay);
  if (!d || dayStr(d) !== trimmed) {
    throw validation(`Invalid ${name} date: "${trimmed}" is not a real calendar day.`);
  }
  return d;
}

function resolveRowScope(
  meta: Map<string, AccountMeta>,
  input: { accountId?: string; rowId?: string; rowLabel?: string },
): { accountIds: string[]; signOf: (a: AccountMeta) => number; label: string; resolvedAccountId: string | null } {
  if (input.accountId) {
    if (!UUID_RE.test(input.accountId)) throw validation('accountId must be a valid uuid.');
    const acct = meta.get(input.accountId);
    if (!acct) throw notFound('Account');
    // Mirror the rowId branch: include sub-accounts in the same section unless ':other' asks for
    // the parent's own postings only.
    const rowMatch = input.rowId ? ROW_ACCOUNT_RE.exec(input.rowId) : null;
    const ownOnly = rowMatch?.[3] === ':other';
    const members = ownOnly ? new Set([acct.id]) : treeMembers(meta, acct.id);
    return {
      accountIds: [...members],
      signOf: (a) => (members.has(a.id) ? 1 : 0),
      label: input.rowLabel?.trim() || acct.fullName,
      resolvedAccountId: acct.id,
    };
  }

  if (input.rowId) {
    const net = PL_NET_ROW_SIGNS[input.rowId];
    if (net) {
      const ids = [...meta.values()]
        .filter((a) => isPLSection(a.section) && (net.signs[a.section as PLSection] ?? 0) !== 0)
        .map((a) => a.id);
      return {
        accountIds: ids,
        signOf: (a) => net.signs[a.section as PLSection] ?? 0,
        label: input.rowLabel?.trim() || net.label,
        resolvedAccountId: null,
      };
    }

    const rowMatch = ROW_ACCOUNT_RE.exec(input.rowId);
    if (rowMatch) {
      const acctId = rowMatch[2];
      const acct = meta.get(acctId);
      if (!acct) throw notFound('Account');
      const ownOnly = rowMatch[3] === ':other';
      const members = ownOnly ? new Set([acctId]) : treeMembers(meta, acctId);
      return {
        accountIds: [...members],
        signOf: (a) => (members.has(a.id) && isPLSection(a.section) ? 1 : 0),
        label: input.rowLabel?.trim() || acct.fullName,
        resolvedAccountId: acctId,
      };
    }

    const secMatch = /^pl:([a-z_]+)(?::total)?$/.exec(input.rowId);
    if (secMatch && (PL_SECTIONS as readonly string[]).includes(secMatch[1])) {
      const sec = secMatch[1] as PLSection;
      const ids = [...meta.values()].filter((a) => a.section === sec).map((a) => a.id);
      return {
        accountIds: ids,
        signOf: (a) => (a.section === sec ? 1 : 0),
        label: input.rowLabel?.trim() || `Total ${SECTION_LABELS[sec]}`,
        resolvedAccountId: null,
      };
    }

    throw validation(`Unsupported variance rowId "${input.rowId}".`);
  }

  throw validation('Provide either accountId or rowId to compute a variance diff.');
}

async function resolvePeriodPair(
  ctx: ServiceContext,
  input: VarianceDiffInput,
): Promise<{ aFrom: Date; aTo: Date; bFrom: Date; bTo: Date }> {
  let rawFrom = input.from?.trim() || undefined;
  let rawTo = input.to?.trim() || undefined;

  if (!rawFrom && !rawTo && input.dates && (DATE_MACROS as readonly string[]).includes(input.dates)) {
    const r = resolveDateMacro(input.dates as DateMacro, new Date(), await companyFiscalYearEnd(ctx));
    rawFrom = r.from ?? '1900-01-01';
    rawTo = r.to;
  }

  const parsedFrom = parseOptionalDay(rawFrom, 'from', false);
  const parsedTo = parseOptionalDay(rawTo, 'to', true);
  const explicitBFrom = parseOptionalDay(input.compareFrom, 'compareFrom', false);
  const explicitBTo = parseOptionalDay(input.compareTo, 'compareTo', true);

  let aFrom: Date;
  let aTo: Date;
  if (parsedFrom && parsedTo) {
    aFrom = parsedFrom;
    aTo = parsedTo;
  } else {
    const resolved = await resolveRange(ctx, { from: rawFrom, to: rawTo });
    aFrom = parsedFrom ?? resolved.from;
    aTo = parsedTo ?? resolved.to;
  }

  if (aFrom.getTime() > aTo.getTime()) {
    throw validation('from date cannot be after to date.');
  }

  if (explicitBFrom || explicitBTo) {
    if (!explicitBFrom || !explicitBTo) {
      throw validation('Provide both compareFrom and compareTo when supplying explicit comparison dates.');
    }
    if (explicitBFrom.getTime() > explicitBTo.getTime()) {
      throw validation('compareFrom date cannot be after compareTo date.');
    }
    return { aFrom, aTo, bFrom: explicitBFrom, bTo: explicitBTo };
  }

  // Derive Period A (if drilling into a sub-column like '2026-03_chg') & Period B automatically.
  const compareMode: 'prev_period' | 'prev_year' =
    input.compare === 'prev_period'
      ? 'prev_period'
      : input.compare === 'prev_year' || input.report === 'profit-loss-prev-year' || input.report === 'pl-comparative'
        ? 'prev_year'
        : 'prev_period';

  const colMatch = input.column ? /^(.+)_(chg|pctchg)$/.exec(input.column) : null;
  if (colMatch && colMatch[1] !== 'total') {
    const periodKind =
      input.columns && input.columns !== 'total'
        ? input.columns
        : input.report === 'profit-loss-by-month'
          ? 'month'
          : null;
    if (periodKind === 'month' || periodKind === 'quarter' || periodKind === 'year') {
      const periods = splitPeriods(aFrom, aTo, periodKind, await companyFiscalYearEnd(ctx));
      const matched = periods.find((p) => p.key === colMatch[1]);
      if (matched) {
        aFrom = matched.from;
        aTo = matched.to;
      }
    }
  }

  const prev =
    compareMode === 'prev_year'
      ? { from: shiftYears(aFrom, -1), to: shiftYears(aTo, -1) }
      : previousPeriod(aFrom, aTo);

  return { aFrom, aTo, bFrom: prev.from, bTo: prev.to };
}

function toTransactionList(
  lines: GlLine[],
  period: 'current' | 'prior',
  signOf: (a: AccountMeta) => number,
): { txns: VarianceDiffTransaction[]; total: Decimal } {
  const byKey = new Map<
    string,
    {
      key: string;
      entryId: string | null;
      sourceRef: string | null;
      date: Date;
      type: string;
      num: string;
      name: string;
      memo: string;
      accounts: Set<string>;
      value: Decimal;
    }
  >();

  let total = Money.zero();
  for (const l of lines) {
    const s = signOf(l.account);
    if (!s) continue;
    const val = l.natural.times(s);
    if (val.isZero()) continue;
    total = total.plus(val);
    const key = `${period}:${l.entryId || `line:${l.lineId}`}`;
    const cur = byKey.get(key);
    if (!cur) {
      byKey.set(key, {
        key,
        entryId: l.entryId || null,
        sourceRef: l.sourceRef,
        date: l.date,
        type: l.type,
        num: l.num,
        name: l.name,
        memo: l.memo || l.description || '',
        accounts: new Set([l.account.fullName]),
        value: val,
      });
    } else {
      cur.value = cur.value.plus(val);
      cur.accounts.add(l.account.fullName);
      if (!cur.name && l.name) cur.name = l.name;
    }
  }

  const txns: VarianceDiffTransaction[] = [...byKey.values()]
    .map((t) => {
      const accts = [...t.accounts];
      return {
        key: t.key,
        entryId: t.entryId,
        sourceRef: t.sourceRef,
        period,
        date: dayStr(t.date),
        type: t.type,
        num: t.num,
        name: t.name,
        memo: t.memo,
        account: accts.length > 2 ? `${accts.slice(0, 2).join(', ')} +${accts.length - 2}` : accts.join(', '),
        amount: toAmountString(t.value),
        href: t.entryId ? sourceFormHref(t.entryId) : null,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date) || Money.of(b.amount).abs().comparedTo(Money.of(a.amount).abs()));

  return { txns, total };
}

export async function computeVarianceDiff(
  ctx: ServiceContext,
  input: VarianceDiffInput,
): Promise<VarianceDiffResult> {
  requirePermission(ctx, 'reports_financial.company', 'view');

  const report = input.report?.trim() || 'profit-loss';
  if (!SUPPORTED_REPORTS.has(report)) {
    throw validation(`Variance diff is supported on comparative Profit & Loss reports (got "${report}").`);
  }
  if (input.basis && input.basis !== 'accrual' && input.basis !== 'cash') {
    throw validation(`Invalid basis "${input.basis}"; use "accrual" or "cash".`);
  }
  if (input.classId && !UUID_RE.test(input.classId)) {
    throw validation('classId must be a valid uuid.');
  }

  const basis: 'accrual' | 'cash' = input.basis === 'cash' ? 'cash' : 'accrual';
  const glBasis = basis === 'cash' ? 'cash' : undefined;

  const [meta, periods] = await Promise.all([loadAccountMeta(ctx), resolvePeriodPair(ctx, input)]);
  const scope = resolveRowScope(meta, input);

  const [resA, resB] =
    scope.accountIds.length > 0
      ? await Promise.all([
          fetchGlLines(ctx, meta, {
            from: periods.aFrom,
            to: periods.aTo,
            accountIds: scope.accountIds,
            classId: input.classId,
            basis: glBasis,
            excludeClose: true,
            limit: 50000,
          }),
          fetchGlLines(ctx, meta, {
            from: periods.bFrom,
            to: periods.bTo,
            accountIds: scope.accountIds,
            classId: input.classId,
            basis: glBasis,
            excludeClose: true,
            limit: 50000,
          }),
        ])
      : [
          { lines: [] as GlLine[], truncated: false },
          { lines: [] as GlLine[], truncated: false },
        ];

  const { txns: txnsA, total: totalA } = toTransactionList(resA.lines, 'current', scope.signOf);
  const { txns: txnsB, total: totalB } = toTransactionList(resB.lines, 'prior', scope.signOf);

  // Group both periods by vendor / payee (via reportEngine's payeeGroupOf for consistency).
  const vendors = new Map<
    string,
    {
      payeeKey: string;
      payeeName: string;
      aTotal: Decimal;
      bTotal: Decimal;
      aEntries: Set<string>;
      bEntries: Set<string>;
      txnsByKey: Map<string, VarianceDiffTransaction>;
    }
  >();

  const accumulate = (lines: GlLine[], period: 'current' | 'prior') => {
    for (const l of lines) {
      const s = scope.signOf(l.account);
      if (!s) continue;
      const val = l.natural.times(s);
      if (val.isZero()) continue;
      const pg = payeeGroupOf(l);
      const fallbackName = l.name?.trim() || pg.label || '(No Payee / Journal Entry)';
      const key = pg.key || `memo:${(l.description || l.memo || 'unnamed').trim().toLowerCase().slice(0, 60)}`;
      let bucket = vendors.get(key);
      if (!bucket) {
        bucket = {
          payeeKey: key,
          payeeName: fallbackName,
          aTotal: Money.zero(),
          bTotal: Money.zero(),
          aEntries: new Set(),
          bEntries: new Set(),
          txnsByKey: new Map(),
        };
        vendors.set(key, bucket);
      }
      const entryKey = `${period}:${l.entryId || `line:${l.lineId}`}`;
      if (period === 'current') {
        bucket.aTotal = bucket.aTotal.plus(val);
        bucket.aEntries.add(entryKey);
      } else {
        bucket.bTotal = bucket.bTotal.plus(val);
        bucket.bEntries.add(entryKey);
      }
      const existingTxn = bucket.txnsByKey.get(entryKey);
      if (existingTxn) {
        existingTxn.amount = toAmountString(Money.of(existingTxn.amount).plus(val));
      } else {
        bucket.txnsByKey.set(entryKey, {
          key: entryKey,
          entryId: l.entryId || null,
          sourceRef: l.sourceRef,
          period,
          date: dayStr(l.date),
          type: l.type,
          num: l.num,
          name: l.name || fallbackName,
          memo: l.memo || l.description || '',
          account: l.account.fullName,
          amount: toAmountString(val),
          href: l.entryId ? sourceFormHref(l.entryId) : null,
        });
      }
    }
  };

  accumulate(resA.lines, 'current');
  accumulate(resB.lines, 'prior');

  const allVendors: VarianceVendorDelta[] = [];
  for (const v of vendors.values()) {
    const chg = v.aTotal.minus(v.bTotal);
    const kind: VarianceVendorDelta['kind'] =
      !v.aTotal.isZero() && v.bTotal.isZero()
        ? 'new'
        : v.aTotal.isZero() && !v.bTotal.isZero()
          ? 'missing'
          : 'changed';
    const txns = [...v.txnsByKey.values()].sort(
      (x, y) =>
        (x.period === y.period ? 0 : x.period === 'current' ? -1 : 1) ||
        y.date.localeCompare(x.date) ||
        Money.of(y.amount).abs().comparedTo(Money.of(x.amount).abs()),
    );
    allVendors.push({
      payeeKey: v.payeeKey,
      payeeName: v.payeeName,
      periodAAmount: toAmountString(v.aTotal),
      periodBAmount: toAmountString(v.bTotal),
      dollarChange: toAmountString(chg),
      percentChange: pctChange(chg, v.bTotal),
      periodACount: v.aEntries.size,
      periodBCount: v.bEntries.size,
      kind,
      transactions: txns.slice(0, 50),
    });
  }

  const byAbsChangeDesc = (x: VarianceVendorDelta, y: VarianceVendorDelta) =>
    Money.of(y.dollarChange).abs().comparedTo(Money.of(x.dollarChange).abs()) ||
    x.payeeName.localeCompare(y.payeeName);

  const newVendors = allVendors
    .filter((v) => v.kind === 'new')
    .sort((x, y) => Money.of(y.periodAAmount).abs().comparedTo(Money.of(x.periodAAmount).abs()) || x.payeeName.localeCompare(y.payeeName));

  const missingRecurringVendors = allVendors
    .filter((v) => v.kind === 'missing')
    .sort((x, y) => Money.of(y.periodBAmount).abs().comparedTo(Money.of(x.periodBAmount).abs()) || x.payeeName.localeCompare(y.payeeName));

  const topDeltas = allVendors
    .filter((v) => !Money.of(v.dollarChange).isZero())
    .sort(byAbsChangeDesc)
    .slice(0, 50);

  const topTransactionDeltas = [...txnsA, ...txnsB]
    .sort((x, y) => Money.of(y.amount).abs().comparedTo(Money.of(x.amount).abs()) || y.date.localeCompare(x.date))
    .slice(0, 50);

  const overallChange = totalA.minus(totalB);

  return {
    report,
    rowId: input.rowId ?? null,
    accountId: scope.resolvedAccountId,
    rowLabel: scope.label,
    basis,
    periodA: {
      from: dayStr(periods.aFrom),
      to: dayStr(periods.aTo),
      label: rangeLabel(periods.aFrom, periods.aTo),
      total: toAmountString(totalA),
      transactionCount: txnsA.length,
    },
    periodB: {
      from: dayStr(periods.bFrom),
      to: dayStr(periods.bTo),
      label: rangeLabel(periods.bFrom, periods.bTo),
      total: toAmountString(totalB),
      transactionCount: txnsB.length,
    },
    dollarChange: toAmountString(overallChange),
    percentChange: pctChange(overallChange, totalB),
    newVendors,
    missingRecurringVendors,
    topDeltas,
    topTransactionDeltas,
    truncated: resA.truncated || resB.truncated,
  };
}
