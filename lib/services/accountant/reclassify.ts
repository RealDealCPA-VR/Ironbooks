/**
 * Reclassify Transactions (QB Accountant Center → Reclassify Transactions) — wave2 accountant, I3.
 *
 * Pick one or all non-control accounts and a date range, select lines, and move them to another
 * account and/or class. Like QuickBooks, the change is made IN PLACE on the posted lines (no
 * extra entries clutter the register), so it runs as a sanctioned ledger rewrite
 * (`allowLedgerRewrite(tx, 'reclassify')`) inside ONE transaction:
 *
 *  - only the line's account / class change — debits and credits never do, so every entry stays
 *    balanced and the trial balance total is unchanged (the deferred DB balance check still runs
 *    at COMMIT for every touched entry, and accounts.balance moves via the ledger triggers);
 *  - every touched entry is audited (old/new account + class per line) → audit trail +
 *    transaction log, PLUS one 'reclassify_batch' batch summary audit row for 1-click Undo;
 *  - closed periods are refused (closing-date password override is honoured and recorded as a
 *    Closing Date Exception);
 *  - control accounts with sub-ledgers (bank, A/R, A/P, credit card, inventory, Undeposited
 *    Funds, sales tax, payroll liabilities, retainage) can be neither source (for account moves)
 *    nor target — those balances are tied to documents and reconciliations;
 *  - the source document's own rows are changed too (invoice, sales receipt, credit memo, bill,
 *    check / expense, bill credit, deposit — reclassifySync.ts matches each posted line to the
 *    rows it was built from, including partial moves), so editing the document later re-posts the
 *    new account / class instead of silently undoing the fix;
 *  - mode='all' (default) is strictly atomic (any ineligible line refuses the whole batch);
 *    mode='skip_ineligible' reclassifies every eligible entry in one transaction and reports
 *    ineligible/locked entries with their exact Entry # and reason;
 *  - undoReclassifyBatch() reverses any un-undone batch losslessly (both ledger lines and exact
 *    source-document rows) and arms a 30-second UndoToast token via undoActions.
 *
 * Class-only changes need no rewrite flag (class is not a guarded ledger column).
 */
import { randomUUID } from 'node:crypto';
import { and, desc, eq, gte, inArray, isNull, lte, ne, sql, type SQL } from 'drizzle-orm';
import {
  accounts,
  auditLogs,
  bankAccounts,
  classes,
  journalEntries,
  journalEntryLines,
  reconciliationItems,
  reconciliations,
  taxAgencies,
  undoActions,
  users,
} from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import { type ServiceContext, ServiceError, inTransaction, notFound, validation, writeAudit } from '../_base';
import { allowLedgerRewrite } from '../posting';
import {
  applyDocumentSync,
  type DocSyncPlan,
  type DocSyncSnapshotRow,
  planDocumentSync,
  preflightLineEligibility,
  restoreDocumentSyncRows,
  snapshotDocSyncPlan,
} from './reclassifySync';
import { assertPeriodOpen, recordClosingDateException, type PeriodCheck } from '../fiscalPeriods';
import { systemAccountIds } from '../accountRoles';
import { resolveEntityNames } from '../journal';
import { resolveEntryNames } from '../reportEngine';

const CONTROL_SUBTYPES = new Set([
  'checking',
  'savings',
  'accounts_receivable',
  'accounts_payable',
  'credit_card',
  'inventory',
]);
const CONTROL_CODES = new Set(['1050', '1200', '1250', '1300', '2000', '2050', '2100', '2200', '2300']);

const UNCATEGORIZED_RE = /uncategorized|ask my accountant|suspense|misc(?:ellaneous)?/i;
const RECLASSIFY_UNDO_WINDOW_MS = 30_000;

/** Accounts that cannot be reclassified from (for account changes) or to (sub-ledger / reconciliation controlled). */
export async function controlAccountIds(ctx: ServiceContext): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ id: accounts.id, code: accounts.code, subtype: accounts.subtype })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const ids = new Set(
    rows.filter((a) => CONTROL_SUBTYPES.has(a.subtype as string) || CONTROL_CODES.has(a.code)).map((a) => a.id),
  );
  // The accounts the roles resolve to (a converted chart's Sales Tax Payable / Payroll Liabilities
  // under other numbers — lib/services/accountRoles.ts) are control accounts too.
  for (const id of (await systemAccountIds(ctx)).values()) ids.add(id);
  const banks = await ctx.db
    .select({ id: bankAccounts.accountId })
    .from(bankAccounts)
    .where(eq(bankAccounts.companyId, ctx.companyId));
  for (const b of banks) ids.add(b.id);
  const ag = await ctx.db
    .select({ id: taxAgencies.liabilityAccountId })
    .from(taxAgencies)
    .where(eq(taxAgencies.companyId, ctx.companyId));
  for (const a of ag) if (a.id) ids.add(a.id);
  return ids;
}

export interface ReclassifyLineRow {
  lineId: string;
  entryId: string;
  entryNumber: number;
  date: string;
  description: string;
  sourceRef: string | null;
  /** Human label of the source document kind ('Invoice', 'Bill', 'Check / Expense', 'Deposit', …). */
  sourceType: string;
  /** Document / check / invoice / bill number (or `#<entryNumber>`). */
  docNum: string;
  /** Resolved Customer / Vendor / Employee / Other Name / Payee. */
  name: string;
  memo: string | null;
  accountId: string;
  accountCode: string;
  accountName: string;
  /** Counter-account label on 2-line entries, or '-SPLIT-' for multi-line entries. */
  split: string;
  debit: string | null;
  credit: string | null;
  classId: string | null;
  className: string | null;
  cleared: 'reconciled' | 'cleared' | null;
  isControl: boolean;
  isReconciled: boolean;
  isClosedFiscalPeriod: boolean;
  isClosingDateLocked: boolean;
  isItemLine: boolean;
  canReclassifyAccount: boolean;
  canReclassifyClass: boolean;
  blockReason: string | null;
  classBlockReason: string | null;
}

const SOURCE_LABELS: Record<string, string> = {
  invoice: 'Invoice',
  salesreceipt: 'Sales Receipt',
  credit_memo: 'Credit Memo',
  bill: 'Bill',
  expense: 'Check / Expense',
  vendor_credit: 'Bill Credit',
  deposit: 'Deposit',
  payment: 'Payment',
  customer: 'Payment',
  paycheck: 'Paycheck',
};

export const RECLASSIFY_SOURCE_TYPES = [
  'Invoice',
  'Sales Receipt',
  'Credit Memo',
  'Bill',
  'Check / Expense',
  'Bill Credit',
  'Deposit',
  'Payment',
  'Paycheck',
  'Journal Entry',
] as const;

export function sourceTypeOf(sourceRef: string | null): string {
  if (!sourceRef) return 'Journal Entry';
  const prefix = sourceRef.split(':')[0];
  return SOURCE_LABELS[prefix] ?? 'Journal Entry';
}

/** SQL condition matching `sourceType` BEFORE `.limit()` so active accounts are not silently truncated. */
function sourceTypeSqlCondition(sourceType: string): SQL | null {
  switch (sourceType) {
    case 'Invoice':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'invoice'`;
    case 'Sales Receipt':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'salesreceipt'`;
    case 'Credit Memo':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'credit_memo'`;
    case 'Bill':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'bill'`;
    case 'Check / Expense':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'expense'`;
    case 'Bill Credit':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'vendor_credit'`;
    case 'Deposit':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'deposit'`;
    case 'Payment':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) IN ('payment', 'customer')`;
    case 'Paycheck':
      return sql`split_part(COALESCE(${journalEntries.sourceRef}, ''), ':', 1) = 'paycheck'`;
    case 'Journal Entry':
      return sql`(${journalEntries.sourceRef} IS NULL OR split_part(${journalEntries.sourceRef}, ':', 1) NOT IN ('invoice','salesreceipt','credit_memo','bill','expense','vendor_credit','deposit','payment','customer','paycheck'))`;
    default:
      return null;
  }
}

export interface ListReclassifyInput {
  /** Single account id, or omit / '__all__' for all non-control accounts, or '__uncategorized__' for uncategorized accounts. */
  accountId?: string | null;
  from?: Date;
  to?: Date;
  sourceType?: string | null;
  /** Class id, or '__none__' for lines with no class (unclassified). */
  classId?: string | null;
  payee?: string | null;
  search?: string | null;
  amountMin?: string | null;
  amountMax?: string | null;
  cleared?: 'any' | 'reconciled' | 'cleared' | 'uncleared' | null;
  onlyEligible?: boolean;
}

export interface ListReclassifyResult {
  lines: ReclassifyLineRow[];
  isControlAccount: boolean;
  truncated: boolean;
  controlAccountIds: string[];
  closingDate: string | null;
}

const LIST_CAP = 2000;

/** Lines posted to `accountId` (or all non-control accounts) in the date range with rich metadata & pre-flight eligibility. */
export async function listReclassifyLines(
  ctx: ServiceContext,
  input: ListReclassifyInput,
): Promise<ListReclassifyResult> {
  const control = await controlAccountIds(ctx);
  const allAccounts = await ctx.db
    .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type, isActive: accounts.isActive })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));
  const accountById = new Map(allAccounts.map((a) => [a.id, a]));

  const singleAccountId =
    input.accountId && input.accountId !== '__all__' && input.accountId !== '__uncategorized__' ? input.accountId : null;
  if (singleAccountId && !accountById.has(singleAccountId)) throw notFound('Account');

  const conds: SQL[] = [
    eq(journalEntries.companyId, ctx.companyId),
    eq(journalEntries.status, 'posted'),
  ];

  if (singleAccountId) {
    conds.push(eq(journalEntryLines.accountId, singleAccountId));
  } else if (input.accountId === '__uncategorized__') {
    const uncatIds = allAccounts.filter((a) => !control.has(a.id) && UNCATEGORIZED_RE.test(a.name)).map((a) => a.id);
    if (uncatIds.length === 0) {
      return { lines: [], isControlAccount: false, truncated: false, controlAccountIds: [...control], closingDate: null };
    }
    conds.push(inArray(journalEntryLines.accountId, uncatIds));
  } else {
    const nonControlIds = allAccounts.filter((a) => !control.has(a.id)).map((a) => a.id);
    if (nonControlIds.length === 0) {
      return { lines: [], isControlAccount: false, truncated: false, controlAccountIds: [...control], closingDate: null };
    }
    conds.push(inArray(journalEntryLines.accountId, nonControlIds));
  }

  if (input.from) conds.push(gte(journalEntries.date, input.from));
  if (input.to) conds.push(lte(journalEntries.date, input.to));
  if (input.sourceType) {
    const stCond = sourceTypeSqlCondition(input.sourceType);
    if (stCond) conds.push(stCond);
  }
  if (input.classId === '__none__') {
    conds.push(isNull(journalEntryLines.classId));
  } else if (input.classId) {
    conds.push(eq(journalEntryLines.classId, input.classId));
  }
  const lineAmt = sql`GREATEST(COALESCE(${journalEntryLines.debit}, 0), COALESCE(${journalEntryLines.credit}, 0))`;
  if (input.amountMin && !Number.isNaN(Number(input.amountMin))) {
    conds.push(sql`${lineAmt} >= ${input.amountMin}::numeric`);
  }
  if (input.amountMax && !Number.isNaN(Number(input.amountMax))) {
    conds.push(sql`${lineAmt} <= ${input.amountMax}::numeric`);
  }

  // Push SQL filters BEFORE the cap (+1 probe so truncated is accurate).
  const hasPostFilter = Boolean(input.payee?.trim() || input.search?.trim() || (input.cleared && input.cleared !== 'any') || input.onlyEligible);
  const fetchLimit = hasPostFilter ? 5001 : LIST_CAP + 1;

  const rawRows = await ctx.db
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
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      classId: journalEntryLines.classId,
      className: classes.name,
      entityType: journalEntryLines.entityType,
      entityId: journalEntryLines.entityId,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .leftJoin(classes, eq(journalEntryLines.classId, classes.id))
    .where(and(...conds))
    .orderBy(journalEntries.date, journalEntries.entryNumber)
    .limit(fetchLimit);

  let truncated = rawRows.length >= fetchLimit;
  const rows = truncated ? rawRows.slice(0, fetchLimit - 1) : rawRows;

  // Batch enrich: entry names/doc numbers, line entity names, split accounts, reconciled status, preflight eligibility.
  const distinctEntries = [...new Map(rows.map((r) => [r.entryId, { id: r.entryId, sourceRef: r.sourceRef, reference: r.reference }])).values()];
  const entryIds = distinctEntries.map((e) => e.id);
  const lineIds = rows.map((r) => r.lineId);

  const [entryNames, entityNames, clearedMap, splitMap] = await Promise.all([
    distinctEntries.length ? resolveEntryNames(ctx, distinctEntries) : Promise.resolve(new Map()),
    rows.some((r) => r.entityType && r.entityId)
      ? resolveEntityNames(
          ctx,
          rows.filter((r) => r.entityType && r.entityId).map((r) => ({ entityType: r.entityType!, entityId: r.entityId! })),
        )
      : Promise.resolve(new Map<string, string>()),
    (async () => {
      const m = new Map<string, 'reconciled' | 'cleared'>();
      for (let i = 0; i < lineIds.length; i += 500) {
        const chunk = lineIds.slice(i, i + 500);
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
    (async () => {
      // entryId -> list of { lineId, accountId, label }
      const byEntry = new Map<string, Array<{ lineId: string; accountId: string; label: string }>>();
      for (let i = 0; i < entryIds.length; i += 500) {
        const chunk = entryIds.slice(i, i + 500);
        const otherLines = await ctx.db
          .select({ entryId: journalEntryLines.journalEntryId, lineId: journalEntryLines.id, accountId: journalEntryLines.accountId })
          .from(journalEntryLines)
          .where(inArray(journalEntryLines.journalEntryId, chunk));
        for (const ol of otherLines) {
          const a = accountById.get(ol.accountId);
          const label = a ? (a.code ? `${a.code} · ${a.name}` : a.name) : '';
          const arr = byEntry.get(ol.entryId) ?? [];
          arr.push({ lineId: ol.lineId, accountId: ol.accountId, label });
          byEntry.set(ol.entryId, arr);
        }
      }
      return byEntry;
    })(),
  ]);

  const { eligibility, closingDate } = await preflightLineEligibility(
    ctx,
    rows.map((r) => ({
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
  );

  let lines: ReclassifyLineRow[] = rows.map((r) => {
    const a = accountById.get(r.accountId);
    const resolved = entryNames.get(r.entryId);
    const lineEntityName = r.entityType && r.entityId ? entityNames.get(`${r.entityType}:${r.entityId}`) : null;
    const name = lineEntityName || resolved?.name || '';
    const docNum = resolved?.num || r.reference || `#${r.entryNumber}`;

    const entryPeers = (splitMap.get(r.entryId) ?? []).filter((p) => p.lineId !== r.lineId);
    const distinctOtherAccts = new Map<string, string>();
    for (const p of entryPeers) {
      if (p.accountId !== r.accountId || entryPeers.length === 1) distinctOtherAccts.set(p.accountId, p.label);
    }
    const split =
      distinctOtherAccts.size === 0
        ? ''
        : distinctOtherAccts.size === 1
          ? [...distinctOtherAccts.values()][0]
          : '-SPLIT-';

    const el = eligibility.get(r.lineId)!;
    const cleared = clearedMap.get(r.lineId) ?? null;

    return {
      lineId: r.lineId,
      entryId: r.entryId,
      entryNumber: r.entryNumber,
      date: r.date.toISOString(),
      description: r.description,
      sourceRef: r.sourceRef,
      sourceType: sourceTypeOf(r.sourceRef),
      docNum,
      name,
      memo: r.memo,
      accountId: r.accountId,
      accountCode: a?.code ?? '',
      accountName: a?.name ?? '',
      split,
      debit: r.debit,
      credit: r.credit,
      classId: r.classId,
      className: r.className ?? null,
      cleared,
      isControl: el.isControl,
      isReconciled: el.isReconciled,
      isClosedFiscalPeriod: el.isClosedFiscalPeriod,
      isClosingDateLocked: el.isClosingDateLocked,
      isItemLine: el.isItemLine,
      canReclassifyAccount: el.canAccount,
      canReclassifyClass: el.canClass,
      blockReason: el.blockReason,
      classBlockReason: el.classBlockReason,
    };
  });

  if (input.payee?.trim()) {
    const pq = input.payee.trim().toLowerCase();
    lines = lines.filter((l) => l.name.toLowerCase().includes(pq) || l.description.toLowerCase().includes(pq));
  }
  if (input.search?.trim()) {
    const q = input.search.trim().toLowerCase();
    lines = lines.filter(
      (l) =>
        l.description.toLowerCase().includes(q) ||
        l.name.toLowerCase().includes(q) ||
        l.docNum.toLowerCase().includes(q) ||
        (l.memo ?? '').toLowerCase().includes(q) ||
        l.sourceType.toLowerCase().includes(q) ||
        l.accountName.toLowerCase().includes(q) ||
        l.accountCode.toLowerCase().includes(q) ||
        l.split.toLowerCase().includes(q) ||
        String(l.entryNumber).includes(q) ||
        (l.className ?? '').toLowerCase().includes(q),
    );
  }
  if (input.cleared === 'reconciled') lines = lines.filter((l) => l.cleared === 'reconciled');
  else if (input.cleared === 'cleared') lines = lines.filter((l) => l.cleared === 'reconciled' || l.cleared === 'cleared');
  else if (input.cleared === 'uncleared') lines = lines.filter((l) => !l.cleared);

  if (input.onlyEligible) lines = lines.filter((l) => l.canReclassifyAccount);

  if (lines.length > LIST_CAP) {
    lines = lines.slice(0, LIST_CAP);
    truncated = true;
  }

  return {
    lines,
    isControlAccount: singleAccountId ? control.has(singleAccountId) : false,
    truncated,
    controlAccountIds: [...control],
    closingDate,
  };
}

// ---------------------------------------------------------------------------
// Two-pane account summary (left sidebar of /accountant/reclassify)
// ---------------------------------------------------------------------------

export interface ReclassifyAccountSummary {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  isActive: boolean;
  isControl: boolean;
  isUncategorized: boolean;
  balance: string;
  periodDebit: string;
  periodCredit: string;
  periodNet: string;
  lineCount: number;
  unclassifiedCount: number;
}

export async function listReclassifyAccounts(
  ctx: ServiceContext,
  input: { from?: Date; to?: Date } = {},
): Promise<{ accounts: ReclassifyAccountSummary[]; controlAccountIds: string[]; totalNonControlLines: number; totalUnclassifiedLines: number }> {
  const control = await controlAccountIds(ctx);
  const allAccounts = await ctx.db
    .select({
      id: accounts.id,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      subtype: accounts.subtype,
      balance: accounts.balance,
      isActive: accounts.isActive,
    })
    .from(accounts)
    .where(eq(accounts.companyId, ctx.companyId));

  const conds: SQL[] = [eq(journalEntries.companyId, ctx.companyId), eq(journalEntries.status, 'posted')];
  if (input.from) conds.push(gte(journalEntries.date, input.from));
  if (input.to) conds.push(lte(journalEntries.date, input.to));

  const agg = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      lineCount: sql<number>`COUNT(*)::int`,
      unclassifiedCount: sql<number>`COUNT(*) FILTER (WHERE ${journalEntryLines.classId} IS NULL)::int`,
      debit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      credit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(...conds))
    .groupBy(journalEntryLines.accountId);

  const byAcct = new Map(agg.map((r) => [r.accountId, r]));

  let totalNonControlLines = 0;
  let totalUnclassifiedLines = 0;

  const list: ReclassifyAccountSummary[] = allAccounts
    .filter((a) => a.isActive || (byAcct.get(a.id)?.lineCount ?? 0) > 0)
    .map((a) => {
      const stats = byAcct.get(a.id);
      const isControl = control.has(a.id);
      const debit = Money.of(stats?.debit ?? 0);
      const credit = Money.of(stats?.credit ?? 0);
      const debitNormal = a.type === 'asset' || a.type === 'expense';
      const periodNet = debitNormal ? debit.minus(credit) : credit.minus(debit);
      const lineCount = Number(stats?.lineCount ?? 0);
      const unclassifiedCount = Number(stats?.unclassifiedCount ?? 0);
      if (!isControl) {
        totalNonControlLines += lineCount;
        totalUnclassifiedLines += unclassifiedCount;
      }
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        type: String(a.type),
        subtype: String(a.subtype),
        isActive: a.isActive,
        isControl,
        isUncategorized: !isControl && UNCATEGORIZED_RE.test(a.name),
        balance: toAmountString(a.balance),
        periodDebit: toAmountString(debit),
        periodCredit: toAmountString(credit),
        periodNet: toAmountString(periodNet),
        lineCount,
        unclassifiedCount,
      };
    })
    .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }) || a.name.localeCompare(b.name));

  return { accounts: list, controlAccountIds: [...control], totalNonControlLines, totalUnclassifiedLines };
}

// ---------------------------------------------------------------------------
// Execute / Dry-run Reclassification
// ---------------------------------------------------------------------------

export interface ReclassifyInput {
  lineIds: string[];
  /** New account (omit to keep). */
  newAccountId?: string | null;
  /** New class: a class id, null to clear, undefined to keep. */
  newClassId?: string | null;
  /** 'all' (default, atomic) or 'skip_ineligible' (reclassify eligible entries and report skipped). */
  mode?: 'all' | 'skip_ineligible';
  /** Preview impact and skipped rows without writing. */
  dryRun?: boolean;
}

export interface ReclassifySkippedItem {
  lineId: string;
  entryId: string;
  entryNumber: number;
  reason: string;
  code: string;
}

export interface ReclassifyUndoToken {
  token: string;
  label: string;
  kind: 'update';
  expiresAt: string;
  message: string;
}

export interface ReclassifyResult {
  batchId: string | null;
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated: number;
  skipped: ReclassifySkippedItem[];
  impact: { debit: string; credit: string; net: string };
  undo?: ReclassifyUndoToken;
}

interface BatchSnapshotItem {
  lineId: string;
  entryId: string;
  entryNumber: number;
  accountId: string;
  classId: string | null;
  debit: string | null;
  credit: string | null;
}

interface BatchAuditOldValues {
  items: BatchSnapshotItem[];
  docRows?: DocSyncSnapshotRow[];
}

interface BatchAuditNewValues {
  batchId: string;
  changeAccount: boolean;
  changeClass: boolean;
  newAccountId: string | null;
  newClassId: string | null | undefined;
  targetAccountLabel: string | null;
  targetClassLabel: string | null;
  sourceAccounts: string[];
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated: number;
  totalDebit: string;
  totalCredit: string;
}

export async function reclassifyLines(ctx: ServiceContext, input: ReclassifyInput): Promise<ReclassifyResult> {
  const lineIds = [...new Set(input.lineIds ?? [])];
  if (lineIds.length === 0) throw validation('Select at least one line to reclassify.');
  if (lineIds.length > 2000) throw validation('Reclassify at most 2,000 lines at a time.');
  const changeAccount = Boolean(input.newAccountId);
  const changeClass = input.newClassId !== undefined;
  if (!changeAccount && !changeClass) throw validation('Choose a new account and/or a new class.');
  const mode = input.mode ?? 'all';
  const dryRun = Boolean(input.dryRun);

  const control = await controlAccountIds(ctx);
  let targetAccountLabel: string | null = null;
  if (changeAccount) {
    const [target] = await ctx.db
      .select({ id: accounts.id, code: accounts.code, name: accounts.name, isActive: accounts.isActive })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, input.newAccountId!)));
    if (!target) throw notFound('New account');
    if (!target.isActive) throw validation('The new account is inactive.');
    if (control.has(target.id)) {
      throw validation(
        'That account is tied to a sub-ledger (bank, receivables, payables, credit card, inventory, sales tax or payroll) and cannot be a reclassify target.',
      );
    }
    targetAccountLabel = target.code ? `${target.code} · ${target.name}` : target.name;
  }

  let targetClassLabel: string | null = null;
  if (changeClass && input.newClassId) {
    const [cls] = await ctx.db
      .select({ id: classes.id, name: classes.name })
      .from(classes)
      .where(and(eq(classes.companyId, ctx.companyId), eq(classes.id, input.newClassId)));
    if (!cls) throw notFound('Class');
    targetClassLabel = cls.name;
  } else if (changeClass && input.newClassId === null) {
    targetClassLabel = '(No class)';
  }

  const runWork = async (tx: ServiceContext): Promise<ReclassifyResult> => {
    const lines = await tx.db
      .select({
        id: journalEntryLines.id,
        accountId: journalEntryLines.accountId,
        classId: journalEntryLines.classId,
        debit: journalEntryLines.debit,
        credit: journalEntryLines.credit,
        entryId: journalEntries.id,
        status: journalEntries.status,
        date: journalEntries.date,
        entryNumber: journalEntries.entryNumber,
        description: journalEntries.description,
        sourceRef: journalEntries.sourceRef,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
      .where(and(eq(journalEntries.companyId, tx.companyId), inArray(journalEntryLines.id, lineIds)));
    if (lines.length !== lineIds.length) throw notFound('One or more selected lines');

    // Batch lookup reconciled line IDs (so errors always name exact Entry #N).
    const reconciledLineIds = new Set<string>();
    if (changeAccount) {
      for (let i = 0; i < lineIds.length; i += 500) {
        const clearedRows = await tx.db
          .select({ lineId: reconciliationItems.journalEntryLineId })
          .from(reconciliationItems)
          .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
          .where(
            and(
              inArray(reconciliationItems.journalEntryLineId, lineIds.slice(i, i + 500)),
              eq(reconciliationItems.isCleared, true),
              eq(reconciliations.status, 'completed'),
            ),
          );
        for (const r of clearedRows) reconciledLineIds.add(r.lineId);
      }
    }

    // Group by entry and evaluate invariants + document sync plan per entry.
    const byEntry = new Map<string, typeof lines>();
    for (const l of lines) byEntry.set(l.entryId, [...(byEntry.get(l.entryId) ?? []), l]);

    const eligibleByEntry = new Map<string, typeof lines>();
    const checks = new Map<string, PeriodCheck>();
    const plans: DocSyncPlan[] = [];
    const skipped: ReclassifySkippedItem[] = [];
    let firstPeriodClosedErr: ServiceError | null = null;

    for (const [entryId, ls] of byEntry) {
      const failEntry = (err: ServiceError) => {
        if (mode === 'all') throw err;
        if (err.code === 'PERIOD_CLOSED' && !firstPeriodClosedErr) firstPeriodClosedErr = err;
        for (const l of ls) {
          skipped.push({
            lineId: l.id,
            entryId: l.entryId,
            entryNumber: l.entryNumber,
            reason: err.message,
            code: err.code,
          });
        }
      };

      const first = ls[0];
      if (first.status !== 'posted') {
        failEntry(new ServiceError('CONFLICT', `Entry #${first.entryNumber} is not posted (void or draft) and cannot be reclassified.`));
        continue;
      }

      if (changeAccount) {
        const ctrlLine = ls.find((l) => control.has(l.accountId));
        if (ctrlLine) {
          failEntry(
            validation(
              `Entry #${ctrlLine.entryNumber}: lines on bank, receivable, payable, credit card, inventory, sales tax or payroll accounts cannot be reclassified.`,
            ),
          );
          continue;
        }
        const recLine = ls.find((l) => reconciledLineIds.has(l.id));
        if (recLine) {
          failEntry(
            new ServiceError(
              'CONFLICT',
              `Entry #${recLine.entryNumber}: a selected line was cleared in a completed reconciliation and cannot be moved.`,
            ),
          );
          continue;
        }
      }

      // Skip no-op lines in skip_ineligible mode? No — let explicit same-account/same-class no-ops proceed or check.
      let periodCheck: PeriodCheck;
      try {
        periodCheck = await assertPeriodOpen(tx, first.date, { movable: false });
      } catch (err) {
        if (err instanceof ServiceError) {
          failEntry(err);
          continue;
        }
        throw err;
      }

      let plan: DocSyncPlan | null = null;
      try {
        plan = await planDocumentSync(tx, ls, { account: changeAccount, class: changeClass });
      } catch (err) {
        if (err instanceof ServiceError) {
          failEntry(err);
          continue;
        }
        throw err;
      }

      eligibleByEntry.set(entryId, ls);
      checks.set(entryId, periodCheck);
      if (plan) plans.push(plan);
    }

    const eligibleLines = [...eligibleByEntry.values()].flat();
    let totalDebit = Money.zero();
    let totalCredit = Money.zero();
    for (const l of eligibleLines) {
      if (l.debit) totalDebit = totalDebit.plus(Money.of(l.debit));
      if (l.credit) totalCredit = totalCredit.plus(Money.of(l.credit));
    }
    const impact = {
      debit: toAmountString(totalDebit),
      credit: toAmountString(totalCredit),
      net: toAmountString(totalDebit.minus(totalCredit)),
    };

    if (dryRun) {
      return {
        batchId: null,
        linesChanged: eligibleLines.length,
        entriesChanged: eligibleByEntry.size,
        documentsUpdated: plans.length,
        skipped,
        impact,
      };
    }

    if (eligibleLines.length === 0) {
      // If everything was blocked ONLY by the closing date, re-throw PERIOD_CLOSED so lib/client.ts
      // pops the closing-date password prompt automatically.
      if (firstPeriodClosedErr && skipped.every((s) => s.code === 'PERIOD_CLOSED')) {
        throw firstPeriodClosedErr;
      }
      return {
        batchId: null,
        linesChanged: 0,
        entriesChanged: 0,
        documentsUpdated: 0,
        skipped,
        impact,
      };
    }

    const batchId = randomUUID();
    const eligibleLineIds = eligibleLines.map((l) => l.id);

    // Collect source account labels for human-readable batch history & undo toast.
    const srcAcctIds = [...new Set(eligibleLines.map((l) => l.accountId))];
    const srcAccts = srcAcctIds.length
      ? await tx.db
          .select({ id: accounts.id, code: accounts.code, name: accounts.name })
          .from(accounts)
          .where(inArray(accounts.id, srcAcctIds))
      : [];
    const sourceAccounts = srcAccts.map((a) => (a.code ? `${a.code} · ${a.name}` : a.name));

    const docRowsSnapshot: DocSyncSnapshotRow[] = [];
    for (const plan of plans) {
      docRowsSnapshot.push(
        ...snapshotDocSyncPlan(plan, {
          account: changeAccount,
          accountId: input.newAccountId ?? undefined,
          class: changeClass,
          classId: input.newClassId ?? null,
        }),
      );
    }

    if (changeAccount) await allowLedgerRewrite(tx, 'reclassify');

    const set: Partial<{ accountId: string; classId: string | null }> = {};
    if (changeAccount) set.accountId = input.newAccountId!;
    if (changeClass) set.classId = input.newClassId ?? null;
    await tx.db.update(journalEntryLines).set(set).where(inArray(journalEntryLines.id, eligibleLineIds));
    await tx.db
      .update(journalEntries)
      .set({ updatedAt: new Date() })
      .where(inArray(journalEntries.id, [...eligibleByEntry.keys()]));

    let documentsUpdated = 0;
    for (const plan of plans) {
      const n = await applyDocumentSync(tx, plan, {
        account: changeAccount,
        accountId: input.newAccountId ?? undefined,
        class: changeClass,
        classId: input.newClassId ?? null,
      });
      if (n > 0) documentsUpdated += 1;
    }

    for (const [entryId, ls] of eligibleByEntry) {
      await writeAudit(tx, {
        action: 'update',
        entityType: 'journal_entry',
        entityId: entryId,
        oldValues: {
          reclassify: ls.map((l) => ({ lineId: l.id, accountId: l.accountId, classId: l.classId })),
        },
        newValues: {
          reclassify: ls.map((l) => ({
            lineId: l.id,
            accountId: changeAccount ? input.newAccountId : l.accountId,
            classId: changeClass ? (input.newClassId ?? null) : l.classId,
            debit: l.debit ? toAmountString(l.debit) : null,
            credit: l.credit ? toAmountString(l.credit) : null,
          })),
          entryNumber: ls[0].entryNumber,
          batchId,
        },
      });
      await recordClosingDateException(tx, checks.get(entryId)!, {
        entryId,
        operation: 'reclassify',
        transactionDate: ls[0].date,
        entryNumber: ls[0].entryNumber,
        description: ls[0].description,
        sourceRef: ls[0].sourceRef,
      });
    }

    // Batch summary audit record (enables 1-click Undo / rollback history).
    const oldBatch: BatchAuditOldValues = {
      items: eligibleLines.map((l) => ({
        lineId: l.id,
        entryId: l.entryId,
        entryNumber: l.entryNumber,
        accountId: l.accountId,
        classId: l.classId,
        debit: l.debit ? toAmountString(l.debit) : null,
        credit: l.credit ? toAmountString(l.credit) : null,
      })),
      docRows: docRowsSnapshot,
    };
    const newBatch: BatchAuditNewValues = {
      batchId,
      changeAccount,
      changeClass,
      newAccountId: changeAccount ? input.newAccountId! : null,
      newClassId: changeClass ? (input.newClassId ?? null) : undefined,
      targetAccountLabel,
      targetClassLabel,
      sourceAccounts,
      linesChanged: eligibleLines.length,
      entriesChanged: eligibleByEntry.size,
      documentsUpdated,
      totalDebit: impact.debit,
      totalCredit: impact.credit,
    };
    await writeAudit(tx, {
      action: 'update',
      entityType: 'reclassify_batch',
      entityId: batchId,
      oldValues: oldBatch as unknown as Record<string, unknown>,
      newValues: newBatch as unknown as Record<string, unknown>,
    });

    // Arm 30-second UndoToast token when a user is signed in.
    let undo: ReclassifyUndoToken | undefined;
    if (tx.userId) {
      const now = new Date();
      const expiresAt = new Date(now.getTime() + RECLASSIFY_UNDO_WINDOW_MS);
      const destParts = [
        targetAccountLabel ? `to ${targetAccountLabel}` : '',
        targetClassLabel ? `class ${targetClassLabel}` : '',
      ].filter(Boolean);
      const label = `${eligibleLines.length} line${eligibleLines.length === 1 ? '' : 's'} ${destParts.join(' · ')}`.trim();
      const message = `Reclassified ${label}.`;
      const [tok] = await tx.db
        .insert(undoActions)
        .values({
          companyId: tx.companyId,
          userId: tx.userId,
          entityType: 'reclassify_batch',
          entityId: batchId,
          kind: 'update',
          status: 'armed',
          label,
          snapshot: { batchId },
          armedAt: now,
          expiresAt,
        })
        .returning({ id: undoActions.id });
      undo = {
        token: tok.id,
        label,
        kind: 'update',
        expiresAt: expiresAt.toISOString(),
        message,
      };
    }

    return {
      batchId,
      linesChanged: eligibleLines.length,
      entriesChanged: eligibleByEntry.size,
      documentsUpdated,
      skipped,
      impact,
      ...(undo ? { undo } : {}),
    };
  };

  if (dryRun) {
    return runWork(ctx);
  }
  return inTransaction(ctx, runWork);
}

// ---------------------------------------------------------------------------
// Batch History & 1-Click Undo / Rollback
// ---------------------------------------------------------------------------

export interface ReclassifyHistoryItem {
  batchId: string;
  createdAt: string;
  userName: string | null;
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated: number;
  sourceAccounts: string[];
  targetAccountLabel: string | null;
  targetClassLabel: string | null;
  totalDebit: string;
  totalCredit: string;
  undone: boolean;
  undoneAt: string | null;
}

export async function listReclassifyHistory(ctx: ServiceContext, limit = 25): Promise<{ batches: ReclassifyHistoryItem[] }> {
  const cap = Math.max(1, Math.min(limit, 100));
  const rows = await ctx.db
    .select({
      entityId: auditLogs.entityId,
      createdAt: auditLogs.createdAt,
      newValues: auditLogs.newValues,
      userName: users.name,
      userEmail: users.email,
    })
    .from(auditLogs)
    .leftJoin(users, eq(auditLogs.userId, users.id))
    .where(and(eq(auditLogs.companyId, ctx.companyId), eq(auditLogs.entityType, 'reclassify_batch')))
    .orderBy(desc(auditLogs.createdAt))
    .limit(cap);

  if (rows.length === 0) return { batches: [] };

  const batchIds = rows.map((r) => r.entityId);
  const undoneRows = await ctx.db
    .select({ entityId: auditLogs.entityId, createdAt: auditLogs.createdAt })
    .from(auditLogs)
    .where(
      and(
        eq(auditLogs.companyId, ctx.companyId),
        eq(auditLogs.entityType, 'reclassify_batch_undo'),
        inArray(auditLogs.entityId, batchIds),
      ),
    );
  const undoneByBatch = new Map(undoneRows.map((u) => [u.entityId, u.createdAt.toISOString()]));

  const batches: ReclassifyHistoryItem[] = rows.map((r) => {
    const nv = (r.newValues ?? {}) as Partial<BatchAuditNewValues>;
    const undoneAt = undoneByBatch.get(r.entityId) ?? null;
    return {
      batchId: r.entityId,
      createdAt: r.createdAt.toISOString(),
      userName: r.userName || r.userEmail || null,
      linesChanged: Number(nv.linesChanged ?? 0),
      entriesChanged: Number(nv.entriesChanged ?? 0),
      documentsUpdated: Number(nv.documentsUpdated ?? 0),
      sourceAccounts: Array.isArray(nv.sourceAccounts) ? nv.sourceAccounts : [],
      targetAccountLabel: nv.targetAccountLabel ?? null,
      targetClassLabel: nv.targetClassLabel ?? null,
      totalDebit: nv.totalDebit ?? '0.00',
      totalCredit: nv.totalCredit ?? '0.00',
      undone: undoneAt !== null,
      undoneAt,
    };
  });
  return { batches };
}

export interface ReclassifyUndoResult {
  batchId: string;
  linesRestored: number;
  entriesRestored: number;
  documentsUpdated: number;
  message: string;
}

/**
 * Reverse a reclassification batch inside an active DB transaction (called directly by
 * undoReclassifyBatch and by lib/services/undo.ts performUndo).
 */
export async function undoReclassifyBatchInTx(tx: ServiceContext, batchId: string): Promise<ReclassifyUndoResult> {
  const [batchLog] = await tx.db
    .select()
    .from(auditLogs)
    .where(and(eq(auditLogs.companyId, tx.companyId), eq(auditLogs.entityType, 'reclassify_batch'), eq(auditLogs.entityId, batchId)))
    .limit(1);
  if (!batchLog) throw notFound('Reclassification batch');

  const [alreadyUndone] = await tx.db
    .select({ id: auditLogs.id })
    .from(auditLogs)
    .where(and(eq(auditLogs.companyId, tx.companyId), eq(auditLogs.entityType, 'reclassify_batch_undo'), eq(auditLogs.entityId, batchId)))
    .limit(1);
  if (alreadyUndone) throw new ServiceError('CONFLICT', 'This reclassification batch was already undone.');

  const oldBatch = (batchLog.oldValues ?? {}) as Partial<BatchAuditOldValues>;
  const newBatch = (batchLog.newValues ?? {}) as Partial<BatchAuditNewValues>;
  const items = Array.isArray(oldBatch.items) ? oldBatch.items : [];
  if (items.length === 0) throw new ServiceError('CONFLICT', 'This reclassification batch has no lines to restore.');

  const changeAccount = Boolean(newBatch.changeAccount);
  const changeClass = Boolean(newBatch.changeClass);
  const lineIds = items.map((i) => i.lineId);

  // Load current lines and verify nothing was voided, deleted, moved again, or reconciled since.
  const current = await tx.db
    .select({
      id: journalEntryLines.id,
      accountId: journalEntryLines.accountId,
      classId: journalEntryLines.classId,
      debit: journalEntryLines.debit,
      credit: journalEntryLines.credit,
      entryId: journalEntries.id,
      status: journalEntries.status,
      date: journalEntries.date,
      entryNumber: journalEntries.entryNumber,
      description: journalEntries.description,
      sourceRef: journalEntries.sourceRef,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .where(and(eq(journalEntries.companyId, tx.companyId), inArray(journalEntryLines.id, lineIds)));

  if (current.length !== items.length) {
    throw new ServiceError('CONFLICT', 'Cannot undo: one or more reclassified lines no longer exist.');
  }
  const curById = new Map(current.map((c) => [c.id, c]));

  for (const item of items) {
    const c = curById.get(item.lineId)!;
    if (c.status !== 'posted') {
      throw new ServiceError('CONFLICT', `Cannot undo: Entry #${c.entryNumber} is no longer posted (it was voided or modified).`);
    }
    if (changeAccount && newBatch.newAccountId && c.accountId !== newBatch.newAccountId) {
      throw new ServiceError(
        'CONFLICT',
        `Cannot undo: Entry #${c.entryNumber} was moved to a different account after this batch. Reclassify it manually instead.`,
      );
    }
    if (changeClass && (c.classId ?? null) !== (newBatch.newClassId ?? null)) {
      throw new ServiceError(
        'CONFLICT',
        `Cannot undo: Entry #${c.entryNumber}'s class was changed again after this batch. Reclassify it manually instead.`,
      );
    }
  }

  if (changeAccount) {
    const [cleared] = await tx.db
      .select({ lineId: reconciliationItems.journalEntryLineId })
      .from(reconciliationItems)
      .innerJoin(reconciliations, eq(reconciliationItems.reconciliationId, reconciliations.id))
      .where(
        and(
          inArray(reconciliationItems.journalEntryLineId, lineIds),
          eq(reconciliationItems.isCleared, true),
          eq(reconciliations.status, 'completed'),
        ),
      )
      .limit(1);
    if (cleared) {
      const c = curById.get(cleared.lineId);
      throw new ServiceError(
        'CONFLICT',
        `Cannot undo: Entry #${c?.entryNumber ?? ''} was cleared in a completed reconciliation since this batch.`,
      );
    }
  }

  // Verify target original accounts are still active (or exist in company).
  const origAccountIds = [...new Set(items.map((i) => i.accountId))];
  const origAccts = await tx.db
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.companyId, tx.companyId), inArray(accounts.id, origAccountIds)));
  if (origAccts.length !== origAccountIds.length) {
    throw new ServiceError('CONFLICT', 'Cannot undo: one of the original accounts no longer exists.');
  }

  // Closed-period checks per distinct entry.
  const byEntry = new Map<string, { entry: (typeof current)[number]; items: BatchSnapshotItem[] }>();
  for (const item of items) {
    const c = curById.get(item.lineId)!;
    const g = byEntry.get(c.entryId) ?? { entry: c, items: [] };
    g.items.push(item);
    byEntry.set(c.entryId, g);
  }
  const checks = new Map<string, PeriodCheck>();
  for (const [entryId, g] of byEntry) {
    checks.set(entryId, await assertPeriodOpen(tx, g.entry.date, { movable: false }));
  }

  if (changeAccount) await allowLedgerRewrite(tx, 'reclassify');

  // Restore each journal_entry_line back to its exact original account/class.
  for (const item of items) {
    const set: Partial<{ accountId: string; classId: string | null }> = {};
    if (changeAccount) set.accountId = item.accountId;
    if (changeClass) set.classId = item.classId ?? null;
    await tx.db.update(journalEntryLines).set(set).where(eq(journalEntryLines.id, item.lineId));
  }
  await tx.db
    .update(journalEntries)
    .set({ updatedAt: new Date() })
    .where(inArray(journalEntries.id, [...byEntry.keys()]));

  // Restore source-document rows losslessly from snapshot (or fallback planDocumentSync if absent).
  let documentsUpdated = 0;
  if (Array.isArray(oldBatch.docRows) && oldBatch.docRows.length > 0) {
    documentsUpdated = await restoreDocumentSyncRows(tx, oldBatch.docRows, { account: changeAccount, class: changeClass });
  }

  for (const [entryId, g] of byEntry) {
    await writeAudit(tx, {
      action: 'update',
      entityType: 'journal_entry',
      entityId: entryId,
      oldValues: {
        reclassify: g.items.map((it) => ({
          lineId: it.lineId,
          accountId: changeAccount ? (newBatch.newAccountId ?? it.accountId) : it.accountId,
          classId: changeClass ? (newBatch.newClassId ?? null) : it.classId,
        })),
      },
      newValues: {
        reclassify: g.items.map((it) => ({
          lineId: it.lineId,
          accountId: it.accountId,
          classId: it.classId,
          debit: it.debit,
          credit: it.credit,
        })),
        entryNumber: g.entry.entryNumber,
        undoOfBatchId: batchId,
      },
    });
    await recordClosingDateException(tx, checks.get(entryId)!, {
      entryId,
      operation: 'reclassify',
      transactionDate: g.entry.date,
      entryNumber: g.entry.entryNumber,
      description: g.entry.description,
      sourceRef: g.entry.sourceRef,
    });
  }

  await writeAudit(tx, {
    action: 'update',
    entityType: 'reclassify_batch_undo',
    entityId: batchId,
    oldValues: { batchId },
    newValues: {
      batchId,
      linesRestored: items.length,
      entriesRestored: byEntry.size,
      documentsUpdated,
    },
  });

  // Mark any still-armed 30s UndoToast token for this batch as undone so it can't be clicked twice.
  await tx.db
    .update(undoActions)
    .set({ status: 'undone', undoneAt: new Date() })
    .where(
      and(
        eq(undoActions.companyId, tx.companyId),
        eq(undoActions.entityType, 'reclassify_batch'),
        eq(undoActions.entityId, batchId),
        ne(undoActions.status, 'undone'),
      ),
    );

  return {
    batchId,
    linesRestored: items.length,
    entriesRestored: byEntry.size,
    documentsUpdated,
    message: `Undid reclassification: restored ${items.length} line${items.length === 1 ? '' : 's'} in ${byEntry.size} transaction${byEntry.size === 1 ? '' : 's'}.`,
  };
}

/** 1-click Undo of a reclassification batch (works from UndoToast and Recent Reclassifications panel). */
export async function undoReclassifyBatch(ctx: ServiceContext, batchId: string): Promise<ReclassifyUndoResult> {
  return inTransaction(ctx, (tx) => undoReclassifyBatchInTx(tx, batchId));
}
