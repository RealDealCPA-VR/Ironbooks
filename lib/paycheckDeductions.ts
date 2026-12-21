/**
 * Deduction lines of a paycheck as the paycheck windows edit them (Pay Runs, Edit Paycheck):
 * which payroll items can be picked, what picking one fills in, what copying the last paycheck
 * gives, and what is sent to the server.
 *
 * A deduction is before tax only through its PAYROLL ITEM (lib/services/payroll.ts takes the tax
 * treatment from the item; a line without one comes out after tax). So every window that enters a
 * deduction has to offer the items, and has to keep the item of a line it loaded.
 */
import Decimal from 'decimal.js';
import { DEDUCTION_TREATMENT, isPretaxTracking } from '@/lib/services/payrollTaxTracking';

export interface DeductionItem {
  id: string;
  name: string;
  kind: string;
  pretax?: boolean;
  taxTracking?: string | null;
  calcBasis?: string | null;
  defaultRate?: string | null;
  isActive?: boolean;
}

export interface DeductionRow {
  name: string;
  amount: string;
  payrollItemId: string | null;
}

export const emptyDeductionRow = (): DeductionRow => ({ name: '', amount: '', payrollItemId: null });

/** Nothing typed on any line (no lines, or only blank ones). */
export function deductionRowsBlank(rows: DeductionRow[]): boolean {
  return rows.every((r) => !r.name.trim() && !r.amount.trim() && !r.payrollItemId);
}

/**
 * The earlier paychecks "Same as last paycheck" may copy from, the best first: real paychecks
 * (not year-to-date or liability adjustments, not void) dated on or before this run's pay date,
 * newest first. A check dated AFTER the run (entered ahead of time) is not "the last one", and
 * the list's own order is kept for checks of the same day (the server sends the newer first).
 * The page reads these in turn and uses the first that has deductions, so a bonus check written
 * without any does not hide the regular one before it.
 */
export function lastPaycheckCandidates(
  checks: Array<{ id: string; payDate?: string | null; entryType?: string | null; isVoid?: boolean | null }>,
  runPayDate: string,
  max = 3,
): string[] {
  const day = (v: string | null | undefined) => (v ?? '').slice(0, 10);
  const run = day(runPayDate);
  return checks
    .map((c, order) => ({ c, order }))
    .filter(({ c }) => !c.isVoid && (!c.entryType || c.entryType === 'paycheck'))
    .filter(({ c }) => !run || !day(c.payDate) || day(c.payDate) <= run)
    .sort((a, b) => day(b.c.payDate).localeCompare(day(a.c.payDate)) || a.order - b.order)
    .slice(0, max)
    .map(({ c }) => c.id);
}

const dec = (v: string | null | undefined): Decimal | null => {
  try {
    const d = new Decimal(String(v ?? '').trim() || 'x');
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
};

/** The items a deduction line can use: active deduction and garnishment items, by name. */
export function deductionChoices(items: DeductionItem[]): DeductionItem[] {
  return items
    .filter((i) => i.isActive !== false && (i.kind === 'deduction' || i.kind === 'garnishment'))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** "before tax", "garnishment, after tax" or "after tax": how the line is treated. */
export function deductionTreatment(item: DeductionItem | null | undefined): 'before tax' | 'after tax' | 'garnishment, after tax' {
  if (!item) return 'after tax';
  if (item.kind === 'garnishment') return 'garnishment, after tax';
  // The item's tax tracking decides, as it does when the check is calculated
  // (payrollTaxTracking.ts): a Roth deferral is tracked for the W-2 but comes out AFTER tax. Any
  // tracking used to read as "before tax" here. An item with no tracking (or one this version
  // does not know) goes by its pretax flag.
  const known = !!item.taxTracking && item.taxTracking in DEDUCTION_TREATMENT;
  const pretax = known ? isPretaxTracking(item.taxTracking) : !!item.pretax;
  return pretax ? 'before tax' : 'after tax';
}

/**
 * The row after a payroll item is picked for it ('' = no item, a custom after-tax line): the
 * item's name, and its usual amount when the row has none yet (a fixed amount, or a percent of
 * the check's gross pay when that is known).
 */
export function applyDeductionItem(row: DeductionRow, item: DeductionItem | null, gross?: Decimal | null): DeductionRow {
  if (!item) return { ...row, payrollItemId: null };
  let amount = row.amount;
  const rate = dec(item.defaultRate);
  if (!amount.trim() && rate) {
    if (item.calcBasis === 'fixed') amount = rate.toFixed(2);
    else amount = percentDeductionAmount(item, gross) ?? amount;
  }
  return { name: item.name, amount, payrollItemId: item.id };
}

/** What a percent-of-gross item takes from this gross pay; null for any other item or no gross. */
export function percentDeductionAmount(item: DeductionItem | null | undefined, gross: Decimal | null | undefined): string | null {
  const rate = dec(item?.defaultRate);
  if (!item || item.calcBasis !== 'percent' || !rate || !gross || !gross.greaterThan(0)) return null;
  return gross.times(rate).dividedBy(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

/**
 * The rows after the check's gross pay changed (hours edited, time pulled): a percent item whose
 * amount was its percent of the OLD gross follows the new gross. An amount someone typed over
 * (it no longer equals the percent) is theirs and stays. A 5% 401(k) picked at 2,000.00 gross
 * used to stay at 100.00 when the hours were raised afterwards.
 */
export function refreshPercentDeductions(
  rows: DeductionRow[],
  items: DeductionItem[],
  oldGross: Decimal | null | undefined,
  newGross: Decimal | null | undefined,
): DeductionRow[] {
  return rows.map((r) => {
    const item = r.payrollItemId ? items.find((i) => i.id === r.payrollItemId) : null;
    const next = percentDeductionAmount(item, newGross);
    if (next === null) return r;
    const was = percentDeductionAmount(item, oldGross);
    const followsPercent = !r.amount.trim() || (was !== null && dec(r.amount)?.equals(was));
    return followsPercent && next !== r.amount ? { ...r, amount: next } : r;
  });
}

/**
 * The deduction rows of an earlier paycheck, to start the next one from. A line whose payroll
 * item is gone or inactive now is left out and named in `dropped`: carried over without its item
 * it would silently come out after tax.
 */
export function deductionsFromPaycheckLines(
  lines: Array<{ kind: string; name: string; amount: string; payrollItemId?: string | null }>,
  items: DeductionItem[],
  /** This check's gross pay, when known: a percent item is worked out on it, not copied as dollars. */
  gross?: Decimal | null,
): { rows: DeductionRow[]; dropped: string[] } {
  const usable = new Map(deductionChoices(items).map((i) => [i.id, i]));
  // The earlier check's gross pay, to tell a percent taken as set up from an amount typed over.
  const lastGross = lines.reduce((sum, l) => (l.kind === 'earning' ? sum.plus(dec(l.amount) ?? 0) : sum), new Decimal(0));
  const rows: DeductionRow[] = [];
  const dropped: string[] = [];
  for (const l of lines) {
    if (l.kind !== 'deduction') continue;
    const amount = dec(l.amount);
    if (!amount || !amount.greaterThan(0)) continue;
    if (l.payrollItemId && !usable.has(l.payrollItemId)) {
      dropped.push(l.name);
      continue;
    }
    const item = l.payrollItemId ? usable.get(l.payrollItemId)! : null;
    // 5% of last time's 2,000.00 was 100.00; on 2,600.00 it is 130.00, not 100.00 again.
    const wasPercent = percentDeductionAmount(item, lastGross);
    const now = wasPercent !== null && amount.equals(wasPercent) ? percentDeductionAmount(item, gross) : null;
    rows.push({ name: item ? item.name : l.name, amount: now ?? amount.toFixed(2), payrollItemId: item ? item.id : null });
  }
  return { rows, dropped };
}

/** The first thing wrong with the rows as typed, or null. Blank rows are simply ignored. */
export function deductionRowsProblem(rows: DeductionRow[]): string | null {
  for (const r of rows) {
    const name = r.name.trim();
    const typed = r.amount.trim();
    if (!name && !typed && !r.payrollItemId) continue;
    if (!name) return 'A deduction line has an amount but no name.';
    const amount = dec(typed);
    if (!typed) return `Enter an amount for the deduction "${name}", or remove the line.`;
    if (!amount || amount.lessThan(0)) return `The amount of the deduction "${name}" is not a number.`;
  }
  return null;
}

/**
 * The lines as the paycheck routes take them (zero and blank rows left out). The tax treatment is
 * not sent: the server reads it from the payroll item.
 */
export function deductionLinesForRequest(
  rows: DeductionRow[],
): Array<{ kind: 'deduction'; name: string; amount: string; payrollItemId?: string }> {
  const out: Array<{ kind: 'deduction'; name: string; amount: string; payrollItemId?: string }> = [];
  for (const r of rows) {
    const name = r.name.trim();
    const amount = dec(r.amount);
    if (!name || !amount || !amount.greaterThan(0)) continue;
    out.push({
      kind: 'deduction',
      name,
      amount: amount.toFixed(2),
      ...(r.payrollItemId ? { payrollItemId: r.payrollItemId } : {}),
    });
  }
  return out;
}

/** Total of the rows (rows that are not amounts count as zero). */
export function deductionsTotal(rows: DeductionRow[]): Decimal {
  return rows.reduce((s, r) => {
    const a = dec(r.amount);
    return a && a.greaterThan(0) ? s.plus(a) : s;
  }, new Decimal(0));
}
