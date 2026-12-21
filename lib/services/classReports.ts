/**
 * Class-based reporting — QuickBooks-style class tracking.
 *
 * Two reports:
 *  - profitAndLossByClass: P&L matrix with accounts as rows, classes as columns (a parent class's
 *    subclasses beside each other, then "<Parent> - Other" and "Total <Parent>", as the screen).
 *  - budgetVsActualByClass: budget vs actual broken out by (account, class) pairs.
 *
 * Null classId on a journal entry line is reported as "Unclassified".
 *
 * No screen calls these: Profit & Loss by Class and Budget vs. Actual run the standard report
 * engine. They stay because agents read them through /api/reports/pl-by-class and
 * /api/reports/budget-vs-actual-class, and must get the numbers the screens show:
 * legacyReportRoutes.gf-B072.test.ts checks them against those reports (gap audit F19-12).
 */
import { and, eq, inArray, lte, sql } from 'drizzle-orm';
import { accounts, budgetLines, budgets, classes, journalEntries, journalEntryLines } from '@/lib/db/schema';
import { Money, toAmountString } from '@/lib/money';
import type { ServiceContext } from './_base';
import { notFound } from './_base';
import { notFiscalCloseEntry } from './reports';
import { onOrBeforeDay } from './journal';
import { fiscalYearWindow } from './fiscalClose';
import { companyFiscalYearEnd } from './reportEngine';
import { classColumnPlan, loadClassTree } from './classTree';

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const UNCLASSIFIED_ID = '__unclassified__';
const UNCLASSIFIED_NAME = 'Unclassified';
const INCOME_EXPENSE_TYPES = ['revenue', 'expense'] as const;

// ---------------------------------------------------------------------------
// P&L by Class
// ---------------------------------------------------------------------------

export interface PLClassColumn {
  /**
   * UNCLASSIFIED_ID for untagged lines. A parent class's total column (it and all its subclasses)
   * is keyed `total:<parent class id>` and names the parent in `rollupOf`.
   */
  classId: string;
  /** As the screen heads it: a subclass by its path ("Parent:Sub"), "<Parent> - Other", "Total <Parent>". */
  className: string;
  /** Set on a parent class's total column: the parent class id. */
  rollupOf?: string;
}

export interface PLByClassRow {
  accountId: string;
  code: string;
  name: string;
  type: 'revenue' | 'expense';
  /** Amount keyed by classId (including UNCLASSIFIED_ID). Positive = natural balance. */
  byClass: Record<string, string>;
}

export interface ProfitAndLossByClassResult {
  /** Ordered list of class columns (includes Unclassified if any untagged lines exist). */
  classes: PLClassColumn[];
  rows: PLByClassRow[];
  /** Sum of natural-balance amounts per classId across all accounts. */
  totalsByClass: Record<string, string>;
  /** Net income (revenue - expense) per classId. */
  netByClass: Record<string, string>;
  from?: string;
  to?: string;
}

export async function profitAndLossByClass(
  ctx: ServiceContext,
  range?: { from?: Date; to?: Date },
): Promise<ProfitAndLossByClassResult> {
  // ---- Query posted revenue/expense lines, grouped by (account, classId) ----
  const entryConds = [
    eq(journalEntries.companyId, ctx.companyId),
    eq(journalEntries.status, 'posted'),
    // Year-end closing entries must not wipe out closed-year P&L history.
    notFiscalCloseEntry(),
  ];
  if (range?.from) entryConds.push(sql`${journalEntries.date} >= ${range.from}`);
  // Whole "to" day — the Profit & Loss bound — so the class columns add up to the P&L.
  if (range?.to) entryConds.push(onOrBeforeDay(range.to));

  const rows = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      code: accounts.code,
      name: accounts.name,
      type: accounts.type,
      classId: journalEntryLines.classId,
      debit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      credit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(and(...entryConds))
    .groupBy(
      journalEntryLines.accountId,
      accounts.code,
      accounts.name,
      accounts.type,
      journalEntryLines.classId,
    );

  // Filter to revenue/expense only.
  const incomeExpense = rows.filter((r) => r.type === 'revenue' || r.type === 'expense');

  // ---- Columns: the screen's layout (classTree.ts), subclasses rolled up under their parent ----
  const used = new Set(incomeExpense.map((r) => r.classId ?? ''));
  const plan = classColumnPlan(await loadClassTree(ctx), used);
  const classColumns: PLClassColumn[] = plan.map((c) =>
    c.kind === 'unclassified'
      ? { classId: UNCLASSIFIED_ID, className: UNCLASSIFIED_NAME }
      : c.kind === 'total'
        ? { classId: `total:${c.classId}`, className: c.header, rollupOf: c.classId! }
        : { classId: c.classId!, className: c.header },
  );
  /** The line classes each column adds up (UNCLASSIFIED_ID for untagged lines). */
  const bucketsOf = new Map(
    plan.map((c, i) => [classColumns[i].classId, c.buckets.map((b) => (b === '' ? UNCLASSIFIED_ID : b))] as const),
  );

  const allClassIds = classColumns.map((c) => c.classId);

  // ---- Aggregate per (accountId, classId) ----
  type AcctKey = string;
  const acctMeta = new Map<AcctKey, { code: string; name: string; type: 'revenue' | 'expense' }>();
  // byClass[accountId][classId] = natural-balance amount
  const byClassMap = new Map<AcctKey, Map<string, ReturnType<typeof Money.zero>>>();

  for (const r of incomeExpense) {
    const type = r.type as 'revenue' | 'expense';
    const cid = r.classId ?? UNCLASSIFIED_ID;

    if (!acctMeta.has(r.accountId)) {
      acctMeta.set(r.accountId, { code: r.code, name: r.name, type });
    }
    if (!byClassMap.has(r.accountId)) {
      byClassMap.set(r.accountId, new Map());
    }
    const colMap = byClassMap.get(r.accountId)!;

    // Natural balance: revenue → credit - debit; expense → debit - credit
    const naturalAmt =
      type === 'revenue' ? Money.sub(r.credit, r.debit) : Money.sub(r.debit, r.credit);

    const prev = colMap.get(cid) ?? Money.zero();
    colMap.set(cid, prev.plus(naturalAmt));
  }

  // ---- Build result rows ----
  const resultRows: PLByClassRow[] = [];
  // totalsByClass accumulates per class; revenueByClass for net calc
  const totalsByClass = new Map<string, ReturnType<typeof Money.zero>>(
    allClassIds.map((id) => [id, Money.zero()]),
  );
  const revenueByClass = new Map<string, ReturnType<typeof Money.zero>>(
    allClassIds.map((id) => [id, Money.zero()]),
  );
  const expenseByClass = new Map<string, ReturnType<typeof Money.zero>>(
    allClassIds.map((id) => [id, Money.zero()]),
  );

  // Sort accounts by code
  const sortedAccountIds = [...acctMeta.keys()].sort((a, b) => {
    const codeA = acctMeta.get(a)!.code;
    const codeB = acctMeta.get(b)!.code;
    return codeA.localeCompare(codeB);
  });

  for (const accountId of sortedAccountIds) {
    const meta = acctMeta.get(accountId)!;
    const colMap = byClassMap.get(accountId) ?? new Map();
    const byClass: Record<string, string> = {};

    for (const cid of allClassIds) {
      // A total column adds up the parent's own lines and every subclass's.
      const amt = (bucketsOf.get(cid) ?? [cid]).reduce((sum, b) => sum.plus(colMap.get(b) ?? Money.zero()), Money.zero());
      byClass[cid] = toAmountString(amt);

      const prev = totalsByClass.get(cid) ?? Money.zero();
      totalsByClass.set(cid, prev.plus(amt));

      if (meta.type === 'revenue') {
        const r = revenueByClass.get(cid) ?? Money.zero();
        revenueByClass.set(cid, r.plus(amt));
      } else {
        const e = expenseByClass.get(cid) ?? Money.zero();
        expenseByClass.set(cid, e.plus(amt));
      }
    }

    resultRows.push({ accountId, code: meta.code, name: meta.name, type: meta.type, byClass });
  }

  // ---- Build totals / net by class ----
  const totalsByClassResult: Record<string, string> = {};
  const netByClassResult: Record<string, string> = {};
  for (const cid of allClassIds) {
    totalsByClassResult[cid] = toAmountString(totalsByClass.get(cid) ?? Money.zero());
    const rev = revenueByClass.get(cid) ?? Money.zero();
    const exp = expenseByClass.get(cid) ?? Money.zero();
    netByClassResult[cid] = toAmountString(rev.minus(exp));
  }

  return {
    classes: classColumns,
    rows: resultRows,
    totalsByClass: totalsByClassResult,
    netByClass: netByClassResult,
    from: range?.from?.toISOString(),
    to: range?.to?.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Budget vs Actual by Class
// ---------------------------------------------------------------------------

export interface BudgetVsActualByClassRow {
  accountId: string;
  code: string;
  name: string;
  accountType: 'revenue' | 'expense';
  classId: string; // UNCLASSIFIED_ID for null
  className: string;
  budget: string;
  actual: string;
  variance: string; // actual - budget
  /** Revenue favorable when actual >= budget; expense favorable when actual <= budget. */
  favorable: boolean;
}

export interface BudgetVsActualByClassResult {
  budgetId: string;
  budgetName: string;
  fiscalYear: number;
  rows: BudgetVsActualByClassRow[];
  /** Income (revenue) section totals across all classes. */
  income: { budget: string; actual: string; variance: string };
  /** Expense section totals across all classes. */
  expense: { budget: string; actual: string; variance: string };
  /**
   * Net bottom line (income - expense). The legacy totalBudget/totalActual/
   * totalVariance fields carry these net figures — income and expenses are never
   * summed together as one mixed total.
   */
  totalBudget: string;
  totalActual: string;
  totalVariance: string;
}

export async function budgetVsActualByClass(
  ctx: ServiceContext,
  budgetId: string,
): Promise<BudgetVsActualByClassResult> {
  // ---- Load budget header ----
  const [budget] = await ctx.db
    .select()
    .from(budgets)
    .where(and(eq(budgets.id, budgetId), eq(budgets.companyId, ctx.companyId)));
  if (!budget) throw notFound('Budget');

  // ---- Load budget lines (may have classId) ----
  const lines = await ctx.db
    .select()
    .from(budgetLines)
    .where(eq(budgetLines.budgetId, budgetId));

  // Aggregate budget by (accountId, classId).
  // Map key = "accountId|classId" (classId may be null -> UNCLASSIFIED_ID).
  const budgetMap = new Map<string, ReturnType<typeof Money.zero>>();
  const keyOf = (accountId: string, classId: string | null) =>
    `${accountId}|${classId ?? UNCLASSIFIED_ID}`;

  for (const line of lines) {
    const k = keyOf(line.accountId, line.classId);
    const prev = budgetMap.get(k) ?? Money.zero();
    budgetMap.set(k, prev.plus(Money.of(line.amount)));
  }

  // ---- Query actual posted P&L lines for the budget's fiscal year ----
  // Not restricted to budgeted accounts: actuals with no matching budget line must
  // still appear (with budget 0.00) so totals reflect real activity. Closing
  // entries are excluded so a closed year keeps its actuals.
  // The company's fiscal year (settings.fiscalYearEnd): FY2026 of a June 30 company is
  // Jul 2025 – Jun 2026, not calendar 2026.
  const window = fiscalYearWindow(budget.fiscalYear, await companyFiscalYearEnd(ctx));
  const from = window.yearStart;
  const to = new Date(window.yearEnd.getTime() - 1);

  const actualRows = await ctx.db
    .select({
      accountId: journalEntryLines.accountId,
      classId: journalEntryLines.classId,
      accountType: accounts.type,
      debit: sql<string>`COALESCE(SUM(${journalEntryLines.debit}), 0)`,
      credit: sql<string>`COALESCE(SUM(${journalEntryLines.credit}), 0)`,
    })
    .from(journalEntryLines)
    .innerJoin(journalEntries, eq(journalEntryLines.journalEntryId, journalEntries.id))
    .innerJoin(accounts, eq(journalEntryLines.accountId, accounts.id))
    .where(
      and(
        eq(journalEntries.companyId, ctx.companyId),
        eq(journalEntries.status, 'posted'),
        notFiscalCloseEntry(),
        sql`${journalEntries.date} >= ${from}`,
        lte(journalEntries.date, to),
        inArray(accounts.type, ['revenue', 'expense']),
      ),
    )
    .groupBy(journalEntryLines.accountId, journalEntryLines.classId, accounts.type);

  // Build actual map keyed by (accountId, classId).
  const actualMap = new Map<string, ReturnType<typeof Money.zero>>();
  for (const ar of actualRows) {
    // Natural balance per account type
    const naturalAmt =
      ar.accountType === 'revenue' ? Money.sub(ar.credit, ar.debit) : Money.sub(ar.debit, ar.credit);
    const k = keyOf(ar.accountId, ar.classId);
    const prev = actualMap.get(k) ?? Money.zero();
    actualMap.set(k, prev.plus(naturalAmt));
  }

  // ---- Load account metadata for the union of budgeted + actual accounts ----
  const allAccountIds = [
    ...new Set([...lines.map((l) => l.accountId), ...actualRows.map((r) => r.accountId)]),
  ];
  const accountMeta = new Map<
    string,
    { id: string; code: string; name: string; type: 'asset' | 'liability' | 'equity' | 'revenue' | 'expense' }
  >();
  if (allAccountIds.length > 0) {
    const accountRows = await ctx.db
      .select({ id: accounts.id, code: accounts.code, name: accounts.name, type: accounts.type })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), inArray(accounts.id, allAccountIds)));
    for (const a of accountRows) accountMeta.set(a.id, a);
  }

  // ---- Load class names for the union of budgeted + actual classes ----
  const allClassIds = [
    ...new Set(
      [...lines.map((l) => l.classId), ...actualRows.map((r) => r.classId)].filter(
        (id): id is string => id !== null,
      ),
    ),
  ];
  const classNameMap = new Map<string, string>();
  if (allClassIds.length > 0) {
    const classRows = await ctx.db
      .select({ id: classes.id, name: classes.name })
      .from(classes)
      .where(and(eq(classes.companyId, ctx.companyId), inArray(classes.id, allClassIds)));
    for (const c of classRows) classNameMap.set(c.id, c.name);
  }

  // ---- Build result rows from the union of budgeted and actual keys ----
  const allKeys = new Set<string>([...budgetMap.keys(), ...actualMap.keys()]);
  const resultRows: BudgetVsActualByClassRow[] = [];
  let incomeBudget = Money.zero();
  let incomeActual = Money.zero();
  let expenseBudget = Money.zero();
  let expenseActual = Money.zero();

  for (const key of allKeys) {
    const [accountId, cid] = key.split('|');
    const meta = accountMeta.get(accountId);
    if (!meta) continue; // account deleted — skip
    // Legacy budget lines on balance-sheet accounts have no P&L actuals — skip.
    if (meta.type !== 'revenue' && meta.type !== 'expense') continue;

    const isRevenue = meta.type === 'revenue';
    const budgetAmt = budgetMap.get(key) ?? Money.zero();
    const actualAmt = actualMap.get(key) ?? Money.zero();
    const variance = actualAmt.minus(budgetAmt);

    if (isRevenue) {
      incomeBudget = incomeBudget.plus(budgetAmt);
      incomeActual = incomeActual.plus(actualAmt);
    } else {
      expenseBudget = expenseBudget.plus(budgetAmt);
      expenseActual = expenseActual.plus(actualAmt);
    }

    resultRows.push({
      accountId,
      code: meta.code,
      name: meta.name,
      accountType: meta.type,
      classId: cid,
      className: cid === UNCLASSIFIED_ID ? UNCLASSIFIED_NAME : (classNameMap.get(cid) ?? cid),
      budget: toAmountString(budgetAmt),
      actual: toAmountString(actualAmt),
      variance: toAmountString(variance),
      favorable: isRevenue
        ? actualAmt.greaterThanOrEqualTo(budgetAmt)
        : actualAmt.lessThanOrEqualTo(budgetAmt),
    });
  }

  resultRows.sort((a, b) => {
    const codeComp = a.code.localeCompare(b.code);
    if (codeComp !== 0) return codeComp;
    return a.className.localeCompare(b.className);
  });

  const netBudget = incomeBudget.minus(expenseBudget);
  const netActual = incomeActual.minus(expenseActual);
  const netVariance = netActual.minus(netBudget);

  return {
    budgetId,
    budgetName: budget.name,
    fiscalYear: budget.fiscalYear,
    rows: resultRows,
    income: {
      budget: toAmountString(incomeBudget),
      actual: toAmountString(incomeActual),
      variance: toAmountString(incomeActual.minus(incomeBudget)),
    },
    expense: {
      budget: toAmountString(expenseBudget),
      actual: toAmountString(expenseActual),
      variance: toAmountString(expenseActual.minus(expenseBudget)),
    },
    // Legacy fields now carry the net bottom line (income - expense).
    totalBudget: toAmountString(netBudget),
    totalActual: toAmountString(netActual),
    totalVariance: toAmountString(netVariance),
  };
}
