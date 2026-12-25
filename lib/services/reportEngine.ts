/**
 * Report engine — the shared building blocks every standard report is made of:
 *
 *  - sectionForAccount(type, subtype): which statement section an account reports in
 *    (Income / COGS / Expense / Other Income / Other Expense, and the balance-sheet sections).
 *    Works with today's account types + subtypes AND with the QuickBooks account types the
 *    foundation package adds (cost_of_goods_sold, other_income, other_expense, bank, …).
 *  - account metadata + sub-account roll-up (parent rows with indented children,
 *    "<Parent> - Other" for the parent's own postings and "Total <Parent>").
 *  - P&L / balance-sheet row builders over any number of amount columns.
 *  - period bucketing (month / quarter / year, fiscal-year aware).
 *  - the detail-line engine: posted journal lines with QB-style Type / Num / Name / Split /
 *    Cleared columns and the full report filter set (account, name, transaction type, amount
 *    range, cleared status, class, memo, number), sorting and subtotal grouping.
 *
 * Everything reads POSTED journal lines (the source of truth) — never cached balances — and
 * every amount is Decimal (lib/money.ts).
 */
import { and, asc, desc, eq, gte, inArray, lte, sql, type SQL, type SQLWrapper } from 'drizzle-orm';
import { itemCandidates, linesForItem } from './reportItemLines';
import type Decimal from 'decimal.js';
import {
  accounts,
  bankTransactions,
  billLines,
  bills,
  classes,
  companies,
  creditMemos,
  customers,
  employees,
  expenseLines,
  expenseReports,
  expenses,
  invoices,
  itemReceipts,
  journalEntries,
  journalEntryLines,
  otherNames,
  paychecks,
  paymentsReceived,
  salesReceipts,
  taxAgencies,
  transfers,
  vendorCreditLines,
  vendorCredits,
  vendors,
} from '@/lib/db/schema';
import { Money, toAmountString, type MoneyInput } from '@/lib/money';
import { localDateISO } from '@/lib/dates';
import type { CellValue, ReclassifyRowMeta, StdColumn, StdRow } from '@/lib/reports/types';
import type { ReportParams, TxnTypeKey } from '@/lib/validation/reports';
import type { ServiceContext } from './_base';
import { validation } from './_base';
import { fiscalYearWindow } from './fiscalClose';
import { notFiscalCloseEntry } from './reports';
import { docRef } from './docNumbers';
import { ilikeMatches, lineMemoFor, memoMayHoldAccountNumber, resolveEntityNames, searchesShownMemos } from './journal';
import { cashActivityRows, cashBasisLedger } from './cashBasisLedger';
import { classFilterSet, classWithSubclasses } from './classTree';
import { homeAmounts } from './currencies';

// ===========================================================================
// Sections
// ===========================================================================

export type PLSection = 'income' | 'cogs' | 'expense' | 'other_income' | 'other_expense';
export type BSSection =
  | 'bank'
  | 'ar'
  | 'other_current_asset'
  | 'fixed_asset'
  | 'other_asset'
  | 'ap'
  | 'credit_card'
  | 'other_current_liability'
  | 'long_term_liability'
  | 'equity';
export type SectionKey = PLSection | BSSection;

export const PL_SECTIONS: PLSection[] = ['income', 'cogs', 'expense', 'other_income', 'other_expense'];
export const BS_SECTIONS: BSSection[] = [
  'bank',
  'ar',
  'other_current_asset',
  'fixed_asset',
  'other_asset',
  'ap',
  'credit_card',
  'other_current_liability',
  'long_term_liability',
  'equity',
];

export const SECTION_LABELS: Record<SectionKey, string> = {
  income: 'Income',
  cogs: 'Cost of Goods Sold',
  expense: 'Expense',
  other_income: 'Other Income',
  other_expense: 'Other Expense',
  bank: 'Checking/Savings',
  ar: 'Accounts Receivable',
  other_current_asset: 'Other Current Assets',
  fixed_asset: 'Fixed Assets',
  other_asset: 'Other Assets',
  ap: 'Accounts Payable',
  credit_card: 'Credit Cards',
  other_current_liability: 'Other Current Liabilities',
  long_term_liability: 'Long Term Liabilities',
  equity: 'Equity',
};

const norm = (s: string | null | undefined) =>
  String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, '_');

const BANK_SUBTYPES = new Set(['checking', 'savings', 'bank', 'cash', 'cash_on_hand', 'money_market', 'petty_cash']);
const AR_SUBTYPES = new Set(['accounts_receivable', 'ar', 'a/r']);
const FIXED_SUBTYPES = new Set(['fixed_assets', 'fixed_asset', 'machinery_and_equipment', 'buildings', 'vehicles', 'furniture_and_fixtures', 'land', 'accumulated_depreciation']);
const OTHER_ASSET_SUBTYPES = new Set(['other_asset', 'other_assets', 'intangible_assets', 'long_term_asset', 'security_deposits']);
const AP_SUBTYPES = new Set(['accounts_payable', 'ap', 'a/p']);
const CC_SUBTYPES = new Set(['credit_card']);
const LTL_SUBTYPES = new Set(['long_term_liability', 'long_term_liabilities', 'notes_payable_long_term', 'loan_long_term']);
const COGS_NAMES = new Set(['cost_of_goods_sold', 'cogs', 'cost_of_sales']);
const OTHER_INCOME_NAMES = new Set(['other_income']);
const OTHER_EXPENSE_NAMES = new Set(['other_expense', 'other_expenses']);

/**
 * The statement section an account reports in. Accepts the account `type` and `subtype` as
 * strings so it keeps working when the account-type enum grows (the foundation package adds
 * QuickBooks account types such as cost_of_goods_sold / other_income / other_expense, either as
 * subtypes of revenue/expense or as types in their own right).
 */
export function sectionForAccount(type: string, subtype?: string | null): SectionKey {
  const t = norm(type);
  const s = norm(subtype);

  // QB account types used directly as the type.
  if (COGS_NAMES.has(t)) return 'cogs';
  if (OTHER_INCOME_NAMES.has(t)) return 'other_income';
  if (OTHER_EXPENSE_NAMES.has(t)) return 'other_expense';
  if (t === 'bank') return 'bank';
  if (AR_SUBTYPES.has(t)) return 'ar';
  if (t === 'other_current_asset') return 'other_current_asset';
  if (FIXED_SUBTYPES.has(t)) return 'fixed_asset';
  if (OTHER_ASSET_SUBTYPES.has(t)) return 'other_asset';
  if (AP_SUBTYPES.has(t)) return 'ap';
  if (CC_SUBTYPES.has(t)) return 'credit_card';
  if (t === 'other_current_liability') return 'other_current_liability';
  if (LTL_SUBTYPES.has(t)) return 'long_term_liability';

  if (t === 'revenue' || t === 'income') {
    return OTHER_INCOME_NAMES.has(s) ? 'other_income' : 'income';
  }
  if (t === 'expense' || t === 'expenses') {
    if (COGS_NAMES.has(s)) return 'cogs';
    if (OTHER_EXPENSE_NAMES.has(s)) return 'other_expense';
    return 'expense';
  }
  if (t === 'asset') {
    if (BANK_SUBTYPES.has(s)) return 'bank';
    if (AR_SUBTYPES.has(s)) return 'ar';
    if (FIXED_SUBTYPES.has(s)) return 'fixed_asset';
    if (OTHER_ASSET_SUBTYPES.has(s)) return 'other_asset';
    return 'other_current_asset';
  }
  if (t === 'liability') {
    if (AP_SUBTYPES.has(s)) return 'ap';
    if (CC_SUBTYPES.has(s)) return 'credit_card';
    if (LTL_SUBTYPES.has(s)) return 'long_term_liability';
    return 'other_current_liability';
  }
  if (t === 'equity') return 'equity';
  return 'expense';
}

export function isPLSection(s: SectionKey): s is PLSection {
  return (PL_SECTIONS as string[]).includes(s);
}

/** Debit-normal sections (amount = debit − credit); the rest are credit-normal. */
export function isDebitNormal(s: SectionKey): boolean {
  return (
    s === 'bank' ||
    s === 'ar' ||
    s === 'other_current_asset' ||
    s === 'fixed_asset' ||
    s === 'other_asset' ||
    s === 'cogs' ||
    s === 'expense' ||
    s === 'other_expense'
  );
}

/** Natural-sign amount of debit/credit totals for a section. */
export function naturalAmount(section: SectionKey, debit: MoneyInput, credit: MoneyInput): Decimal {
  const d = Money.sub(debit, credit);
  return isDebitNormal(section) ? d : d.negated();
}

// ===========================================================================
// Account metadata
// ===========================================================================

export interface AccountMeta {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  parentId: string | null;
  isActive: boolean;
  section: SectionKey;
  /** "Parent:Child" full name. */
  fullName: string;
}

/**
 * Every account of the company with its report section and "Parent:Child" full name.
 *
 * prefsperms (A1): `name` / `fullName` follow Preferences > Reports & Graphs "Reports show
 * accounts by" (QB "Show accounts by: Name only / Description only / Name and Description"), so
 * every report built on this metadata names accounts the way the company chose. `raw: true` keeps
 * the real names (matching accounts across company files, budgets keyed by name).
 */
export async function loadAccountMeta(ctx: ServiceContext, opts: { raw?: boolean } = {}): Promise<Map<string, AccountMeta>> {
  const display = opts.raw ? 'name' : await accountDisplayOf(ctx);
  const rows = await ctx.db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      parentId: accounts.parentId,
      isActive: accounts.isActive,
      description: accounts.description,
    })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const map = new Map<string, AccountMeta>();
  for (const { description, ...r } of rows) {
    const desc = description?.trim();
    const name = display === 'description' && desc ? desc : display === 'both' && desc ? `${r.name} (${desc})` : r.name;
    map.set(r.id, {
      ...r,
      name,
      type: String(r.type),
      subtype: String(r.subtype),
      section: sectionForAccount(String(r.type), String(r.subtype)),
      fullName: name,
    });
  }
  for (const a of map.values()) {
    const names: string[] = [a.name];
    let p = a.parentId;
    const seen = new Set<string>([a.id]);
    while (p && map.has(p) && !seen.has(p)) {
      seen.add(p);
      names.unshift(map.get(p)!.name);
      p = map.get(p)!.parentId;
    }
    a.fullName = names.join(':');
  }
  return map;
}

/** Preferences > Reports & Graphs "Reports show accounts by" for this company. */
async function accountDisplayOf(ctx: ServiceContext): Promise<'name' | 'description' | 'both'> {
  const [row] = await ctx.db.select({ settings: companies.settings }).from(companies).where(eq(companies.id, ctx.companyId));
  const v = (row?.settings as { accountDisplay?: unknown } | null)?.accountDisplay;
  return v === 'description' || v === 'both' ? v : 'name';
}

/** The account and all of its descendants (for "include sub-accounts" filters). */
export function accountWithDescendants(meta: Map<string, AccountMeta>, id: string): string[] {
  const out = [id];
  const kids = new Map<string, string[]>();
  for (const a of meta.values()) {
    if (a.parentId) kids.set(a.parentId, [...(kids.get(a.parentId) ?? []), a.id]);
  }
  for (let i = 0; i < out.length; i++) {
    for (const k of kids.get(out[i]) ?? []) if (!out.includes(k)) out.push(k);
  }
  return out;
}

// ===========================================================================
// Sub-account roll-up
// ===========================================================================

export type Amounts = Decimal[];

export const zeros = (n: number): Amounts => Array.from({ length: n }, () => Money.zero());
export const addInto = (a: Amounts, b: Amounts) => {
  for (let i = 0; i < a.length; i++) a[i] = a[i].plus(b[i] ?? 0);
};
export const anyNonZero = (a: Amounts) => a.some((v) => !v.isZero());

export interface TreeOptions {
  meta: Map<string, AccountMeta>;
  /** Natural-sign amounts per account per column. */
  amounts: Map<string, Amounts>;
  ncols: number;
  /** Unique prefix for row ids. */
  idPrefix: string;
  parentRowId: string | null;
  depth: number;
  /** Turn a label + amounts into row cells (the caller owns the column layout). */
  cells: (label: string, values: Amounts) => Record<string, CellValue>;
  /** QuickZoom target for an account row. */
  hrefFor?: (acct: AccountMeta) => string | undefined;
  /** Keep accounts whose amounts are all zero (default false). */
  includeZero?: boolean;
}

/**
 * Sub-account roll-up for one section: parents with indented children, "<Parent> - Other" for
 * the parent's own postings, and "Total <Parent>". Returns the rows and the section total (which
 * is exactly the sum of the leaf amounts — roll-up never changes a total).
 */
export function buildAccountTree(opts: TreeOptions): { rows: StdRow[]; total: Amounts } {
  const { meta, amounts, ncols } = opts;
  const ids = [...amounts.keys()].filter(
    (id) => meta.has(id) && (opts.includeZero || anyNonZero(amounts.get(id)!)),
  );
  const sectionOf = (id: string) => meta.get(id)!.section;
  // Candidate set = accounts with amounts + their ancestors in the SAME section.
  const inSet = new Set<string>(ids);
  for (const id of ids) {
    const sec = sectionOf(id);
    let p = meta.get(id)!.parentId;
    const seen = new Set<string>([id]);
    while (p && meta.has(p) && !seen.has(p) && meta.get(p)!.section === sec) {
      seen.add(p);
      inSet.add(p);
      p = meta.get(p)!.parentId;
    }
  }
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const id of inSet) {
    const p = meta.get(id)!.parentId;
    if (p && inSet.has(p) && meta.get(p)!.section === sectionOf(id)) {
      children.set(p, [...(children.get(p) ?? []), id]);
    } else {
      roots.push(id);
    }
  }
  const byCode = (a: string, b: string) => {
    const A = meta.get(a)!;
    const B = meta.get(b)!;
    return A.code.localeCompare(B.code, undefined, { numeric: true }) || A.name.localeCompare(B.name);
  };

  const rows: StdRow[] = [];
  const total = zeros(ncols);

  const emit = (id: string, depth: number, parentRowId: string | null): Amounts => {
    const a = meta.get(id)!;
    const own = amounts.get(id) ?? zeros(ncols);
    const kids = (children.get(id) ?? []).sort(byCode);
    const href = opts.hrefFor?.(a);
    if (kids.length === 0) {
      rows.push({
        id: `${opts.idPrefix}:a:${id}`,
        parentId: parentRowId,
        depth,
        kind: 'data',
        cells: opts.cells(a.name, own),
        href: href ?? null,
      });
      return own;
    }
    const headerId = `${opts.idPrefix}:a:${id}`;
    const header: StdRow = {
      id: headerId,
      parentId: parentRowId,
      depth,
      kind: 'section',
      collapseKind: 'account',
      cells: opts.cells(a.name, zeros(ncols)),
      href: href ?? null,
    };
    // Heading rows show no amounts while expanded.
    for (const k of Object.keys(header.cells)) if (k !== Object.keys(header.cells)[0]) header.cells[k] = null;
    rows.push(header);
    const sum = zeros(ncols);
    for (const k of kids) addInto(sum, emit(k, depth + 1, headerId));
    if (anyNonZero(own)) {
      rows.push({
        id: `${headerId}:other`,
        parentId: headerId,
        depth: depth + 1,
        kind: 'data',
        cells: opts.cells(`${a.name} - Other`, own),
        href: href ?? null,
      });
      addInto(sum, own);
    }
    const totalCells = opts.cells(`Total ${a.name}`, sum);
    header.collapsedCells = { ...opts.cells(a.name, sum) };
    rows.push({
      id: `${headerId}:total`,
      parentId: parentRowId,
      depth,
      kind: 'subtotal',
      totalOf: headerId,
      cells: totalCells,
    });
    return sum;
  };

  for (const r of roots.sort(byCode)) addInto(total, emit(r, opts.depth, opts.parentRowId));
  return { rows, total };
}

// ===========================================================================
// Dates & periods
// ===========================================================================

/** 'YYYY-MM-DD' → UTC start of day (or end of day when `endOfDay`). */
export function parseDay(s: string | undefined, endOfDay = false): Date | undefined {
  if (!s) return undefined;
  const d = new Date(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00.000'}Z`);
  if (Number.isNaN(d.getTime())) throw validation(`Invalid date: ${s}`);
  return d;
}

/** UTC calendar date of a Date as 'YYYY-MM-DD'. */
export function dayStr(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function fmtDay(d: Date): string {
  const s = dayStr(d);
  return `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}`;
}

export async function companyFiscalYearEnd(ctx: ServiceContext): Promise<string | undefined> {
  const [row] = await ctx.db
    .select({ settings: companies.settings })
    .from(companies)
    .where(eq(companies.id, ctx.companyId))
    .limit(1);
  return row?.settings?.fiscalYearEnd;
}

/** The fiscal year window containing `date` (UTC). */
export function fiscalWindowFor(date: Date, fye?: string | null): { start: Date; end: Date } {
  for (const y of [date.getUTCFullYear(), date.getUTCFullYear() + 1]) {
    const w = fiscalYearWindow(y, fye);
    if (date >= w.yearStart && date < w.yearEnd) return { start: w.yearStart, end: new Date(w.yearEnd.getTime() - 1) };
  }
  const w = fiscalYearWindow(date.getUTCFullYear(), fye);
  return { start: w.yearStart, end: new Date(w.yearEnd.getTime() - 1) };
}

/** Resolve a report's date range: explicit from/to, else fiscal year to date. */
export async function resolveRange(
  ctx: ServiceContext,
  p: Pick<ReportParams, 'from' | 'to'>,
): Promise<{ from: Date; to: Date }> {
  const to = parseDay(p.to, true) ?? endOfToday();
  let from = parseDay(p.from);
  if (!from) {
    const fye = await companyFiscalYearEnd(ctx);
    from = fiscalWindowFor(to, fye).start;
  }
  if (from > to) throw validation('The "From" date is after the "To" date.');
  return { from, to };
}

/**
 * Today's calendar day on this computer ('YYYY-MM-DD'): the desktop app's clock, the same day the
 * report date fields default to (lib/dates.ts todayISO). The UTC day (`dayStr(new Date())`) is
 * already tomorrow in US evenings, which ran "Today", "This Month" and the default as-of date a
 * day ahead.
 */
export function localToday(now: Date = new Date()): string {
  return localDateISO(now);
}

/** End of today (local calendar day) in the stored-date convention (23:59:59.999 UTC of that day). */
export function endOfToday(now: Date = new Date()): Date {
  return parseDay(localToday(now), true)!;
}

export function resolveAsOf(p: Pick<ReportParams, 'asOf' | 'to'>): Date {
  return parseDay(p.asOf ?? p.to, true) ?? endOfToday();
}

export type PeriodKind = 'month' | 'quarter' | 'year';

export interface Period {
  key: string;
  label: string;
  from: Date;
  to: Date;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Split [from, to] into month / quarter / year columns. Quarters and years follow the company's
 * fiscal year (e.g. a July–June year has Q1 = Jul–Sep). Partial first/last periods are clipped
 * to the range.
 */
export function splitPeriods(from: Date, to: Date, kind: PeriodKind, fye?: string | null): Period[] {
  const out: Period[] = [];
  const fyStart = fiscalWindowFor(from, fye).start;
  const fyStartMonth = fyStart.getUTCMonth();
  const fyStartDay = fyStart.getUTCDate();
  let cursor = new Date(from);
  let guard = 0;
  while (cursor <= to && guard++ < 1000) {
    let next: Date;
    let label: string;
    if (kind === 'month') {
      next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
      label = `${MONTHS[cursor.getUTCMonth()]} ${cursor.getUTCFullYear()}`;
    } else {
      // Period boundaries anchored at the fiscal-year start (month + day).
      const span = kind === 'quarter' ? 3 : 12;
      const w = fiscalWindowFor(cursor, fye);
      let b = new Date(w.start);
      while (b <= cursor) {
        b = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() + span, fyStartDay));
      }
      next = b;
      const fyLabel = w.end.getUTCFullYear();
      if (kind === 'quarter') {
        const q = Math.floor(((cursor.getUTCMonth() - fyStartMonth + 12) % 12) / 3) + 1;
        label = `Q${q} FY${fyLabel}`;
      } else {
        label = fyStartMonth === 0 && fyStartDay === 1 ? `${fyLabel}` : `FY${fyLabel}`;
      }
    }
    const end = new Date(Math.min(next.getTime() - 1, to.getTime()));
    out.push({ key: `p${out.length}`, label, from: new Date(cursor), to: end });
    cursor = next;
  }
  return out;
}

/** Index of the period containing `d` (or -1). */
export function periodIndex(periods: Period[], d: Date): number {
  for (let i = 0; i < periods.length; i++) if (d >= periods[i].from && d <= periods[i].to) return i;
  return -1;
}

// ===========================================================================
// Account activity aggregation
// ===========================================================================

export interface ActivityFilter {
  from?: Date;
  to?: Date;
  classId?: string;
  /** Exclude year-end closing entries (P&L-style reports). */
  excludeClose?: boolean;
  accountIds?: string[];
  /**
   * 'cash' layers QuickBooks' per-transaction cash conversion (cashBasisLedger.ts) on top of the
   * posted lines: A/R / A/P documents' income and expense lines move to the dates they are paid.
   */
  basis?: 'accrual' | 'cash';
}

/**
 * Posted debits/credits per account, optionally bucketed into periods (by month first, in
 * SQL; months are mapped to the caller's periods in JS) or by class.
 */
export async function activityByAccount(
  ctx: ServiceContext,
  f: ActivityFilter,
  bucket: 'none' | 'day' | 'month' | 'class' = 'none',
): Promise<{ accountId: string; bucket: string | null; debit: string; credit: string }[]> {
  const conds: SQL[] = [eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')];
  if (f.from) conds.push(gte(journalEntries.date, f.from));
  if (f.to) conds.push(lte(journalEntries.date, f.to));
  // A class filter takes in the class's subclasses (QB), not only lines tagged with it exactly.
  const classIds = f.classId ? await classWithSubclasses(ctx, f.classId) : null;
  if (classIds) conds.push(inArray(journalEntryLines.classId, classIds));
  if (f.excludeClose) conds.push(notFiscalCloseEntry());
  if (f.accountIds) {
    if (f.accountIds.length === 0) return [];
    conds.push(inArray(journalEntryLines.accountId, f.accountIds));
  }
  const bucketExpr =
    bucket === 'day'
      ? sql<string>`to_char(${journalEntries.date}, 'YYYY-MM-DD')`
      : bucket === 'month'
      ? sql<string>`to_char(${journalEntries.date}, 'YYYY-MM')`
      : bucket === 'class'
        ? sql<string>`COALESCE(${journalEntryLines.classId}::text, '')`
        : sql<string>`NULL`;
  const rows = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      bucket: bucketExpr,
      debit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      credit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(...conds))
    .groupBy(...(bucket === 'none' ? [journalEntryLines.accountId] : [journalEntryLines.accountId, bucketExpr]));
  const out: { accountId: string; bucket: string | null; debit: string; credit: string }[] = rows.map((r) => ({
    ...r,
    debit: String(r.debit),
    credit: String(r.credit),
    bucket: r.bucket ?? null,
  }));
  if (f.basis === 'cash') {
    const { adjustments } = await cashBasisLedger(ctx, { to: f.to });
    // The same classes as the posted lines above (cashActivityRows matches one class exactly).
    const inClass = classIds ? new Set(classIds) : null;
    const mine = inClass ? adjustments.filter((a) => !!a.classId && inClass.has(a.classId)) : adjustments;
    out.push(...cashActivityRows(mine, inClass ? { ...f, classId: undefined } : f, bucket));
  }
  return out;
}

// ===========================================================================
// P&L rows
// ===========================================================================

export interface PLBuildOptions {
  meta: Map<string, AccountMeta>;
  /** Natural-sign amounts per P&L account per column. */
  amounts: Map<string, Amounts>;
  columns: StdColumn[];
  /** Keys of the amount columns, in order (cells beyond these are derived). */
  amountKeys: string[];
  /** Optional derived cells computed from the amount values (e.g. % change, % of income). */
  derive?: (values: Amounts, ctx: { incomeTotal: Amounts }) => Record<string, CellValue>;
  hrefFor?: (acct: AccountMeta) => string | undefined;
  /** QuickZoom for the Net Income line etc. */
  totalHref?: (section: PLSection | 'net') => string | undefined;
}

export interface PLBuildResult {
  rows: StdRow[];
  totals: Record<PLSection, Amounts>;
  grossProfit: Amounts;
  netOrdinary: Amounts;
  netOther: Amounts;
  netIncome: Amounts;
}

/**
 * QuickBooks P&L layout:
 *   Ordinary Income/Expense → Income, Cost of Goods Sold, Gross Profit, Expense,
 *   Net Ordinary Income → Other Income/Expense → Other Income, Other Expense, Net Other Income →
 *   Net Income. Empty COGS / Other sections are omitted like QB does.
 */
export function buildPLRows(o: PLBuildOptions): PLBuildResult {
  const n = o.amountKeys.length;
  const labelKey = o.columns[0].key;
  // Precompute income total for derived columns (% of income).
  const bySection = new Map<PLSection, Map<string, Amounts>>();
  for (const s of PL_SECTIONS) bySection.set(s, new Map());
  for (const [id, vals] of o.amounts) {
    const a = o.meta.get(id);
    if (!a || !isPLSection(a.section)) continue;
    bySection.get(a.section as PLSection)!.set(id, vals);
  }
  const incomeTotal = zeros(n);
  for (const v of bySection.get('income')!.values()) addInto(incomeTotal, v);

  const cells = (label: string, values: Amounts): Record<string, CellValue> => {
    const c: Record<string, CellValue> = { [labelKey]: label };
    o.amountKeys.forEach((k, i) => (c[k] = toAmountString(values[i])));
    if (o.derive) Object.assign(c, o.derive(values, { incomeTotal }));
    return c;
  };

  const rows: StdRow[] = [];
  const totals = {} as Record<PLSection, Amounts>;
  const sectionBlock = (s: PLSection, depth: number, parentRowId: string | null, alwaysShow: boolean) => {
    const amts = bySection.get(s)!;
    const has = [...amts.values()].some(anyNonZero);
    const headerId = `pl:${s}`;
    if (!has && !alwaysShow) {
      totals[s] = zeros(n);
      return false;
    }
    const header: StdRow = {
      id: headerId,
      parentId: parentRowId,
      depth,
      kind: 'section',
      collapseKind: 'section',
      cells: { [labelKey]: SECTION_LABELS[s] },
    };
    rows.push(header);
    const tree = buildAccountTree({
      meta: o.meta,
      amounts: amts,
      ncols: n,
      idPrefix: headerId,
      parentRowId: headerId,
      depth: depth + 1,
      cells,
      hrefFor: o.hrefFor,
    });
    rows.push(...tree.rows);
    totals[s] = tree.total;
    header.collapsedCells = cells(`Total ${SECTION_LABELS[s]}`, tree.total);
    rows.push({
      id: `${headerId}:total`,
      parentId: parentRowId,
      depth,
      kind: 'total',
      totalOf: headerId,
      cells: cells(`Total ${SECTION_LABELS[s]}`, tree.total),
      href: o.totalHref?.(s) ?? null,
    });
    return true;
  };

  const sub = (a: Amounts, b: Amounts) => a.map((v, i) => v.minus(b[i]));

  rows.push({ id: 'pl:ordinary', depth: 0, kind: 'section', cells: { [labelKey]: 'Ordinary Income/Expense' } });
  sectionBlock('income', 1, 'pl:ordinary', true);
  const hasCogs = sectionBlock('cogs', 1, 'pl:ordinary', false);
  const grossProfit = sub(totals.income, totals.cogs);
  rows.push({ id: 'pl:gross', parentId: 'pl:ordinary', depth: 0, kind: 'total', cells: cells('Gross Profit', grossProfit) });
  void hasCogs;
  sectionBlock('expense', 1, 'pl:ordinary', true);
  const netOrdinary = sub(grossProfit, totals.expense);
  rows.push({ id: 'pl:netordinary', depth: 0, kind: 'total', cells: cells('Net Ordinary Income', netOrdinary) });

  const hasOther =
    [...bySection.get('other_income')!.values()].some(anyNonZero) ||
    [...bySection.get('other_expense')!.values()].some(anyNonZero);
  let netOther = zeros(n);
  if (hasOther) {
    rows.push({ id: 'pl:other', depth: 0, kind: 'section', cells: { [labelKey]: 'Other Income/Expense' } });
    sectionBlock('other_income', 1, 'pl:other', false);
    sectionBlock('other_expense', 1, 'pl:other', false);
    netOther = sub(totals.other_income, totals.other_expense);
    rows.push({ id: 'pl:netother', depth: 0, kind: 'total', cells: cells('Net Other Income', netOther) });
  } else {
    totals.other_income = totals.other_income ?? zeros(n);
    totals.other_expense = totals.other_expense ?? zeros(n);
  }
  const netIncome = netOrdinary.map((v, i) => v.plus(netOther[i]));
  rows.push({ id: 'pl:net', depth: 0, kind: 'grand', cells: cells('Net Income', netIncome), href: o.totalHref?.('net') ?? null });
  return { rows, totals, grossProfit, netOrdinary, netOther, netIncome };
}

/**
 * Natural-sign P&L amounts per account per column from bucketed activity rows.
 * `colOf` maps an activity bucket to a column index (or -1 to skip).
 */
export function plAmountsFromActivity(
  meta: Map<string, AccountMeta>,
  activity: { accountId: string; bucket: string | null; debit: string; credit: string }[],
  ncols: number,
  colOf: (bucket: string | null) => number | number[],
): Map<string, Amounts> {
  const out = new Map<string, Amounts>();
  for (const r of activity) {
    const a = meta.get(r.accountId);
    if (!a || !isPLSection(a.section)) continue;
    const idx = colOf(r.bucket);
    const list = Array.isArray(idx) ? idx : [idx];
    const amt = naturalAmount(a.section, r.debit, r.credit);
    for (const i of list) {
      if (i < 0 || i >= ncols) continue;
      const v = out.get(r.accountId) ?? zeros(ncols);
      v[i] = v[i].plus(amt);
      out.set(r.accountId, v);
    }
  }
  return out;
}

// ===========================================================================
// Detail-line engine (Type / Num / Name / Split / Cleared + filters)
// ===========================================================================

export const TXN_TYPE_LABELS: Record<TxnTypeKey, string> = {
  invoice: 'Invoice',
  payment: 'Payment',
  sales_receipt: 'Sales Receipt',
  credit_memo: 'Credit Memo',
  refund: 'Refund',
  bill: 'Bill',
  bill_payment: 'Bill Pmt',
  bill_credit: 'Bill Credit',
  check: 'Check',
  deposit: 'Deposit',
  transfer: 'Transfer',
  paycheck: 'Paycheck',
  journal: 'General Journal',
  inventory: 'Inventory Adjust',
  item_receipt: 'Item Receipt',
  build_assembly: 'Build Assembly',
  depreciation: 'Depreciation',
  sales_tax_payment: 'Sales Tax Payment',
  cc_payment: 'Credit Card Payment',
  expense_report: 'Expense Report',
  opening_balance: 'Opening Balance',
  other: 'Other',
};

/** sourceRef prefixes per transaction type (null = manual entries). */
const TXN_PREFIXES: Record<TxnTypeKey, string[]> = {
  invoice: ['invoice', 'invoice-cogs'],
  // A bounced check reverses the payment it belongs to (QB shows it on the Payment).
  payment: ['payment', 'customer', 'bounced'],
  sales_receipt: ['salesreceipt', 'sales_receipt'],
  credit_memo: ['credit_memo', 'creditmemo-cogs'],
  refund: ['refund'],
  bill: ['bill'],
  bill_payment: ['vendor'],
  bill_credit: ['vendor_credit'],
  check: ['expense'],
  deposit: ['deposit'],
  transfer: ['transfer'],
  paycheck: ['paycheck'],
  // Home Currency Adjustments, Adjust Sales Tax Due, realized exchange gains / losses on credits
  // and loans, Working Trial Balance adjustments and conversion offsets are General Journal
  // entries in QuickBooks (they showed as "Other").
  journal: [
    'manual', 'reversal', 'fiscal-close', 'condense', 'qbgl', 'iif', 'adjusting', 'hca', 'hca-reversal', 'fx_adjustment',
    'sales_tax_adj', 'credit_application', 'vendor_credit_application', 'loan', 'qbopen-offset',
  ],
  // Quantity / value adjustments, opening quantities and inventory transfers.
  inventory: ['item', 'item_opening', 'inventory_transfer'],
  item_receipt: ['item_receipt', 'item_receipt_void', 'item_receipt_edit', 'item_receipt_claim'],
  build_assembly: ['assembly_build', 'assembly_unbuild'],
  depreciation: ['fixed_asset'],
  sales_tax_payment: ['tax_agency'],
  cc_payment: ['cc-payment'],
  expense_report: ['expense_report'],
  opening_balance: ['account'],
  other: ['bank_transaction', 'reconciliation'],
};

const PREFIX_TO_TYPE = new Map<string, TxnTypeKey>();
for (const [k, list] of Object.entries(TXN_PREFIXES) as [TxnTypeKey, string[]][]) {
  for (const p of list) PREFIX_TO_TYPE.set(p, k);
}

export function txnTypeOf(sourceRef: string | null | undefined): TxnTypeKey {
  if (!sourceRef) return 'journal';
  const prefix = sourceRef.split(':')[0];
  // Reconcile's statement adjustments (reconcile.reconciliationAdjustmentRef): the service charge
  // is a Check and interest earned a Deposit, as QB shows them.
  if (prefix === 'reconciliation') {
    if (sourceRef.endsWith(':charge')) return 'check';
    if (sourceRef.endsWith(':interest')) return 'deposit';
  }
  return PREFIX_TO_TYPE.get(prefix) ?? 'other';
}

/** Reconcile statement adjustments of one kind (see txnTypeOf). */
const reconcileAdjustments = (kind: 'charge' | 'interest') =>
  sql`(${journalEntries.sourceRef} LIKE 'reconciliation:%' AND ${journalEntries.sourceRef} LIKE ${`%:${kind}`})`;

/**
 * Journal entries posted by Transfer Funds. A transfer's entry carries no sourceRef (the transfer
 * row points at it), so without this it showed as a General Journal entry and the "Transfer"
 * transaction-type filter matched nothing.
 */
const transferEntryIds = (companyId: string) =>
  sql`SELECT ${transfers.postedEntryId} FROM ${transfers} WHERE ${transfers.companyId} = ${companyId} AND ${transfers.postedEntryId} IS NOT NULL`;

/**
 * Entries posted from a bank-feed / imported-statement line (sourceRef 'bank_transaction:<id>'):
 * money out of the account ('out') shows as a Check, money in as a Deposit (resolveEntryNames).
 * Reconciliation adjustments (sourceRef 'reconciliation:<id>', shared by the service charge and
 * the interest of one reconciliation) are told apart by their line on the reconciled account:
 * a credit is the service charge (QB records a Check), a debit the interest earned (a Deposit).
 */
const bankFeedEntries = (companyId: string, dir: 'out' | 'in') =>
  sql`((${journalEntries.sourceRef} LIKE 'bank_transaction:%' AND EXISTS (SELECT 1 FROM ${bankTransactions} WHERE ${bankTransactions.companyId} = ${companyId} AND ${bankTransactions.id}::text = split_part(${journalEntries.sourceRef}, ':', 2) AND ${bankTransactions.amount} ${dir === 'out' ? sql`< 0` : sql`> 0`}))
    OR (${journalEntries.sourceRef} LIKE 'reconciliation:%' AND EXISTS (SELECT 1 FROM journal_entry_lines rl JOIN reconciliations rr ON rr.id::text = split_part(${journalEntries.sourceRef}, ':', 2) JOIN bank_accounts rb ON rb.id = rr.bank_account_id AND rb.company_id = ${companyId} WHERE rl.journal_entry_id = ${journalEntries.id} AND rl.account_id = rb.account_id AND ${dir === 'out' ? sql`rl.credit > 0` : sql`rl.debit > 0`})))`;

function txnTypeCondition(t: TxnTypeKey, companyId: string): SQL {
  const prefixes = TXN_PREFIXES[t];
  const parts = prefixes.map((p) => sql`${journalEntries.sourceRef} LIKE ${p + ':%'}`);
  parts.push(...prefixes.map((p) => sql`${journalEntries.sourceRef} = ${p}`));
  if (t === 'transfer') parts.push(sql`${journalEntries.id} IN (${transferEntryIds(companyId)})`);
  if (t === 'check') parts.push(bankFeedEntries(companyId, 'out'), reconcileAdjustments('charge'));
  if (t === 'deposit') parts.push(bankFeedEntries(companyId, 'in'), reconcileAdjustments('interest'));
  if (t === 'journal') {
    parts.push(sql`${journalEntries.sourceRef} IS NULL`);
    return sql`((${sql.join(parts, sql` OR `)}) AND ${journalEntries.id} NOT IN (${transferEntryIds(companyId)}))`;
  }
  if (t === 'other') {
    // Anything whose prefix is not a known type (bank-feed lines are Checks / Deposits).
    const known = [...PREFIX_TO_TYPE.keys()].filter((p) => !TXN_PREFIXES.other.includes(p));
    return sql`(${journalEntries.sourceRef} IS NOT NULL AND split_part(${journalEntries.sourceRef}, ':', 1) NOT IN (${sql.join(known.map((k) => sql`${k}`), sql`, `)}) AND NOT ${bankFeedEntries(companyId, 'out')} AND NOT ${bankFeedEntries(companyId, 'in')} AND NOT ${reconcileAdjustments('charge')} AND NOT ${reconcileAdjustments('interest')})`;
  }
  return sql`(${sql.join(parts, sql` OR `)})`;
}

export type NameType = 'customer' | 'vendor' | 'employee' | 'other';

export interface ResolvedName {
  nameType: NameType | null;
  nameId: string | null;
  name: string;
  num: string | null;
  /** The QB transaction type when the source alone does not tell (a bank-feed line: Check / Deposit). */
  txnType?: TxnTypeKey;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ANY_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Customer full names ("Parent:Job") for the company. */
export async function customerNames(ctx: ServiceContext): Promise<Map<string, { name: string; parentId: string | null }>> {
  const rows = await ctx.db
    .select({ id: customers.id, name: customers.displayName, parentId: customers.parentId })
    .from(customers)
    .where(eq(customers.companyId, ctx.companyId));
  const base = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, { name: string; parentId: string | null }>();
  for (const r of rows) {
    const parts = [r.name];
    let p = r.parentId;
    const seen = new Set([r.id]);
    while (p && base.has(p) && !seen.has(p)) {
      seen.add(p);
      parts.unshift(base.get(p)!.name);
      p = base.get(p)!.parentId;
    }
    out.set(r.id, { name: parts.join(':'), parentId: r.parentId });
  }
  return out;
}

/**
 * Ids per `id IN (...)` lookup. Postgres / PGlite bind at most 65,535 parameters per statement,
 * so a company file with more documents of one type than that (70,000 invoices) must be read in
 * slices — one unchunked list made the whole report fail.
 */
const ID_CHUNK = 5000;
async function byIdChunks<T>(ids: string[], q: (slice: string[]) => PromiseLike<T[]>): Promise<T[]> {
  if (ids.length <= ID_CHUNK) return ids.length ? await q(ids) : [];
  const out: T[] = [];
  for (let i = 0; i < ids.length; i += ID_CHUNK) for (const r of await q(ids.slice(i, i + ID_CHUNK))) out.push(r);
  return out;
}

/**
 * `column IN (ids)` with ONE bind parameter, whatever the number of ids: Postgres / PGlite bind
 * at most 65,535 parameters per statement, and `inArray` binds one per id, so a report over a
 * file with more documents than that (66,000 checks) failed with "bind message has … parameter
 * formats". The ids travel as one comma-separated text value split back into a uuid[] (an index
 * on the column is still used). Empty → false.
 */
export function inIds(column: SQL | AnyColumnLike, ids: readonly string[]): SQL {
  if (ids.length === 0) return sql`false`;
  for (const id of ids) if (!ANY_UUID_RE_STRICT.test(id)) throw validation('Invalid id in a report lookup.');
  return sql`${column} = ANY(string_to_array(${ids.join(',')}, ',')::uuid[])`;
}
type AnyColumnLike = Parameters<typeof eq>[0];
const ANY_UUID_RE_STRICT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Resolve the QB "Name" and "Num" of journal entries from their source documents
 * (sourceRef "invoice:<id>" → the invoice's customer + invoice number, and so on).
 * Batched: one query per document type present.
 *
 * Line-level names (wave2 foundation journal_entry_lines.entity_type/entity_id) take precedence
 * over these document-level names — see fetchGlLines.
 */
export async function resolveEntryNames(
  ctx: ServiceContext,
  entries: { id: string; sourceRef: string | null; reference: string | null }[],
): Promise<Map<string, ResolvedName>> {
  const idsByPrefix = new Map<string, Set<string>>();
  for (const e of entries) {
    if (!e.sourceRef) continue;
    const [prefix, id] = e.sourceRef.split(':');
    if (!id || !UUID_RE.test(id)) continue;
    if (!idsByPrefix.has(prefix)) idsByPrefix.set(prefix, new Set());
    idsByPrefix.get(prefix)!.add(id);
  }
  const ids = (...prefixes: string[]) => {
    const s = new Set<string>();
    for (const p of prefixes) for (const id of idsByPrefix.get(p) ?? []) s.add(id);
    return [...s];
  };

  type Doc = { nameType: NameType; nameId: string | null; num: string | null; payee?: string | null };
  const docs = new Map<string, Doc>(); // key "<table>:<id>"
  const c = ctx.companyId;

  const invIds = ids('invoice', 'invoice-cogs');
  if (invIds.length) {
    const rows = await byIdChunks(invIds, (slice) =>
      ctx.db
        .select({ id: invoices.id, nameId: invoices.customerId, num: invoices.invoiceNumber, ref: invoices.refNumber })
        .from(invoices)
        .where(and(eq(invoices.companyId, c), inArray(invoices.id, slice))),
    );
    for (const r of rows) docs.set(`inv:${r.id}`, { nameType: 'customer', nameId: r.nameId, num: docRef(r.ref, r.num) });
  }
  // 'bounced:<paymentId>': a bounced check's re-charge belongs to the payment's customer.
  const payIds = ids('payment', 'refund', 'bounced');
  if (payIds.length) {
    const rows = await byIdChunks(payIds, (slice) =>
      ctx.db
        .select({ id: paymentsReceived.id, nameId: paymentsReceived.customerId, num: paymentsReceived.reference })
        .from(paymentsReceived)
        .where(and(eq(paymentsReceived.companyId, c), inArray(paymentsReceived.id, slice))),
    );
    for (const r of rows) docs.set(`pay:${r.id}`, { nameType: 'customer', nameId: r.nameId, num: r.num });
  }
  const srIds = ids('salesreceipt', 'sales_receipt');
  if (srIds.length) {
    const rows = await byIdChunks(srIds, (slice) =>
      ctx.db
        .select({ id: salesReceipts.id, nameId: salesReceipts.customerId, num: salesReceipts.receiptNumber, ref: salesReceipts.refNumber })
        .from(salesReceipts)
        .where(and(eq(salesReceipts.companyId, c), inArray(salesReceipts.id, slice))),
    );
    for (const r of rows) docs.set(`sr:${r.id}`, { nameType: 'customer', nameId: r.nameId, num: docRef(r.ref, r.num) });
  }
  const cmIds = ids('credit_memo', 'creditmemo-cogs', 'refund');
  if (cmIds.length) {
    const rows = await byIdChunks(cmIds, (slice) =>
      ctx.db
        .select({ id: creditMemos.id, nameId: creditMemos.customerId, num: creditMemos.memoNumber, ref: creditMemos.refNumber })
        .from(creditMemos)
        .where(and(eq(creditMemos.companyId, c), inArray(creditMemos.id, slice))),
    );
    for (const r of rows) docs.set(`cm:${r.id}`, { nameType: 'customer', nameId: r.nameId, num: docRef(r.ref, r.num) });
  }
  const billIds = ids('bill');
  if (billIds.length) {
    const rows = await byIdChunks(billIds, (slice) =>
      ctx.db
        .select({ id: bills.id, nameId: bills.vendorId, num: bills.billNumber })
        .from(bills)
        .where(and(eq(bills.companyId, c), inArray(bills.id, slice))),
    );
    for (const r of rows) docs.set(`bill:${r.id}`, { nameType: 'vendor', nameId: r.nameId, num: r.num });
  }
  const vcIds = ids('vendor_credit', 'refund');
  if (vcIds.length) {
    const rows = await byIdChunks(vcIds, (slice) =>
      ctx.db
        .select({ id: vendorCredits.id, nameId: vendorCredits.vendorId })
        .from(vendorCredits)
        .where(and(eq(vendorCredits.companyId, c), inArray(vendorCredits.id, slice))),
    );
    for (const r of rows) docs.set(`vc:${r.id}`, { nameType: 'vendor', nameId: r.nameId, num: null });
  }
  const expIds = ids('expense');
  if (expIds.length) {
    const rows = await byIdChunks(expIds, (slice) =>
      ctx.db
        .select({
        id: expenses.id,
        nameId: expenses.vendorId,
        otherNameId: expenses.otherNameId,
        payee: expenses.payeeName,
        num: expenses.reference,
      })
        .from(expenses)
        .where(and(eq(expenses.companyId, c), inArray(expenses.id, slice))),
    );
    // B3: a check written to an Other Names entry carries that name (type 'other').
    for (const r of rows) {
      docs.set(`exp:${r.id}`, {
        nameType: r.nameId ? 'vendor' : 'other',
        nameId: r.nameId ?? r.otherNameId ?? null,
        num: r.num,
        payee: r.payee,
      });
    }
  }
  const pcIds = ids('paycheck');
  if (pcIds.length) {
    const rows = await byIdChunks(pcIds, (slice) =>
      ctx.db
        .select({ id: paychecks.id, nameId: paychecks.employeeId, checkNumber: paychecks.checkNumber })
        .from(paychecks)
        .where(and(eq(paychecks.companyId, c), inArray(paychecks.id, slice))),
    );
    // The printed check number, or nothing (the entry's reference is then the paycheck id's prefix).
    for (const r of rows) docs.set(`pc:${r.id}`, { nameType: 'employee', nameId: r.nameId, num: r.checkNumber?.trim() ?? '' });
  }
  const erIds = ids('expense_report');
  if (erIds.length) {
    const rows = await byIdChunks(erIds, (slice) =>
      ctx.db
        .select({ id: expenseReports.id, nameId: expenseReports.employeeId })
        .from(expenseReports)
        .where(and(eq(expenseReports.companyId, c), inArray(expenseReports.id, slice))),
    );
    for (const r of rows) docs.set(`er:${r.id}`, { nameType: 'employee', nameId: r.nameId, num: '' });
  }
  const irIds = ids('item_receipt', 'item_receipt_void');
  if (irIds.length) {
    const rows = await byIdChunks(irIds, (slice) =>
      ctx.db
        .select({ id: itemReceipts.id, nameId: itemReceipts.vendorId })
        .from(itemReceipts)
        .where(and(eq(itemReceipts.companyId, c), inArray(itemReceipts.id, slice))),
    );
    for (const r of rows) docs.set(`ir:${r.id}`, { nameType: 'vendor', nameId: r.nameId, num: null });
  }
  // Bank-feed / imported-statement lines added to the register (bankCategorize.ts): the payee is
  // the Name, and money out is a Check, money in a Deposit (QB "Add" from Bank Feeds).
  const feed = new Map<string, { payee: string | null; out: boolean }>();
  const btIds = ids('bank_transaction');
  for (let i = 0; i < btIds.length; i += 2000) {
    for (const r of await ctx.db
      .select({ id: bankTransactions.id, payee: bankTransactions.payee, amount: bankTransactions.amount })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, c), inArray(bankTransactions.id, btIds.slice(i, i + 2000))))) {
      feed.set(r.id, { payee: r.payee, out: Money.of(r.amount).isNegative() });
    }
  }
  // Deposits created from Bank Review "Add" carry their free-text payee on the matched
  // bank_transactions row when no customer/vendor/other entity was linked on the deposit lines.
  const feedPayeeByEntry = new Map<string, string>();
  const depEntryIds = entries.filter((e) => e.sourceRef?.startsWith('deposit:')).map((e) => e.id);
  for (let i = 0; i < depEntryIds.length; i += 2000) {
    for (const r of await ctx.db
      .select({ entryId: bankTransactions.matchedEntryId, payee: bankTransactions.payee })
      .from(bankTransactions)
      .where(and(eq(bankTransactions.companyId, c), inArray(bankTransactions.matchedEntryId, depEntryIds.slice(i, i + 2000))))) {
      const p = r.payee?.trim();
      if (r.entryId && p) feedPayeeByEntry.set(r.entryId, p);
    }
  }
  // Reconciliation adjustments: the service charge credits the reconciled account (a Check), the
  // interest earned debits it (a Deposit). Both share the reconciliation's sourceRef.
  const reconOut = new Map<string, boolean>();
  const reconEntryIds = entries.filter((e) => e.sourceRef?.startsWith('reconciliation:')).map((e) => e.id);
  for (let i = 0; i < reconEntryIds.length; i += 2000) {
    const slice = reconEntryIds.slice(i, i + 2000);
    const res = await ctx.db.execute(sql`
      SELECT l.journal_entry_id AS entry_id, bool_or(COALESCE(l.credit, 0) > 0) AS out
      FROM journal_entry_lines l
      JOIN journal_entries e ON e.id = l.journal_entry_id
      JOIN reconciliations r ON r.id::text = split_part(e.source_ref, ':', 2)
      JOIN bank_accounts b ON b.id = r.bank_account_id
      WHERE e.company_id = ${c} AND b.company_id = ${c} AND l.account_id = b.account_id
        AND l.journal_entry_id = ANY(string_to_array(${slice.join(',')}, ',')::uuid[])
      GROUP BY l.journal_entry_id`);
    const rows = ((res as unknown as { rows?: unknown[] }).rows ?? []) as { entry_id: string; out: boolean | string }[];
    for (const r of rows) reconOut.set(r.entry_id, r.out === true || r.out === 't');
  }
  const taIds = ids('tax_agency');
  const agencyNames = new Map<string, string>();
  if (taIds.length) {
    const rows = await byIdChunks(taIds, (slice) =>
      ctx.db
        .select({ id: taxAgencies.id, name: taxAgencies.name })
        .from(taxAgencies)
        .where(and(eq(taxAgencies.companyId, c), inArray(taxAgencies.id, slice))),
    );
    for (const r of rows) agencyNames.set(r.id, r.name);
  }

  // Name lookups.
  const custIds = new Set<string>(ids('customer'));
  const vendIds = new Set<string>(ids('vendor'));
  const empIds = new Set<string>();
  const otherIds = new Set<string>();
  for (const d of docs.values()) {
    if (!d.nameId) continue;
    if (d.nameType === 'customer') custIds.add(d.nameId);
    else if (d.nameType === 'vendor') vendIds.add(d.nameId);
    else if (d.nameType === 'employee') empIds.add(d.nameId);
    else if (d.nameType === 'other') otherIds.add(d.nameId);
  }
  const otherNameById = new Map<string, string>();
  if (otherIds.size) {
    const rows = await byIdChunks([...otherIds], (slice) =>
      ctx.db
        .select({ id: otherNames.id, name: otherNames.name })
        .from(otherNames)
        .where(and(eq(otherNames.companyId, c), inArray(otherNames.id, slice))),
    );
    for (const r of rows) otherNameById.set(r.id, r.name);
  }
  const custNames = custIds.size ? await customerNames(ctx) : new Map<string, { name: string }>();
  const vendNames = new Map<string, string>();
  if (vendIds.size) {
    const rows = await byIdChunks([...vendIds], (slice) =>
      ctx.db
        .select({ id: vendors.id, name: vendors.displayName })
        .from(vendors)
        .where(and(eq(vendors.companyId, c), inArray(vendors.id, slice))),
    );
    for (const r of rows) vendNames.set(r.id, r.name);
  }
  const empNames = new Map<string, string>();
  if (empIds.size) {
    const rows = await byIdChunks([...empIds], (slice) =>
      ctx.db
        .select({ id: employees.id, first: employees.firstName, last: employees.lastName })
        .from(employees)
        .where(and(eq(employees.companyId, c), inArray(employees.id, slice))),
    );
    for (const r of rows) empNames.set(r.id, `${r.first} ${r.last}`.trim());
  }
  const nameOf = (t: NameType, id: string | null): string => {
    if (!id) return '';
    if (t === 'customer') return custNames.get(id)?.name ?? '';
    if (t === 'vendor') return vendNames.get(id) ?? '';
    if (t === 'employee') return empNames.get(id) ?? '';
    if (t === 'other') return otherNameById.get(id) ?? '';
    return '';
  };

  // The Num column never shows an internal code: references made of an id (a paycheck's id prefix,
  // "landed-cost:<id>", "fix-line:<id>") are not document numbers.
  const shownRef = (ref: string | null, sourceRef: string | null): string | null => {
    if (!ref) return ref;
    if (ANY_UUID_RE.test(ref)) return '';
    const docId = sourceRef?.split(':')[1] ?? '';
    return UUID_RE.test(docId) && ref === docId.slice(0, 8) ? '' : ref;
  };
  const out = new Map<string, ResolvedName>();
  for (const e of entries) {
    let res: ResolvedName = { nameType: null, nameId: null, name: '', num: shownRef(e.reference, e.sourceRef) };
    if (e.sourceRef) {
      const [prefix, id] = e.sourceRef.split(':');
      const pick = (...keys: string[]) => keys.map((k) => docs.get(`${k}:${id}`)).find(Boolean);
      let d: Doc | undefined;
      switch (prefix) {
        case 'invoice':
        case 'invoice-cogs':
          d = pick('inv');
          break;
        case 'payment':
        case 'bounced':
          d = pick('pay');
          break;
        case 'refund':
          d = pick('cm', 'pay', 'vc');
          break;
        case 'salesreceipt':
        case 'sales_receipt':
          d = pick('sr');
          break;
        case 'credit_memo':
        case 'creditmemo-cogs':
          d = pick('cm');
          break;
        case 'bill':
          d = pick('bill');
          break;
        case 'vendor_credit':
          d = pick('vc');
          break;
        case 'expense':
          d = pick('exp');
          break;
        case 'paycheck':
          d = pick('pc');
          break;
        case 'expense_report':
          d = pick('er');
          break;
        case 'item_receipt':
        case 'item_receipt_void':
          d = pick('ir');
          break;
        case 'customer':
          if (id && UUID_RE.test(id)) d = { nameType: 'customer', nameId: id, num: null };
          break;
        case 'vendor':
          if (id && UUID_RE.test(id)) d = { nameType: 'vendor', nameId: id, num: null };
          break;
        case 'tax_agency':
          if (id) res = { nameType: 'other', nameId: id, name: agencyNames.get(id) ?? '', num: e.reference };
          break;
        case 'reconciliation': {
          const out = reconOut.get(e.id);
          if (out !== undefined) res = { ...res, txnType: out ? 'check' : 'deposit' };
          break;
        }
        case 'bank_transaction': {
          // Num stays blank: a feed line carries no check number, and the entry's reference is the
          // memo typed when it was added (bankCategorize) — that shows under Memo, not Num.
          const f = id ? feed.get(id) : undefined;
          res = f
            ? { nameType: null, nameId: null, name: f.payee?.trim() ?? '', num: '', txnType: f.out ? 'check' : 'deposit' }
            : { ...res, num: '' };
          break;
        }
      }
      if (d) {
        res = {
          nameType: d.nameType,
          nameId: d.nameId,
          name: nameOf(d.nameType, d.nameId) || d.payee || '',
          num: d.num ?? shownRef(e.reference, e.sourceRef),
        };
      }
    }
    if (!res.name) {
      const fp = feedPayeeByEntry.get(e.id);
      if (fp) res = { ...res, name: fp };
    }
    out.set(e.id, res);
  }
  return out;
}

export interface GlLine {
  lineId: string;
  entryId: string;
  entryNumber: number;
  date: Date;
  txnType: TxnTypeKey;
  type: string;
  num: string;
  nameType: NameType | null;
  nameId: string | null;
  name: string;
  memo: string;
  description: string;
  sourceRef: string | null;
  accountId: string;
  account: AccountMeta;
  classId: string | null;
  className: string;
  debit: Decimal;
  credit: Decimal;
  /** Signed debit − credit. */
  amount: Decimal;
  /** Natural-sign amount for the line's own account section. */
  natural: Decimal;
  cleared: boolean;
  /** QB "Split": the other account of a two-line entry, or "-SPLIT-". */
  split: string;
  /**
   * Cash-basis lines of a bill / vendor credit: the Customer:Job of the document line they come
   * from (QB keeps a line's Customer:Job on cash-basis reports). Read by costLineCustomers.
   */
  jobId?: string | null;
  /** The entry's reference (posted lines; per-line COGS entries carry their document line here). */
  reference?: string | null;
  /** Cash-basis share lines: the A/R / A/P document they come from (the Item filter reads it). */
  cashDoc?: { kind: string; id: string };
}

export interface GlLineFilter extends ActivityFilter {
  /** Restrict to accounts in these sections. */
  sections?: SectionKey[];
  nameId?: string;
  nameType?: NameType;
  /**
   * One Customer:Job column of Profit & Loss by Job: lines named for that customer (on the line
   * or by their document) and bill / check / vendor-credit lines costed to it (costLineCustomers).
   */
  jobCustomerId?: string;
  /**
   * QB Customer:Job filter on a customer: `nameId` (when nameType is 'customer') also matches that
   * customer's jobs (sub-customers, any depth), as the A/R aging does. Off = that name only.
   */
  nameWithJobs?: boolean;
  /** `jobCustomerId` also matches the customer's jobs (a statement's Customer filter). Off = that job only (a P&L by Job column). */
  jobWithJobs?: boolean;
  /** QB "Item" filter: the part of each line that comes from this item's document lines (reportItemLines.ts). */
  itemId?: string;
  txnType?: TxnTypeKey;
  amountMin?: string;
  amountMax?: string;
  cleared?: 'any' | 'cleared' | 'uncleared';
  memo?: string;
  number?: string;
  entryIds?: string[];
  limit?: number;
  /**
   * When the read is capped, keep the NEWEST lines (Find): by default a capped read keeps the
   * oldest, which suits running balances but left a search without this year's transactions.
   */
  newestFirst?: boolean;
}

/** Translate report params into a detail-line filter (account includes its sub-accounts). */
export function glFilterFromParams(
  meta: Map<string, AccountMeta>,
  p: ReportParams,
  range: { from?: Date; to?: Date },
): GlLineFilter {
  const f: GlLineFilter = { from: range.from, to: range.to };
  if (p.basis === 'cash') f.basis = 'cash';
  if (p.accountId) f.accountIds = accountWithDescendants(meta, p.accountId);
  if (p.accountIds) {
    const picked = new Set<string>();
    for (const id of p.accountIds.split(',').map((x) => x.trim()).filter(Boolean)) {
      if (meta.has(id)) for (const a of accountWithDescendants(meta, id)) picked.add(a);
    }
    f.accountIds = f.accountIds ? f.accountIds.filter((id) => picked.has(id)) : [...picked];
  }
  if (p.classId) f.classId = p.classId;
  if (p.txnType) f.txnType = p.txnType;
  if (p.amountMin) f.amountMin = p.amountMin;
  if (p.amountMax) f.amountMax = p.amountMax;
  if (p.cleared) f.cleared = p.cleared;
  if (p.memo) f.memo = p.memo;
  if (p.number) f.number = p.number;
  if (p.nameId) f.nameId = p.nameId;
  // QB Customer:Job filter: a customer includes its jobs (any depth); a job is just that job.
  // customerId = customerJobId is a statement's Customer filter (statementFilters): the job-column
  // rule (named lines and job-costed bill / check lines) for the customer and its jobs.
  if (p.customerId && p.customerJobId === p.customerId) {
    f.jobCustomerId = p.customerId;
    f.jobWithJobs = true;
  } else if (p.customerId) {
    f.nameId = p.customerId;
    f.nameType = 'customer';
    f.nameWithJobs = true;
  }
  if (p.vendorId) {
    f.nameId = p.vendorId;
    f.nameType = 'vendor';
    f.nameWithJobs = false;
  }
  if (p.employeeId) {
    f.nameId = p.employeeId;
    f.nameType = 'employee';
    f.nameWithJobs = false;
  }
  if (p.customerJobId && !f.jobCustomerId) f.jobCustomerId = p.customerJobId;
  if (p.itemId) f.itemId = p.itemId;
  if (p.section) {
    const secs = p.section.split(',').filter((s) => [...PL_SECTIONS, ...BS_SECTIONS].includes(s as SectionKey));
    if (secs.length) f.sections = secs as SectionKey[];
  }
  return f;
}

export const DEFAULT_LINE_LIMIT = 10000;

/** Read caps of fetchGlLines (mutable for tests only). */
export const GL_LIMITS = {
  /** Most lines one fetchGlLines read returns. */
  maxLines: 50000,
  /** Most raw lines a name / number-filtered read scans before filtering. */
  postFilterScan: 50000,
};

/**
 * Lines that can resolve to the name `nameId` (fetchGlLines then checks the resolved name): a
 * line named on the line itself (General Journal A/R / A/P lines), or an unnamed line of an entry
 * whose source document belongs to that name, or whose sourceRef names it directly
 * ('customer:<id>', 'vendor:<id>', 'tax_agency:<id>'). Covers every document type
 * resolveEntryNames reads, so it is a superset of the exact match.
 */
function nameCandidates(companyId: string, nameIds: string[]): SQL {
  const c = companyId;
  // `col IN (ids)`: one name, or a customer and its jobs.
  const anyOf = (col: SQLWrapper) => sql`${col} IN (${sql.join(nameIds.map((id) => sql`${id}`), sql`, `)})`;
  const docIds = sql.join(
    [
      sql`SELECT ${invoices.id}::text FROM ${invoices} WHERE ${invoices.companyId} = ${c} AND ${anyOf(invoices.customerId)}`,
      sql`SELECT ${paymentsReceived.id}::text FROM ${paymentsReceived} WHERE ${paymentsReceived.companyId} = ${c} AND ${anyOf(paymentsReceived.customerId)}`,
      sql`SELECT ${salesReceipts.id}::text FROM ${salesReceipts} WHERE ${salesReceipts.companyId} = ${c} AND ${anyOf(salesReceipts.customerId)}`,
      sql`SELECT ${creditMemos.id}::text FROM ${creditMemos} WHERE ${creditMemos.companyId} = ${c} AND ${anyOf(creditMemos.customerId)}`,
      sql`SELECT ${bills.id}::text FROM ${bills} WHERE ${bills.companyId} = ${c} AND ${anyOf(bills.vendorId)}`,
      sql`SELECT ${vendorCredits.id}::text FROM ${vendorCredits} WHERE ${vendorCredits.companyId} = ${c} AND ${anyOf(vendorCredits.vendorId)}`,
      sql`SELECT ${expenses.id}::text FROM ${expenses} WHERE ${expenses.companyId} = ${c} AND (${anyOf(expenses.vendorId)} OR ${anyOf(expenses.otherNameId)})`,
      sql`SELECT ${itemReceipts.id}::text FROM ${itemReceipts} WHERE ${itemReceipts.companyId} = ${c} AND ${anyOf(itemReceipts.vendorId)}`,
      sql`SELECT ${paychecks.id}::text FROM ${paychecks} WHERE ${paychecks.companyId} = ${c} AND ${anyOf(paychecks.employeeId)}`,
      sql`SELECT ${expenseReports.id}::text FROM ${expenseReports} WHERE ${expenseReports.companyId} = ${c} AND ${anyOf(expenseReports.employeeId)}`,
    ],
    sql` UNION ALL `,
  );
  const docOf = sql`split_part(${journalEntries.sourceRef}, ':', 2)`;
  return sql`(${anyOf(journalEntryLines.entityId)} OR (${journalEntryLines.entityId} IS NULL AND (${anyOf(docOf)} OR ${docOf} IN (${docIds}))))`;
}

/**
 * Lines of the bills, checks / credit-card charges and vendor credits with a document line costed
 * to one of the customer:jobs `customerIds` (QB job costing; the posted lines carry the vendor's
 * name). A superset: fetchGlLines matches each posted line to its document line (costLineCustomers).
 */
function costedToCandidates(companyId: string, customerIds: string[]): SQL {
  const c = companyId;
  const ids = sql.join(customerIds.map((id) => sql`${id}`), sql`, `);
  const prefix = sql`split_part(${journalEntries.sourceRef}, ':', 1)`;
  const docOf = sql`split_part(${journalEntries.sourceRef}, ':', 2)`;
  return sql`(${journalEntryLines.entityId} IS NULL AND (
    (${prefix} = 'bill' AND ${docOf} IN (SELECT ${billLines.billId}::text FROM ${billLines} JOIN ${bills} ON ${bills.id} = ${billLines.billId} WHERE ${bills.companyId} = ${c} AND ${billLines.customerId} IN (${ids})))
    OR (${prefix} = 'expense' AND ${docOf} IN (SELECT ${expenseLines.expenseId}::text FROM ${expenseLines} JOIN ${expenses} ON ${expenses.id} = ${expenseLines.expenseId} WHERE ${expenses.companyId} = ${c} AND ${expenseLines.customerId} IN (${ids})))
    OR (${prefix} = 'vendor_credit' AND ${docOf} IN (SELECT ${vendorCreditLines.vendorCreditId}::text FROM ${vendorCreditLines} JOIN ${vendorCredits} ON ${vendorCredits.id} = ${vendorCreditLines.vendorCreditId} WHERE ${vendorCredits.companyId} = ${c} AND ${vendorCreditLines.customerId} IN (${ids})))))`;
}

/** A customer and its jobs (sub-customers, any depth), from customerNames. */
export function customerAndJobs(names: Map<string, { parentId: string | null }>, customerId: string): string[] {
  const keep = new Set([customerId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [id, c] of names) if (c.parentId && keep.has(c.parentId) && !keep.has(id)) (keep.add(id), (grew = true));
  }
  return [...keep];
}

/** A customer and its jobs (any depth) — QB's Customer:Job filter on a customer. */
export async function customerWithJobs(ctx: ServiceContext, customerId: string): Promise<string[]> {
  return customerAndJobs(await customerNames(ctx), customerId);
}

/**
 * Posted journal lines with QB detail columns, filtered. Returns at most `limit` lines (default
 * 10,000) and flags truncation.
 */
export async function fetchGlLines(
  ctx: ServiceContext,
  meta: Map<string, AccountMeta>,
  f: GlLineFilter,
): Promise<{ lines: GlLine[]; truncated: boolean }> {
  const limit = Math.max(1, Math.min(f.limit ?? DEFAULT_LINE_LIMIT, GL_LIMITS.maxLines));
  const conds: SQL[] = [eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')];
  if (f.from) conds.push(gte(journalEntries.date, f.from));
  if (f.to) conds.push(lte(journalEntries.date, f.to));
  // A class filter takes in the class's subclasses (QB).
  if (f.classId) conds.push(inArray(journalEntryLines.classId, await classWithSubclasses(ctx, f.classId)));
  if (f.excludeClose) conds.push(notFiscalCloseEntry());
  let accountIds = f.accountIds;
  if (f.sections) {
    const secIds = [...meta.values()].filter((a) => f.sections!.includes(a.section)).map((a) => a.id);
    accountIds = accountIds ? accountIds.filter((id) => secIds.includes(id)) : secIds;
  }
  if (accountIds) {
    if (accountIds.length === 0) return { lines: [], truncated: false };
    conds.push(inArray(journalEntryLines.accountId, accountIds));
  }
  if (f.entryIds) {
    if (f.entryIds.length === 0) return { lines: [], truncated: false };
    conds.push(inArray(journalEntries.id, f.entryIds));
  }
  if (f.txnType) conds.push(txnTypeCondition(f.txnType, ctx.companyId));
  const lineAmt = sql`GREATEST(COALESCE(${journalEntryLines.debit}, 0), COALESCE(${journalEntryLines.credit}, 0))`;
  if (f.amountMin) conds.push(sql`${lineAmt} >= ${f.amountMin}::numeric`);
  if (f.amountMax) conds.push(sql`${lineAmt} <= ${f.amountMax}::numeric`);
  // Memo filter. A caller who sees protected numbers in memos masked (journal.ts lineMemoFor) is
  // matched against the memo as shown, never the stored text, which would answer guesses at the
  // hidden digits: lines whose memo may hold a number are read whatever their text, and matched
  // below once their memo is masked (shownMemoSearch).
  const memoLike = f.memo ? `%${f.memo.replace(/[\\%_]/g, (m) => '\\' + m)}%` : null;
  const shownMemoSearch = memoLike !== null && searchesShownMemos(ctx);
  const memoHit = memoLike ? sql<boolean>`(${journalEntryLines.memo} ILIKE ${memoLike})` : sql<boolean>`false`;
  const descriptionHit = memoLike ? sql<boolean>`(${journalEntries.description} ILIKE ${memoLike})` : sql<boolean>`false`;
  if (memoLike) {
    conds.push(
      shownMemoSearch
        ? sql`(${memoHit} OR ${descriptionHit} OR ${memoMayHoldAccountNumber()})`
        : sql`(${memoHit} OR ${descriptionHit})`,
    );
  }
  // Cleared = marked in a completed (or the open, in-progress) reconciliation. An undone
  // reconciliation keeps its items for the history report, but they are not cleared any more
  // (reconcile.ts undoLastReconciliation) — they used to keep their check mark on every report.
  const clearedExpr = sql<boolean>`EXISTS (SELECT 1 FROM reconciliation_items ri JOIN reconciliations rc ON rc.id = ri.reconciliation_id WHERE ri.journal_entry_line_id = ${journalEntryLines.id} AND ri.is_cleared = true AND rc.status <> 'undone')`;
  if (f.cleared === 'cleared') conds.push(sql`${clearedExpr}`);
  if (f.cleared === 'uncleared') conds.push(sql`NOT ${clearedExpr}`);
  // A name filter narrows the read in SQL to the lines that can carry that name; the exact name
  // is checked after resolution. Without it the read took the company's FIRST 50,000 lines (oldest
  // first) and filtered those, so on a large file a customer's newer transactions silently fell
  // off Customer Balance Detail and every other name-filtered detail report.
  // A customer filter takes in the customer's jobs (any depth), like the A/R aging: invoices to
  // "Smith:Kitchen" are Smith's. A job filter is that job (and its own sub-jobs).
  const tree =
    (f.nameId && f.nameWithJobs && f.nameType === 'customer') || (f.jobCustomerId && f.jobWithJobs) ? await customerNames(ctx) : null;
  const nameIds = f.nameId ? (tree && f.nameWithJobs && f.nameType === 'customer' ? customerAndJobs(tree, f.nameId) : [f.nameId]) : null;
  const jobIds = f.jobCustomerId ? (tree && f.jobWithJobs ? customerAndJobs(tree, f.jobCustomerId) : [f.jobCustomerId]) : null;
  if (nameIds) conds.push(nameCandidates(ctx.companyId, nameIds));
  if (jobIds) conds.push(sql`(${nameCandidates(ctx.companyId, jobIds)} OR ${costedToCandidates(ctx.companyId, jobIds)})`);
  // Item: entries that can involve the item (cash-basis shares are added after the read).
  if (f.itemId) conds.push(itemCandidates(ctx.companyId, f.itemId));

  // Name / number / job / item filters (and a memo filter matched as shown) are applied after
  // resolution, so read a larger window first.
  const postFilter = !!(f.nameId || f.number || f.jobCustomerId || f.itemId || shownMemoSearch);
  let fetchCap = postFilter ? GL_LIMITS.postFilterScan : limit + 1;
  if (shownMemoSearch && !(f.nameId || f.number || f.jobCustomerId || f.itemId)) {
    // Only the memo check below drops lines, and only a line whose memo the mask may change and
    // whose description did not match: read that many lines past the limit (at most the scan cap),
    // so a memo filter reads about what it read before the mask, not the whole cap every time.
    const [counted] = await ctx.db
      .select({ n: sql<number>`COUNT(*)` })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .leftJoin(classes, eq(journalEntryLines.classId, classes.id))
      .where(and(...conds, memoMayHoldAccountNumber(), sql`NOT COALESCE(${descriptionHit}, false)`));
    fetchCap = Math.min(limit + 1 + Number(counted?.n ?? 0), GL_LIMITS.postFilterScan);
  }

  const read = await ctx.db
    .select({
      lineId: journalEntryLines.id,
      entryId: journalEntries.id,
      entryNumber: journalEntries.entryNumber,
      date: journalEntries.date,
      description: journalEntries.description,
      reference: journalEntries.reference,
      sourceRef: journalEntries.sourceRef,
      accountId: journalEntryLines.accountId,
      memo: journalEntryLines.memo,
      classId: journalEntryLines.classId,
      className: classes.name,
      entityType: journalEntryLines.entityType,
      entityId: journalEntryLines.entityId,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      cleared: clearedExpr,
      memoHit,
      descriptionHit,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .leftJoin(classes, eq(journalEntryLines.classId, classes.id))
    .where(and(...conds))
    .orderBy(
      ...(f.newestFirst
        ? [desc(journalEntries.date), desc(journalEntries.entryNumber), desc(journalEntryLines.createdAt), desc(journalEntryLines.id)]
        : [asc(journalEntries.date), asc(journalEntries.entryNumber), asc(journalEntryLines.createdAt), asc(journalEntryLines.id)]),
    )
    .limit(fetchCap);
  // A memo the mask changes is matched as shown; any other line as the database matched it.
  const isTrue = (v: unknown) => v === true || v === 't';
  const raw = shownMemoSearch
    ? read.filter((r) => {
        const shown = lineMemoFor(ctx, r.memo);
        if (isTrue(r.descriptionHit)) return true;
        return shown === r.memo ? isTrue(r.memoHit) : ilikeMatches(shown, memoLike!);
      })
    : read;

  const entryMap = new Map<string, { id: string; sourceRef: string | null; reference: string | null }>();
  for (const r of raw) entryMap.set(r.entryId, { id: r.entryId, sourceRef: r.sourceRef, reference: r.reference });
  const names = await resolveEntryNames(ctx, [...entryMap.values()]);
  // Transfers post entries without a sourceRef: find them so they show as "Transfer".
  const transferIds = new Set<string>();
  const plain = [...entryMap.values()].filter((e) => !e.sourceRef).map((e) => e.id);
  for (let i = 0; i < plain.length; i += 5000) {
    for (const t of await ctx.db
      .select({ id: transfers.postedEntryId })
      .from(transfers)
      .where(and(eq(transfers.companyId, ctx.companyId), inArray(transfers.postedEntryId, plain.slice(i, i + 5000))))) {
      if (t.id) transferIds.add(t.id);
    }
  }
  // QB "Name" on the line itself (wave2 foundation: named journal-entry lines, e.g. a General
  // Journal line on A/R for a customer) wins over the entry's document-level name.
  const named = raw.filter((r) => r.entityType && r.entityId);
  const lineNames = named.length ? await resolveEntityNames(ctx, named) : new Map<string, string>();
  const custFull = named.some((r) => r.entityType === 'customer') ? await customerNames(ctx) : null;

  let lines: GlLine[] = raw.map((r) => {
    const account = meta.get(r.accountId)!;
    const debit = Money.of(r.debit ?? '0');
    const credit = Money.of(r.credit ?? '0');
    const docName = names.get(r.entryId)!;
    const n: ResolvedName =
      r.entityType && r.entityId
        ? {
            nameType: r.entityType as NameType,
            nameId: r.entityId,
            name:
              (r.entityType === 'customer' ? custFull?.get(r.entityId)?.name : undefined) ??
              lineNames.get(`${r.entityType}:${r.entityId}`) ??
              '',
            num: docName.num,
          }
        : docName;
    const txnType: TxnTypeKey = !r.sourceRef && transferIds.has(r.entryId) ? 'transfer' : (docName.txnType ?? txnTypeOf(r.sourceRef));
    return {
      lineId: r.lineId,
      entryId: r.entryId,
      entryNumber: r.entryNumber,
      date: r.date,
      txnType,
      type: TXN_TYPE_LABELS[txnType],
      num: n.num ?? '',
      nameType: n.nameType,
      nameId: n.nameId,
      name: n.name,
      memo: lineMemoFor(ctx, r.memo) ?? r.description ?? '',
      description: r.description ?? '',
      sourceRef: r.sourceRef,
      accountId: r.accountId,
      account,
      classId: r.classId,
      className: r.className ?? '',
      debit,
      credit,
      amount: debit.minus(credit),
      natural: account ? naturalAmount(account.section, debit, credit) : debit.minus(credit),
      cleared: r.cleared === true || (r.cleared as unknown) === 't',
      split: '',
      reference: r.reference,
    };
  });
  lines = lines.filter((l) => !!l.account);
  if (f.basis === 'cash') lines = await applyCashBasisToGlLines(ctx, meta, { ...f, accountIds }, lines);
  if (nameIds) {
    const want = new Set(nameIds);
    lines = lines.filter((l) => !!l.nameId && want.has(l.nameId) && (!f.nameType || l.nameType === f.nameType));
  }
  if (jobIds) {
    // The Profit & Loss by Job column rule (reportsStandard jobBucketOf): the line's customer, or
    // the customer:job its bill / check / vendor-credit line is costed to.
    const jobs = new Set(jobIds);
    const costed = await costLineCustomers(ctx, lines);
    lines = lines.filter((l) => {
      const job = l.nameType === 'customer' && l.nameId ? l.nameId : costed.get(l.lineId);
      return !!job && jobs.has(job);
    });
  }
  if (f.number) {
    const needle = f.number.toLowerCase();
    lines = lines.filter(
      (l) => l.num.toLowerCase().includes(needle) || String(l.entryNumber) === f.number,
    );
  }
  if (f.itemId) lines = await linesForItem(ctx, lines, f.itemId);
  // A post-filtered read that hit its scan cap may have left matching lines unread: say so
  // (the report shows its "only the first … lines" note) instead of a silently short report.
  const truncated = lines.length > limit || (postFilter && read.length >= fetchCap);
  if (lines.length > limit) lines = lines.slice(0, limit);

  // Split column: the other account(s) of each entry.
  const entryIds = [...new Set(lines.map((l) => l.entryId))];
  if (entryIds.length) {
    const all: { entryId: string; lineId: string; accountId: string }[] = [];
    for (let i = 0; i < entryIds.length; i += 5000) {
      const chunk = entryIds.slice(i, i + 5000);
      all.push(
        ...(await ctx.db
          .select({ entryId: journalEntryLines.journalEntryId, lineId: journalEntryLines.id, accountId: journalEntryLines.accountId })
          .from(journalEntryLines)
          .where(inArray(journalEntryLines.journalEntryId, chunk))),
      );
    }
    const byEntry = new Map<string, { lineId: string; accountId: string }[]>();
    for (const r of all) byEntry.set(r.entryId, [...(byEntry.get(r.entryId) ?? []), r]);
    for (const l of lines) {
      if (l.lineId.startsWith('cash:')) continue; // split set by applyCashBasisToGlLines
      const others = (byEntry.get(l.entryId) ?? []).filter((o) => o.lineId !== l.lineId);
      const otherAccts = [...new Set(others.map((o) => o.accountId))];
      l.split = otherAccts.length === 1 ? (meta.get(otherAccts[0])?.fullName ?? '') : otherAccts.length > 1 ? '-SPLIT-' : '';
    }
  }
  return { lines, truncated };
}

/** Home amount of each line of the foreign-currency documents in `docs`, as the documents posted. */
export async function homeAmountsByLine(
  ctx: ServiceContext,
  kind: 'bill' | 'expense' | 'vendor_credit',
  docs: { id: string; rate: string | null }[],
): Promise<Map<string, Decimal>> {
  const out = new Map<string, Decimal>();
  const foreign = new Map<string, string>();
  for (const d of docs) if (d.rate && !Money.eq(d.rate, 1)) foreign.set(d.id, d.rate);
  const ids = [...foreign.keys()];
  for (let i = 0; i < ids.length; i += 2000) {
    const chunk = ids.slice(i, i + 2000);
    const rows =
      kind === 'bill'
        ? await ctx.db
            .select({ id: billLines.id, docId: billLines.billId, amount: billLines.amount, order: billLines.lineOrder })
            .from(billLines)
            .where(inArray(billLines.billId, chunk))
        : kind === 'expense'
          ? await ctx.db
              .select({ id: expenseLines.id, docId: expenseLines.expenseId, amount: expenseLines.amount, order: expenseLines.lineOrder })
              .from(expenseLines)
              .where(inArray(expenseLines.expenseId, chunk))
          : await ctx.db
              .select({ id: vendorCreditLines.id, docId: vendorCreditLines.vendorCreditId, amount: vendorCreditLines.amount, order: vendorCreditLines.lineOrder })
              .from(vendorCreditLines)
              .where(inArray(vendorCreditLines.vendorCreditId, chunk));
    const byDoc = new Map<string, typeof rows>();
    for (const r of rows) byDoc.set(r.docId, [...(byDoc.get(r.docId) ?? []), r]);
    for (const [docId, lines] of byDoc) {
      lines.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      // The posting converts the absolute line amounts (a credit-card credit is stored negative).
      const home = homeAmounts(lines.map((l) => Money.of(l.amount).abs()), foreign.get(docId)!).lines;
      lines.forEach((l, i) => out.set(l.id, Money.of(l.amount).isNegative() ? home[i].negated() : home[i]));
    }
  }
  return out;
}

/**
 * The customer:job each P&L line of a bill, check / credit-card charge or vendor credit is
 * costed to (QB job costing: the line's Customer:Job column). The posted expense lines carry no
 * name of their own (only A/R / A/P lines are named), so each one is matched to its document
 * line — same account, same home amount — and gets that line's customer. Lines that already
 * carry a customer, and document lines with no customer, are left out. lineId → customerId.
 */
export async function costLineCustomers(ctx: ServiceContext, lines: GlLine[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  type Kind = 'bill' | 'expense' | 'vendor_credit';
  const groups = new Map<string, GlLine[]>();
  const docs: Record<Kind, Set<string>> = { bill: new Set(), expense: new Set(), vendor_credit: new Set() };
  for (const l of lines) {
    if ((l.nameType === 'customer' && l.nameId) || !isPLSection(l.account.section)) continue;
    if (l.jobId) {
      out.set(l.lineId, l.jobId);
      continue;
    }
    const m = /^(bill|expense|vendor_credit):([0-9a-f-]{36})$/i.exec(l.sourceRef ?? '');
    if (!m) continue;
    docs[m[1] as Kind].add(m[2]);
    const k = `${m[1]}:${m[2]}|${l.accountId}`;
    const g = groups.get(k);
    if (g) g.push(l);
    else groups.set(k, [l]);
  }
  for (const kind of ['bill', 'expense', 'vendor_credit'] as const) {
    const ids = [...docs[kind]];
    for (let i = 0; i < ids.length; i += 2000) {
      const chunk = ids.slice(i, i + 2000);
      const rows =
        kind === 'bill'
          ? await ctx.db
              .select({ id: billLines.id, docId: billLines.billId, accountId: billLines.accountId, customerId: billLines.customerId, amount: billLines.amount, rate: bills.exchangeRate })
              .from(billLines)
              .innerJoin(bills, eq(billLines.billId, bills.id))
              .where(and(eq(bills.companyId, ctx.companyId), inArray(billLines.billId, chunk)))
          : kind === 'expense'
            ? await ctx.db
                .select({ id: expenseLines.id, docId: expenseLines.expenseId, accountId: expenseLines.accountId, customerId: expenseLines.customerId, amount: expenseLines.amount, rate: expenses.exchangeRate })
                .from(expenseLines)
                .innerJoin(expenses, eq(expenseLines.expenseId, expenses.id))
                .where(and(eq(expenses.companyId, ctx.companyId), inArray(expenseLines.expenseId, chunk)))
            : await ctx.db
                .select({ id: vendorCreditLines.id, docId: vendorCreditLines.vendorCreditId, accountId: vendorCreditLines.accountId, customerId: vendorCreditLines.customerId, amount: vendorCreditLines.amount, rate: vendorCredits.exchangeRate })
                .from(vendorCreditLines)
                .innerJoin(vendorCredits, eq(vendorCreditLines.vendorCreditId, vendorCredits.id))
                .where(and(eq(vendorCredits.companyId, ctx.companyId), inArray(vendorCreditLines.vendorCreditId, chunk)));
      if (!rows.some((r) => r.customerId)) continue;
      const rateOf = new Map(rows.map((r) => [r.docId, r.rate] as const));
      const home = await homeAmountsByLine(ctx, kind, [...rateOf].map(([id, rate]) => ({ id, rate })));
      const byDocAccount = new Map<string, { customerId: string | null; amount: Decimal; used: boolean }[]>();
      for (const r of rows) {
        const k = `${kind}:${r.docId}|${r.accountId}`;
        const list = byDocAccount.get(k) ?? [];
        list.push({ customerId: r.customerId, amount: (home.get(r.id) ?? Money.of(r.amount)).abs(), used: false });
        byDocAccount.set(k, list);
      }
      for (const [k, candidates] of byDocAccount) {
        if (!candidates.some((c) => c.customerId)) continue;
        for (const l of groups.get(k) ?? []) {
          const amount = l.natural.abs();
          const hit = candidates.find((c) => !c.used && c.amount.equals(amount));
          if (!hit) continue;
          hit.used = true;
          if (hit.customerId) out.set(l.lineId, hit.customerId);
        }
      }
    }
  }
  return out;
}

export interface NameTotal {
  nameType: NameType | null;
  nameId: string | null;
  name: string;
  /** Natural-sign total of the lines (the accounts' own section sign). */
  natural: Decimal;
}

/**
 * Posted totals per QB "Name" over the accounts of `sections` (accrual), summed in SQL — the
 * same names fetchGlLines resolves (a line-level name wins over the entry's document name), but
 * with no line cap: balance summaries on a large company file add up every line, not the first
 * 50,000 of them. One row per (name, document, account) is read, never one per line.
 */
export async function ledgerTotalsByName(
  ctx: ServiceContext,
  meta: Map<string, AccountMeta>,
  f: { sections: SectionKey[]; from?: Date; to?: Date; classId?: string },
): Promise<NameTotal[]> {
  const accountIds = [...meta.values()].filter((a) => f.sections.includes(a.section)).map((a) => a.id);
  if (accountIds.length === 0) return [];
  const conds: SQL[] = [eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted'), inArray(journalEntryLines.accountId, accountIds)];
  if (f.from) conds.push(gte(journalEntries.date, f.from));
  if (f.to) conds.push(lte(journalEntries.date, f.to));
  // A class filter takes in the class's subclasses (QB).
  if (f.classId) conds.push(inArray(journalEntryLines.classId, await classWithSubclasses(ctx, f.classId)));
  const rows = await ctx.db
    .select({
      entityType: journalEntryLines.entityType,
      entityId: journalEntryLines.entityId,
      sourceRef: journalEntries.sourceRef,
      accountId: journalEntryLines.accountId,
      debit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      credit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(...conds))
    .groupBy(journalEntryLines.entityType, journalEntryLines.entityId, journalEntries.sourceRef, journalEntryLines.accountId);

  const lineNamed = rows.filter((r) => r.entityType && r.entityId);
  const docRefs = [...new Set(rows.filter((r) => !(r.entityType && r.entityId) && r.sourceRef).map((r) => r.sourceRef!))];
  const docNames = await resolveEntryNames(ctx, docRefs.map((ref) => ({ id: ref, sourceRef: ref, reference: null })));
  // One ref per distinct name, looked up in slices (resolveEntityNames binds one id per name).
  const nameRefs = [...new Map(lineNamed.map((r) => [`${r.entityType}:${r.entityId}`, { entityType: r.entityType, entityId: r.entityId }])).values()];
  const lineNames = new Map<string, string>();
  for (let i = 0; i < nameRefs.length; i += ID_CHUNK) {
    for (const [k, v] of await resolveEntityNames(ctx, nameRefs.slice(i, i + ID_CHUNK))) lineNames.set(k, v);
  }
  const custFull = lineNamed.some((r) => r.entityType === 'customer') ? await customerNames(ctx) : null;

  const out = new Map<string, NameTotal>();
  for (const r of rows) {
    const a = meta.get(r.accountId);
    if (!a) continue;
    let n: { nameType: NameType | null; nameId: string | null; name: string };
    if (r.entityType && r.entityId) {
      n = {
        nameType: r.entityType as NameType,
        nameId: r.entityId,
        name: (r.entityType === 'customer' ? custFull?.get(r.entityId)?.name : undefined) ?? lineNames.get(`${r.entityType}:${r.entityId}`) ?? '',
      };
    } else {
      const d = r.sourceRef ? docNames.get(r.sourceRef) : undefined;
      n = d ? { nameType: d.nameType, nameId: d.nameId, name: d.name } : { nameType: null, nameId: null, name: '' };
    }
    const key = `${n.nameType ?? ''}:${n.nameId ?? ''}`;
    const cur = out.get(key) ?? { ...n, natural: Money.zero() };
    cur.natural = cur.natural.plus(naturalAmount(a.section, r.debit, r.credit));
    if (!cur.name && n.name) cur.name = n.name;
    out.set(key, cur);
  }
  return [...out.values()];
}

/**
 * Cash-basis detail lines (QB "Report Basis: Cash" on detail reports): the income / expense
 * lines of A/R and A/P documents are replaced by the shares recognized on each settlement date
 * (shown as the Payment / Bill Pmt / Credit Memo / Refund that settled them, with the document's
 * customer or vendor as the Name), and the matching A/R / A/P offsets are added. The result has
 * the same totals per account as the cash-basis summary reports.
 */
async function applyCashBasisToGlLines(
  ctx: ServiceContext,
  meta: Map<string, AccountMeta>,
  f: GlLineFilter,
  lines: GlLine[],
): Promise<GlLine[]> {
  const { adjustments, deferredEntryIds } = await cashBasisLedger(ctx, { to: f.to });
  const plType = (id: string) => {
    const t = meta.get(id)?.type;
    return t === 'revenue' || t === 'expense';
  };
  const kept = lines.filter((l) => !(deferredEntryIds.has(l.entryId) && plType(l.accountId)));
  const ids = f.accountIds ? new Set(f.accountIds) : null;
  // The class and its subclasses, as fetchGlLines reads the posted lines.
  const inClass = await classFilterSet(ctx, f.classId);
  const picked = adjustments.filter((a) => {
    if (!a.control && a.kind === 'defer') return false; // cancels the dropped original line
    if (f.from && a.date < f.from) return false;
    if (f.to && a.date > f.to) return false;
    if (inClass && !(a.classId && inClass.has(a.classId))) return false;
    if (ids && !ids.has(a.accountId)) return false;
    if (f.cleared === 'cleared') return false;
    const amt = a.net.abs();
    if (f.amountMin && amt.lessThan(f.amountMin)) return false;
    if (f.amountMax && amt.greaterThan(f.amountMax)) return false;
    return meta.has(a.accountId);
  });
  if (picked.length === 0) return kept;
  const names = await resolveEntityNames(
    ctx,
    picked.map((a) => ({ entityType: a.doc.nameType, entityId: a.doc.nameId })),
  );
  const custFull = picked.some((a) => a.doc.nameType === 'customer') ? await customerNames(ctx) : null;
  const classIds = [...new Set(picked.map((a) => a.classId).filter((x): x is string => !!x))];
  const classNames = new Map<string, string>();
  if (classIds.length) {
    for (const c of await ctx.db
      .select({ id: classes.id, name: classes.name })
      .from(classes)
      .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, classIds)))) {
      classNames.set(c.id, c.name);
    }
  }
  // Each pair's counter account, for the Split column.
  const ctrlOf = new Map<string, string>();
  for (const a of adjustments) if (a.control) ctrlOf.set(`${a.doc.kind}:${a.doc.id}`, a.accountId);
  const plOf = new Map<string, Set<string>>();
  for (const a of adjustments) {
    if (a.control) continue;
    const k = `${a.doc.kind}:${a.doc.id}`;
    plOf.set(k, (plOf.get(k) ?? new Set()).add(a.accountId));
  }
  const DOC_TYPE: Record<string, TxnTypeKey> = { invoice: 'invoice', credit_memo: 'credit_memo', bill: 'bill', vendor_credit: 'bill_credit' };
  const synthetic: GlLine[] = picked.map((a, i) => {
    const account = meta.get(a.accountId)!;
    const txnType: TxnTypeKey = a.settle?.txnType ?? DOC_TYPE[a.doc.kind] ?? 'other';
    const debit = a.net.greaterThan(0) ? a.net : Money.zero();
    const credit = a.net.lessThan(0) ? a.net.negated() : Money.zero();
    const dk = `${a.doc.kind}:${a.doc.id}`;
    const pls = [...(plOf.get(dk) ?? [])];
    const counter = a.control ? (pls.length === 1 ? pls[0] : '') : (ctrlOf.get(dk) ?? '');
    const split = a.control && pls.length > 1 ? '-SPLIT-' : counter ? (meta.get(counter)?.fullName ?? '') : '';
    const name =
      (a.doc.nameType === 'customer' ? custFull?.get(a.doc.nameId)?.name : undefined) ??
      names.get(`${a.doc.nameType}:${a.doc.nameId}`) ??
      '';
    return {
      lineId: `cash:${i}`,
      entryId: a.settle?.entryId ?? a.doc.entryId ?? '',
      entryNumber: 0,
      date: a.date,
      txnType,
      type: TXN_TYPE_LABELS[txnType],
      num: a.settle?.num ?? a.doc.num ?? '',
      nameType: a.doc.nameType,
      nameId: a.doc.nameId,
      name,
      memo: a.kind === 'defer' ? 'Cash basis: not yet paid' : 'Cash basis: paid share',
      description: '',
      sourceRef: null,
      accountId: a.accountId,
      account,
      classId: a.classId,
      className: a.classId ? (classNames.get(a.classId) ?? '') : '',
      debit,
      credit,
      amount: a.net,
      natural: naturalAmount(account.section, debit, credit),
      cleared: false,
      split,
      cashDoc: { kind: a.doc.kind, id: a.doc.id },
    };
  });
  let extra = await withCashBasisJobs(ctx, picked, synthetic);
  if (f.txnType) extra = extra.filter((l) => l.txnType === f.txnType);
  if (f.memo) {
    const needle = f.memo.toLowerCase();
    extra = extra.filter((l) => l.memo.toLowerCase().includes(needle));
  }
  if (f.entryIds) {
    const set = new Set(f.entryIds);
    extra = extra.filter((l) => set.has(l.entryId));
  }
  return [...kept, ...extra].sort((x, y) => x.date.getTime() - y.date.getTime() || x.entryNumber - y.entryNumber);
}

/**
 * Split `amount` in proportion to `shares` (same order). Every part but the largest share's is
 * rounded to the cent; the largest share takes what is left, so the parts add up exactly and the
 * rounding cents land where they matter least.
 */
export function splitByShares(amount: Decimal, shares: Decimal[]): Decimal[] {
  const total = shares.reduce((s, v) => s.plus(v), Money.zero());
  if (shares.length === 0) return [];
  if (total.isZero()) return shares.map((_, k) => (k === 0 ? amount : Money.zero()));
  let largest = 0;
  shares.forEach((v, k) => {
    if (v.abs().greaterThan(shares[largest].abs())) largest = k;
  });
  const parts = shares.map((v, k) => (k === largest ? Money.zero() : Money.round2(amount.times(v).dividedBy(total))));
  parts[largest] = parts.reduce((rest, p, k) => (k === largest ? rest : rest.minus(p)), amount);
  return parts;
}

/**
 * Carry the Customer:Job of a bill's / vendor credit's document lines onto its cash-basis lines.
 * The cash-basis ledger groups a document's P&L lines by account and class, so each synthetic
 * line is matched to the document lines on its account (and class, when one matches): one job →
 * the line takes it; several jobs → the line is split between them in proportion to their home
 * amounts (cents to the largest share, so the pieces add up exactly). QB keeps a line's
 * Customer:Job on cash-basis reports; Profit & Loss by Job (and its QuickZoom) read it.
 */
async function withCashBasisJobs(
  ctx: ServiceContext,
  picked: Awaited<ReturnType<typeof cashBasisLedger>>['adjustments'],
  synthetic: GlLine[],
): Promise<GlLine[]> {
  const want: Record<'bill' | 'vendor_credit', Set<string>> = { bill: new Set(), vendor_credit: new Set() };
  picked.forEach((a, i) => {
    if (a.control || (a.doc.kind !== 'bill' && a.doc.kind !== 'vendor_credit')) return;
    if (!isPLSection(synthetic[i].account.section)) return;
    want[a.doc.kind].add(a.doc.id);
  });
  if (want.bill.size === 0 && want.vendor_credit.size === 0) return synthetic;
  type DocLine = { accountId: string | null; classId: string | null; customerId: string | null; amount: Decimal };
  const byDoc = new Map<string, DocLine[]>();
  for (const kind of ['bill', 'vendor_credit'] as const) {
    const ids = [...want[kind]];
    for (let i = 0; i < ids.length; i += 2000) {
      const chunk = ids.slice(i, i + 2000);
      const rows =
        kind === 'bill'
          ? await ctx.db
              .select({ id: billLines.id, docId: billLines.billId, accountId: billLines.accountId, classId: billLines.classId, customerId: billLines.customerId, amount: billLines.amount, rate: bills.exchangeRate })
              .from(billLines)
              .innerJoin(bills, eq(billLines.billId, bills.id))
              .where(and(eq(bills.companyId, ctx.companyId), inIds(billLines.billId, chunk)))
          : await ctx.db
              .select({ id: vendorCreditLines.id, docId: vendorCreditLines.vendorCreditId, accountId: vendorCreditLines.accountId, classId: vendorCreditLines.classId, customerId: vendorCreditLines.customerId, amount: vendorCreditLines.amount, rate: vendorCredits.exchangeRate })
              .from(vendorCreditLines)
              .innerJoin(vendorCredits, eq(vendorCreditLines.vendorCreditId, vendorCredits.id))
              .where(and(eq(vendorCredits.companyId, ctx.companyId), inIds(vendorCreditLines.vendorCreditId, chunk)));
      if (!rows.some((r) => r.customerId)) continue;
      const rateOf = new Map(rows.map((r) => [r.docId, r.rate] as const));
      const home = await homeAmountsByLine(ctx, kind, [...rateOf].map(([id, rate]) => ({ id, rate })));
      for (const r of rows) {
        const k = `${kind}:${r.docId}`;
        const list = byDoc.get(k) ?? [];
        list.push({ accountId: r.accountId, classId: r.classId, customerId: r.customerId, amount: (home.get(r.id) ?? Money.of(r.amount)).abs() });
        byDoc.set(k, list);
      }
    }
  }
  if (byDoc.size === 0) return synthetic;
  const out: GlLine[] = [];
  synthetic.forEach((l, i) => {
    const a = picked[i];
    const docLines = a.control ? undefined : byDoc.get(`${a.doc.kind}:${a.doc.id}`);
    if (!docLines || !isPLSection(l.account.section)) {
      out.push(l);
      return;
    }
    const onAccount = docLines.filter((d) => d.accountId === l.accountId);
    const sameClass = onAccount.filter((d) => (d.classId ?? null) === (l.classId ?? null));
    const candidates = sameClass.length ? sameClass : onAccount;
    const shares = new Map<string, Decimal>();
    for (const c of candidates) shares.set(c.customerId ?? '', (shares.get(c.customerId ?? '') ?? Money.zero()).plus(c.amount));
    const jobs = [...shares].filter(([, v]) => !v.isZero());
    if (jobs.length === 0 || (jobs.length === 1 && jobs[0][0] === '')) {
      out.push(l);
      return;
    }
    if (jobs.length === 1) {
      out.push({ ...l, jobId: jobs[0][0] });
      return;
    }
    // Several jobs on one account: split the line by their share (largest share takes the cents).
    jobs.sort((x, y) => y[1].comparedTo(x[1]));
    const parts = splitByShares(l.amount, jobs.map(([, v]) => v));
    jobs.forEach(([job], k) => {
      const part = parts[k];
      const debit = part.greaterThan(0) ? part : Money.zero();
      const credit = part.lessThan(0) ? part.negated() : Money.zero();
      out.push({
        ...l,
        lineId: `${l.lineId}:${k}`,
        jobId: job || null,
        debit,
        credit,
        amount: part,
        natural: naturalAmount(l.account.section, debit, credit),
      });
    });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Detail row layout (sort + subtotal-by + running balance)
// ---------------------------------------------------------------------------

export const DETAIL_COLUMNS: StdColumn[] = [
  { key: 'label', header: '' },
  { key: 'type', header: 'Type' },
  { key: 'date', header: 'Date', type: 'date' },
  { key: 'num', header: 'Num' },
  { key: 'name', header: 'Name' },
  { key: 'memo', header: 'Memo' },
  { key: 'account', header: 'Account' },
  { key: 'class', header: 'Class' },
  { key: 'clr', header: 'Clr' },
  { key: 'split', header: 'Split' },
  { key: 'debit', header: 'Debit', type: 'money' },
  { key: 'credit', header: 'Credit', type: 'money' },
  { key: 'amount', header: 'Amount', type: 'money' },
  { key: 'balance', header: 'Balance', type: 'money' },
];

export type GroupKey = 'none' | 'account' | 'name' | 'type' | 'month' | 'class';

export interface DetailLayoutOptions {
  columns: StdColumn[];
  groupBy: GroupKey;
  sortBy?: ReportParams['sortBy'];
  sortDir?: 'asc' | 'desc';
  /** Use natural-sign amounts (P&L / account reports) instead of debit − credit. */
  natural?: boolean;
  /** Running balance per group; with `opening`, groups start from their opening balance. */
  running?: boolean;
  opening?: Map<string, Decimal>;
  /** Groups with no lines but an opening balance (balance-sheet detail). */
  openingOnlyGroups?: { key: string; label: string; href?: string }[];
  idPrefix?: string;
  /** Show the group header even when there is only one group (default true). */
  headers?: boolean;
  /** Column holding the group label (defaults to the first column). */
  hrefForGroup?: (key: string) => string | undefined;
  /**
   * Total by account: order the account groups by statement section first (this order), then by
   * account number — QB's P&L Detail lists Income, COGS, Expense, Other Income, Other Expense
   * whatever the accounts are numbered (an Other Income account numbered 4950 is not listed
   * between Income and Cost of Goods Sold).
   */
  sectionOrder?: SectionKey[];
  /** Optional line-level reclassification metadata builder (GL & Transaction Detail). */
  reclassifyFor?: (line: GlLine) => ReclassifyRowMeta | undefined;
}

/**
 * Sort key that puts unnamed groups ("(no name)", "Unclassified") after every named group.
 * A "~" sentinel doesn't work: localeCompare orders punctuation before letters.
 */
const blankLast = (s: string | null | undefined) => (s ? `0|${s.toLowerCase()}` : '1|');

/**
 * The payee a detail line is grouped under (QB "Total by Name"): the list name it carries, or a
 * free-text payee by its own text, '' when it has none. Shared by Expenses by Vendor Summary,
 * its Detail and its explanations so every row ties.
 */
export function payeeGroupOf(l: GlLine): { key: string; label: string; sort: string } {
  return groupKeyOf(l, 'name');
}

function groupKeyOf(l: GlLine, g: GroupKey): { key: string; label: string; sort: string } {
  switch (g) {
    case 'account':
      return { key: l.accountId, label: l.account.fullName, sort: `${l.account.code}|${l.account.fullName}` };
    case 'name':
      // A name with no list entry (a check to a free-text payee) is grouped by the name itself:
      // keyed '' they all fell into ONE group labelled with whichever payee came first.
      return { key: l.nameId ?? (l.name ? `payee:${l.name.toLowerCase()}` : ''), label: l.name || '(no name)', sort: blankLast(l.name) };
    case 'type':
      return { key: l.txnType, label: l.type, sort: l.type };
    case 'month': {
      const k = dayStr(l.date).slice(0, 7);
      return { key: k, label: `${MONTHS[Number(k.slice(5, 7)) - 1]} ${k.slice(0, 4)}`, sort: k };
    }
    case 'class':
      return { key: l.classId ?? '', label: l.className || 'Unclassified', sort: blankLast(l.className) };
    default:
      return { key: 'all', label: 'All', sort: '' };
  }
}

function compareLines(a: GlLine, b: GlLine, by: NonNullable<ReportParams['sortBy']>, natural: boolean): number {
  switch (by) {
    case 'num':
      return a.num.localeCompare(b.num, undefined, { numeric: true });
    case 'name':
      return a.name.localeCompare(b.name);
    case 'amount':
      return (natural ? a.natural : a.amount).comparedTo(natural ? b.natural : b.amount);
    case 'account':
      return a.account.code.localeCompare(b.account.code, undefined, { numeric: true });
    case 'type':
      return a.type.localeCompare(b.type);
    case 'memo':
      return a.memo.localeCompare(b.memo);
    default:
      return a.date.getTime() - b.date.getTime() || a.entryNumber - b.entryNumber;
  }
}

/** Cells of one detail line (only the keys present in `columns` are read by the viewer). */
export function lineCells(l: GlLine, amount: Decimal, balance: Decimal | null): Record<string, CellValue> {
  return {
    label: '',
    type: l.type,
    date: dayStr(l.date),
    num: l.num,
    name: l.name,
    memo: l.memo,
    account: l.account.fullName,
    class: l.className,
    clr: l.cleared ? '✓' : '',
    split: l.split,
    debit: l.debit.isZero() ? null : toAmountString(l.debit),
    credit: l.credit.isZero() ? null : toAmountString(l.credit),
    amount: toAmountString(amount),
    balance: balance ? toAmountString(balance) : null,
  };
}

/**
 * Lay out detail lines: sort, group (QB "Total by"), subtotal each group, running balance, and a
 * grand total. Returns rows and the grand totals.
 */
export function layoutDetail(
  lines: GlLine[],
  o: DetailLayoutOptions,
): { rows: StdRow[]; total: { debit: Decimal; credit: Decimal; amount: Decimal } } {
  const natural = !!o.natural;
  const sortBy = o.sortBy ?? 'date';
  const dir = o.sortDir === 'desc' ? -1 : 1;
  const prefix = o.idPrefix ?? 'd';
  const groups = new Map<string, { key: string; label: string; sort: string; lines: GlLine[] }>();
  const rank = (s: SectionKey) => {
    const i = o.sectionOrder!.indexOf(s);
    return String(i < 0 ? o.sectionOrder!.length : i).padStart(3, '0');
  };
  for (const l of lines) {
    const g = groupKeyOf(l, o.groupBy);
    if (o.groupBy === 'account' && o.sectionOrder) g.sort = `${rank(l.account.section)}|${g.sort}`;
    if (!groups.has(g.key)) groups.set(g.key, { ...g, lines: [] });
    groups.get(g.key)!.lines.push(l);
  }
  for (const og of o.openingOnlyGroups ?? []) {
    if (!groups.has(og.key)) groups.set(og.key, { key: og.key, label: og.label, sort: og.label, lines: [] });
  }
  const ordered = [...groups.values()].sort((a, b) => a.sort.localeCompare(b.sort, undefined, { numeric: true }));
  const rows: StdRow[] = [];
  let tDebit = Money.zero();
  let tCredit = Money.zero();
  let tAmount = Money.zero();
  const showHeaders = o.groupBy !== 'none' && o.headers !== false;
  for (const g of ordered) {
    g.lines.sort((a, b) => dir * compareLines(a, b, sortBy, natural) || a.lineId.localeCompare(b.lineId));
    const headerId = `${prefix}:g:${o.groupBy}:${g.key || 'none'}`;
    const depth = showHeaders ? 1 : 0;
    const opening = o.opening?.get(g.key);
    const header: StdRow | null = showHeaders
      ? { id: headerId, depth: 0, kind: 'section', collapseKind: 'group', cells: { label: g.label }, href: o.hrefForGroup?.(g.key) ?? null }
      : null;
    if (header) rows.push(header);
    let bal = opening ?? Money.zero();
    if (opening && o.running) {
      rows.push({
        id: `${headerId}:open`,
        parentId: showHeaders ? headerId : null,
        depth,
        kind: 'data',
        cells: { label: 'Beginning balance', balance: toAmountString(opening) },
      });
    }
    let gDebit = Money.zero();
    let gCredit = Money.zero();
    let gAmount = Money.zero();
    for (const l of g.lines) {
      const amt = natural ? l.natural : l.amount;
      bal = bal.plus(amt);
      gDebit = gDebit.plus(l.debit);
      gCredit = gCredit.plus(l.credit);
      gAmount = gAmount.plus(amt);
      const reclassify = o.reclassifyFor?.(l);
      rows.push({
        id: `${prefix}:l:${l.lineId}`,
        parentId: showHeaders ? headerId : null,
        depth,
        kind: 'data',
        cells: lineCells(l, amt, o.running ? bal : null),
        entryId: l.entryId,
        ...(reclassify ? { reclassify } : {}),
      });
    }
    tDebit = tDebit.plus(gDebit);
    tCredit = tCredit.plus(gCredit);
    tAmount = tAmount.plus(gAmount);
    if (showHeaders) {
      const totalCells: Record<string, CellValue> = {
        label: `Total ${g.label}`,
        debit: toAmountString(gDebit),
        credit: toAmountString(gCredit),
        amount: toAmountString(gAmount),
        balance: o.running ? toAmountString(bal) : null,
      };
      header!.collapsedCells = { ...totalCells, label: g.label };
      rows.push({ id: `${headerId}:total`, depth: 0, kind: 'subtotal', totalOf: headerId, cells: totalCells });
    }
  }
  rows.push({
    id: `${prefix}:grand`,
    depth: 0,
    kind: 'grand',
    cells: {
      label: 'TOTAL',
      debit: toAmountString(tDebit),
      credit: toAmountString(tCredit),
      amount: toAmountString(tAmount),
    },
  });
  return { rows, total: { debit: tDebit, credit: tCredit, amount: tAmount } };
}

/** Pick a subset of the detail columns by key (label first). */
export function detailColumns(keys: string[]): StdColumn[] {
  return keys.map((k) => DETAIL_COLUMNS.find((c) => c.key === k)!).filter(Boolean);
}

/** Query string for a std report link. */
export function stdHref(key: string, params: Record<string, string | undefined | null>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
  const s = qs.toString();
  return `/reports/std/${key}${s ? `?${s}` : ''}`;
}

/** Posted journal entry id per sourceRef (for QuickZoom from document-based reports). */
export async function entryIdsForSourceRefs(ctx: ServiceContext, refs: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const unique = [...new Set(refs.filter(Boolean))];
  for (let i = 0; i < unique.length; i += 2000) {
    const chunk = unique.slice(i, i + 2000);
    const rows = await ctx.db
      .select({ id: journalEntries.id, sourceRef: journalEntries.sourceRef })
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, ctx.companyId),
          eq(journalEntries.status, 'posted'),
          inArray(journalEntries.sourceRef, chunk),
        ),
      );
    for (const r of rows) if (r.sourceRef && !out.has(r.sourceRef)) out.set(r.sourceRef, r.id);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Relative date ranges (QB "Dates" drop-down) — stored by memorized / scheduled reports so they
// always run for the current period.
// ---------------------------------------------------------------------------

export const DATE_MACROS = [
  'today',
  'yesterday',
  'this_week',
  'this_week_to_date',
  'last_week',
  'this_month',
  'this_month_to_date',
  'last_month',
  'last_month_to_date',
  'this_quarter',
  'this_quarter_to_date',
  'last_quarter',
  'last_quarter_to_date',
  'this_year',
  'this_year_to_date',
  'last_year',
  'this_fiscal_year',
  'this_fiscal_year_to_date',
  'last_fiscal_year',
  'last_fiscal_year_to_date',
  'all',
] as const;
export type DateMacro = (typeof DATE_MACROS)[number];

/**
 * Resolve a relative date range to concrete 'YYYY-MM-DD' from / to. "Today" is `today` when it
 * is a 'YYYY-MM-DD' calendar day, else the LOCAL calendar day of the moment `now` (localToday):
 * at 11 pm on Oct 31 in California it is already Nov 1 in UTC, but This Month is still October.
 */
export function resolveDateMacro(macro: DateMacro, now: Date | string, fye?: string | null): { from?: string; to: string } {
  const today = typeof now === 'string' ? now.slice(0, 10) : localToday(now);
  // Calendar arithmetic on the day itself (UTC midnight of it, the stored-date convention).
  now = parseDay(today)!;
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  const day = (yy: number, mm: number, dd: number) => dayStr(new Date(Date.UTC(yy, mm, dd)));
  const q = Math.floor(m / 3);
  switch (macro) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday': {
      const yest = day(y, m, d - 1);
      return { from: yest, to: yest };
    }
    case 'this_week': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow), to: day(y, m, d - dow + 6) };
    }
    case 'this_week_to_date': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow), to: today };
    }
    case 'last_week': {
      const dow = now.getUTCDay();
      return { from: day(y, m, d - dow - 7), to: day(y, m, d - dow - 1) };
    }
    case 'this_month':
      return { from: day(y, m, 1), to: day(y, m + 1, 0) };
    case 'this_month_to_date':
      return { from: day(y, m, 1), to: today };
    case 'last_month':
      return { from: day(y, m - 1, 1), to: day(y, m, 0) };
    case 'last_month_to_date': {
      const lastEnd = new Date(Date.UTC(y, m, 0)).getUTCDate();
      return { from: day(y, m - 1, 1), to: day(y, m - 1, Math.min(d, lastEnd)) };
    }
    case 'this_quarter':
      return { from: day(y, q * 3, 1), to: day(y, q * 3 + 3, 0) };
    case 'this_quarter_to_date':
      return { from: day(y, q * 3, 1), to: today };
    case 'last_quarter':
      return { from: day(y, q * 3 - 3, 1), to: day(y, q * 3, 0) };
    case 'last_quarter_to_date': {
      const qStart = new Date(Date.UTC(y, q * 3, 1));
      const offsetDays = Math.floor((now.getTime() - qStart.getTime()) / 86_400_000);
      const prevStart = new Date(Date.UTC(y, q * 3 - 3, 1));
      const prevEnd = new Date(Date.UTC(y, q * 3, 0));
      const prevTo = new Date(Math.min(prevEnd.getTime(), prevStart.getTime() + offsetDays * 86_400_000));
      return { from: dayStr(prevStart), to: dayStr(prevTo) };
    }
    case 'this_year':
      return { from: day(y, 0, 1), to: day(y, 11, 31) };
    case 'this_year_to_date':
      return { from: day(y, 0, 1), to: today };
    case 'last_year':
      return { from: day(y - 1, 0, 1), to: day(y - 1, 11, 31) };
    case 'this_fiscal_year': {
      const w = fiscalWindowFor(now, fye);
      return { from: dayStr(w.start), to: dayStr(w.end) };
    }
    case 'this_fiscal_year_to_date':
      return { from: dayStr(fiscalWindowFor(now, fye).start), to: today };
    case 'last_fiscal_year': {
      const cur = fiscalWindowFor(now, fye);
      const w = fiscalWindowFor(new Date(cur.start.getTime() - 1), fye);
      return { from: dayStr(w.start), to: dayStr(w.end) };
    }
    case 'last_fiscal_year_to_date': {
      const cur = fiscalWindowFor(now, fye);
      const prev = fiscalWindowFor(new Date(cur.start.getTime() - 1), fye);
      const offsetDays = Math.floor((now.getTime() - cur.start.getTime()) / 86_400_000);
      const prevTo = new Date(Math.min(prev.end.getTime(), prev.start.getTime() + offsetDays * 86_400_000));
      return { from: dayStr(prev.start), to: dayStr(prevTo) };
    }
    default:
      return { to: today };
  }
}
