/**
 * Payroll service.
 *
 * Employees + paychecks (with itemized paycheck lines). Every runPaycheck call posts
 * a balanced journal entry via postJournalEntry:
 *
 *   Dr  6500 Payroll Expense      grossPay
 *   Dr  6510/6500 Payroll Tax Exp employer taxes (employer FICA match + FUTA)
 *   Cr  2300 Payroll Liabilities  totalTaxes + totalDeductions + employer taxes
 *   Cr  1000 Checking             netPay
 *
 * Because grossPay = netPay + totalTaxes + totalDeductions (and employer taxes appear
 * on BOTH sides) the entry always balances. Employer taxes never reduce net pay.
 * postedEntryId is stamped on the paycheck row after posting.
 *
 * Payroll items (payroll-suite): any line may carry a payrollItemId; the item's
 * mapped expense/liability accounts then replace the hardcoded 6500/2300 for that
 * line (1000 Checking still pays the net). Pre-tax deduction items reduce the wage
 * base before computeWithholding; garnishment items are post-tax deductions with
 * their own liability account. Batch payroll lives in createPayRun/listPayRuns,
 * and unpaidTimeForPayroll + the [payroll:<id>] description tag link time entries
 * to paychecks (time_entries has no paycheck FK — see timeTracking.ts).
 */
import { stripLineDetail } from '@/lib/payrollLineNames';
import { systemAccountIdByCode } from './accountRoles';
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import { Money, toAmountString } from '@/lib/money';
import {
  accounts,
  journalEntryLines,
  employees,
  journalEntries,
  paychecks,
  paycheckLines,
  paymentChecks,
  payRuns,
  payrollItems,
  payrollStateSettings,
  timeEntries,
  workersCompCodes,
} from '@/lib/db/schema';
import {
  type ServiceContext,
  ServiceError,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { postJournalEntry, voidJournalEntry } from './posting';
import { assertNotCondensed } from './postedEdit';
import { assertPeriodOpen, recordClosingDateException } from './fiscalPeriods';
import { assertListDeleteAllowed } from './accountantCopy/guard';
import { maskForContext } from './access';
import {
  computeEmployerTaxes,
  computeWithholding,
  hasTaxYearTable,
  normalizeFilingStatus,
  taxableUnderBase,
  type FilingStatus,
  type W4Data,
} from '@/lib/services/payrollTax';
import { getPayrollItemsByIds, resolveItemTracking, type PayrollItem } from './payrollItems';
import { calculateStateWithholding, normalizeStateW4, stateInfo, type StateW4 } from './statePayrollTax';
import { calculateLocalWithholding, localTaxLineName, normalizeLocalTaxes, type LocalTaxSetup } from './localPayrollTax';
import {
  inferEmployeeTaxTracking,
  inferEmployerTracking,
  isEmployeeTaxTracking,
  isEmployerTaxTracking,
  isTrackingValidForKind,
  paycheckWageBases,
  TAX_TRACKING_LABELS,
  type TaxTracking,
} from './payrollTaxTracking';
import { sickVacationBalances } from './payrollReports';
import { LEAVE_LINE_LABELS } from '@/lib/payrollLeave';
import { PAYROLL_PAID_TAG, markTimeEntriesPaidInPayroll, releaseTimeEntriesFromPaycheck } from './timeTracking';
import { getPreferences } from './preferences';
import { type PrefAccountKind, assertPreferenceAccount } from './prefAccounts';
import { PAY_PERIODS_PER_YEAR } from '@/lib/preferences';
import { effectiveHomeCurrency } from './multiCurrency';
import { foreignCode } from './fxLines';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type PayType = 'hourly' | 'salary' | 'commission';

export interface CreateEmployeeInput {
  firstName: string;
  lastName: string;
  email?: string | null;
  payType: PayType;
  payRate: string | number;
}

/** Fields that may be changed after an employee is created. Omitted fields are untouched. */
export interface UpdateEmployeeInput {
  firstName?: string;
  lastName?: string;
  email?: string | null;
  payType?: PayType;
  payRate?: string | number;
  /** Pass a 9-digit SSN (with or without dashes) to set; null/'' clears it. */
  ssn?: string | null;
  /** W-4 payroll info: { filingStatus, dependents, extraWithholding, ... }. */
  w4?: Record<string, unknown> | null;
  /** Mailing address: { line1, line2, city, state, zip }. */
  address?: Record<string, unknown> | null;
  /** Deactivate (false) / reactivate (true). Inactive employees cannot be paid. */
  isActive?: boolean;
  phone?: string | null;
  hireDate?: Date | null;
  releaseDate?: Date | null;
  /** Default workers' comp class code (null clears it). */
  workersCompCodeId?: string | null;
}

export interface PaycheckLineInput {
  kind: 'earning' | 'tax' | 'deduction' | 'employer_contribution';
  name: string;
  amount: string | number;
  /**
   * Optional payroll item (payrollItems service). When set, GL posting uses the
   * item's mapped expense/liability accounts instead of the hardcoded 6500/2300,
   * and PRE-TAX deduction items reduce the wage base before auto-withholding.
   * A deduction line pointing at a `garnishment` item is a post-tax deduction
   * credited to the garnishment's own liability account.
   */
  payrollItemId?: string | null;
  /**
   * Tax tracking type (payrollTaxTracking.ts). Normally taken from the payroll item; a tax line
   * without an item must carry (or be named as) a recognized payroll tax.
   */
  taxTracking?: string | null;
}

/**
 * Override ONE computed tax on a paycheck, identified by its payroll ITEM (never a free-text
 * name). The item's tax tracking type says which computed line it replaces (federal
 * withholding, Social Security, FUTA, ...); a type the engine doesn't compute (state or local
 * withholding) is added as a new line. Amount 0 removes the tax from this check.
 */
export interface TaxOverrideInput {
  payrollItemId: string;
  amount: string | number;
}

export type EarningKind = 'regular' | 'overtime' | 'bonus' | 'commission' | 'sick' | 'vacation';

/**
 * One itemized earning row. `amount` wins when provided; otherwise it is computed
 * as hours x rate (both must then be present). Hours/rate are embedded in the
 * persisted line name (paycheck_lines has only kind/name/amount columns).
 *
 * `sick` and `vacation` are paid leave taken in the period: their hours come off the employee's
 * sick or vacation balance (payrollReports.sickVacationBalances reads them back from the line
 * name), so they must carry hours. They are wages like regular pay: IRS Publication 15 (2027),
 * section 5 "Sick pay" (subject to income tax, Social Security, Medicare and FUTA) and section 7
 * "Vacation pay" ("subject to withholding as if it were a regular wage payment"),
 * https://www.irs.gov/publications/p15, read 2026-12-20. Not handled here: sick pay more than six
 * calendar months after the employee last worked (no Social Security, Medicare or FUTA) and
 * third-party sick pay; a payout of unused vacation on top of regular wages is supplemental pay.
 */
export interface EarningLineInput {
  kind: EarningKind;
  hours?: string | number | null;
  rate?: string | number | null;
  amount?: string | number | null;
  /** Optional earning payroll item — wages debit its mapped expense account. */
  payrollItemId?: string | null;
}

const EARNING_LABELS: Record<EarningKind, string> = {
  regular: 'Regular',
  overtime: 'Overtime',
  bonus: 'Bonus',
  commission: 'Commission',
  sick: LEAVE_LINE_LABELS.sick,
  vacation: LEAVE_LINE_LABELS.vacation,
};

export interface RunPaycheckInput {
  employeeId: string;
  payDate: Date;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  /**
   * Single-amount gross pay. IGNORED when `earnings` has at least one line
   * (gross then = sum of earning lines). Required when `earnings` is omitted/empty;
   * persists as one 'Gross Pay' earning line (legacy behavior).
   */
  grossPay?: string | number;
  /** Itemized earnings (regular / overtime / bonus / commission / sick / vacation). Gross = sum. */
  earnings?: EarningLineInput[];
  /**
   * Itemized tax withholdings. When OMITTED (undefined), taxes are AUTO-COMPUTED via
   * computeWithholding using the employee's filing status and periodsPerYear. An explicit
   * empty array (`[]`) means "no taxes" and is respected (e.g. contractor / reimbursement).
   */
  taxes?: PaycheckLineInput[];
  /**
   * Itemized EMPLOYER payroll taxes (employer FICA match, FUTA). When OMITTED while
   * employee taxes are auto-computed, these are AUTO-COMPUTED too (employer SS match
   * 6.2%, employer Medicare 1.45%, FUTA 0.6% on the first $7,000 of YTD wages). An
   * explicit empty array means "no employer taxes". These never reduce net pay; they
   * post Dr Payroll Tax Expense / Cr Payroll Liabilities.
   */
  employerTaxes?: PaycheckLineInput[];
  /** Itemized deductions (e.g. 401k, health insurance). */
  deductions?: PaycheckLineInput[];
  /**
   * Per-item overrides of the AUTO-computed taxes (employee withholding and employer taxes).
   * Only valid when `taxes` / `employerTaxes` are omitted (the server computes everything,
   * then applies these). Each override names a tax payroll item.
   */
  taxOverrides?: TaxOverrideInput[];
  /**
   * Filing status override for auto-computed taxes. Default: the employee's W-4
   * (employees.w4.filingStatus, else 'single'); the rest of the W-4 (Steps 2-4) still applies.
   * Ignored when taxes are explicitly supplied.
   */
  filingStatus?: FilingStatus;
  /**
   * Number of pay periods per year used for annualizing wages (default: 26 biweekly).
   * Ignored when taxes are explicitly supplied.
   */
  periodsPerYear?: number;
  /** Batch pay run this check belongs to (stamped on paychecks.pay_run_id). */
  payRunId?: string | null;
  /**
   * Print later (QB "To be printed"): the check waits in Print Checks, which assigns its number
   * when it prints. Ignored for a $0 net check, which has no check to print. A preview ignores it.
   */
  toPrint?: boolean;
}

// ---------------------------------------------------------------------------
// Pay frequency
// ---------------------------------------------------------------------------

/**
 * Pay periods per year for a check: the caller's value, else the check's stored frequency (an
 * edit), else the company's payroll pay period (Preferences > Payroll & Employees; biweekly = 26
 * by default). A value that is not a whole number from 1 to 365 is refused — it would divide
 * the annualized withholding by zero or by nonsense.
 */
async function resolvePeriodsPerYear(
  ctx: ServiceContext,
  requested: number | null | undefined,
  stored?: number | null,
): Promise<number> {
  let periods: number;
  if (requested !== undefined && requested !== null) periods = requested;
  else if (stored !== undefined && stored !== null) periods = stored;
  else {
    const prefs = await getPreferences(ctx);
    periods = PAY_PERIODS_PER_YEAR[prefs.payrollPayPeriod] ?? 26;
  }
  if (typeof periods !== 'number' || !Number.isInteger(periods) || periods < 1 || periods > 365) {
    throw validation('Pay periods per year must be a whole number from 1 to 365 (52 weekly, 26 every two weeks, 24 twice a month, 12 monthly).');
  }
  return periods;
}

// ---------------------------------------------------------------------------
// Internal helper: resolve account id by COA code, scoped to company
// ---------------------------------------------------------------------------

async function accountIdByCode(ctx: ServiceContext, code: string): Promise<string> {
  // The system numbers (2000 A/P, 1300 Inventory Asset, 5000 COGS, 2200 Sales Tax Payable, 2300
  // Payroll Liabilities) resolve by role, so a chart converted from QuickBooks with other numbers
  // posts to the right account (lib/services/accountRoles.ts). Other numbers: as before.
  return systemAccountIdByCode(ctx, code);
}

/**
 * Preferences > Payroll & Employees / Checking may name the wages expense, payroll liabilities
 * and paycheck bank accounts. A preferred account that was deleted or made inactive falls back
 * to the standard chart-of-accounts code; one of the WRONG KIND (e.g. A/R as the paycheck
 * account, A/P as the wages account) is refused, so control accounts keep matching their
 * subledgers even if a bad value was stored before validation existed.
 */
async function preferredAccountId(
  ctx: ServiceContext,
  preferredId: string | null,
  fallbackCode: string,
  kind: PrefAccountKind,
  label: string,
): Promise<string> {
  let id: string | null = null;
  if (preferredId && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(preferredId)) {
    const [row] = await ctx.db
      .select({ id: accounts.id, isActive: accounts.isActive })
      .from(accounts)
      .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, preferredId)));
    if (row?.isActive) id = (await assertPreferenceAccount(ctx, row.id, kind, label)).id;
  }
  id ??= await accountIdByCode(ctx, fallbackCode);
  // Payroll is paid in the home currency (QB: paychecks and payroll liabilities only from a
  // home-currency account). A foreign-currency account would be credited the home amount
  // converted at the list rate — the books would show a euro balance paid in dollars.
  const [acct] = await ctx.db
    .select({ name: accounts.name, currency: accounts.currency })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)));
  if ((acct?.currency ?? '').trim()) {
    // review5 fx: the home code as documents and the ledger resolve it (also without a base row in
    // the currency list), so an account tagged with the home code is a home account.
    const home = await effectiveHomeCurrency(ctx);
    const cur = foreignCode(acct!.currency, home);
    if (cur) {
      const homeName = home ?? 'your home currency';
      throw validation(`${label} "${acct!.name}" is a ${cur} account. Payroll is paid in ${homeName}: choose a ${home ?? 'home-currency'} account in Preferences > Payroll & Employees / Checking.`);
    }
  }
  return id;
}

/**
 * The accounts a payroll posting uses when a line has no payroll item account: Preferences >
 * Payroll & Employees wages / liabilities accounts and Checking's paycheck account, else 6500 /
 * 2300 / 1000. Paychecks AND historical YTD entries that affect accounts post with these, so
 * wages and net pay land in the same accounts either way.
 */
export async function payrollDefaultAccounts(ctx: ServiceContext) {
  const payPrefs = await getPreferences(ctx);
  const payrollExpenseId = await preferredAccountId(ctx, payPrefs.payrollExpenseAccountId, '6500', 'expense', 'The payroll wages account'); // Payroll Expense
  const payrollLiabId = await preferredAccountId(ctx, payPrefs.payrollLiabilityAccountId, '2300', 'payroll_liability', 'The payroll liabilities account'); // Payroll Liabilities
  const checkingId = await preferredAccountId(ctx, payPrefs.defaultPaycheckAccountId, '1000', 'bank', 'The paycheck bank account'); // Checking
  return { payrollExpenseId, payrollLiabId, checkingId };
}

/**
 * SQL predicate (use with a LEFT JOIN of journal_entries on paychecks.posted_entry_id): the
 * paycheck row counts toward payroll totals (W-2, 941, 940, YTD, wage-base limits, reports).
 *  - not voided (`voided_at IS NULL`), AND
 *  - either its GL entry is still 'posted' OR it has no GL entry (non-posting historical YTD /
 *    liability adjustments, OR a live paycheck whose GL entry was summarized by Condense Data).
 * Never infers "void" from `posted_entry_id IS NULL`.
 */
export function paycheckCountsCondition(): SQL {
  return and(
    isNull(paychecks.voidedAt),
    or(isNull(paychecks.postedEntryId), eq(journalEntries.status, 'posted')),
  )!;
}

// ---------------------------------------------------------------------------
// Employees
// ---------------------------------------------------------------------------

export async function listEmployees(ctx: ServiceContext, opts?: { includeInactive?: boolean }) {
  const rows = await ctx.db
    .select()
    .from(employees)
    .where(eq(employees.companyId, ctx.companyId))
    .orderBy(employees.lastName, employees.firstName);

  // SSNs leave this service masked unless the caller may view sensitive payroll data.
  if (opts?.includeInactive) return maskForContext(ctx, rows);
  return maskForContext(ctx, rows.filter((e) => e.isActive));
}

/** One employee; the SSN is masked unless the caller may view sensitive payroll data. */
export async function getEmployee(ctx: ServiceContext, id: string) {
  const [row] = await ctx.db
    .select()
    .from(employees)
    .where(and(eq(employees.companyId, ctx.companyId), eq(employees.id, id)));
  if (!row) throw notFound('Employee');
  return maskForContext(ctx, row);
}

export async function createEmployee(ctx: ServiceContext, input: CreateEmployeeInput) {
  if (!input.firstName?.trim()) throw validation('First name is required.');
  if (!input.lastName?.trim()) throw validation('Last name is required.');
  if (!input.payType) throw validation('Pay type is required.');
  const payRate = Money.of(input.payRate ?? 0);
  if (payRate.isNegative()) throw validation('Pay rate cannot be negative.');

  const [row] = await ctx.db
    .insert(employees)
    .values({
      companyId: ctx.companyId,
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      email: input.email?.trim() ?? null,
      payType: input.payType,
      payRate: toAmountString(payRate),
    })
    .returning();

  await writeAudit(ctx, {
    action: 'create',
    entityType: 'employee',
    entityId: row.id,
    newValues: row,
  });

  return row;
}

/** Mask an SSN for audit/API output: keep only the last 4 digits. */
function maskSsn(ssn: string | null | undefined): string | null {
  if (!ssn) return null;
  const digits = ssn.replace(/\D/g, '');
  return digits.length >= 4 ? `***-**-${digits.slice(-4)}` : '***-**-****';
}

/**
 * Update employee master data (names, pay info, SSN, W-4, address) and
 * deactivate / reactivate via `isActive`. Only provided fields change.
 * SSN is stored normalized as XXX-XX-XXXX and is masked in the audit trail.
 */
export async function updateEmployee(
  ctx: ServiceContext,
  id: string,
  input: UpdateEmployeeInput,
) {
  const existing = await getEmployee(ctx, id);

  // Accountant's Copy: list entries can't be made inactive while a copy is out (guard.ts).
  if (input.isActive === false && existing.isActive) await assertListDeleteAllowed(ctx, 'delete', 'employees');
  const updates: Partial<typeof employees.$inferInsert> = {};

  if (input.firstName !== undefined) {
    if (!input.firstName.trim()) throw validation('First name is required.');
    updates.firstName = input.firstName.trim();
  }
  if (input.lastName !== undefined) {
    if (!input.lastName.trim()) throw validation('Last name is required.');
    updates.lastName = input.lastName.trim();
  }
  if (input.email !== undefined) {
    updates.email = input.email?.trim() || null;
  }
  if (input.payType !== undefined) {
    if (!['hourly', 'salary', 'commission'].includes(input.payType)) {
      throw validation('Pay type must be hourly, salary, or commission.');
    }
    updates.payType = input.payType;
  }
  if (input.payRate !== undefined) {
    const rate = Money.of(input.payRate);
    if (rate.isNegative()) throw validation('Pay rate cannot be negative.');
    updates.payRate = toAmountString(rate);
  }
  if (input.ssn !== undefined) {
    if (input.ssn === null || input.ssn.trim() === '') {
      updates.ssn = null;
    } else {
      const digits = input.ssn.replace(/\D/g, '');
      if (digits.length !== 9) throw validation('SSN must contain exactly 9 digits.');
      updates.ssn = `${digits.slice(0, 3)}-${digits.slice(3, 5)}-${digits.slice(5)}`;
    }
  }
  if (input.w4 !== undefined) updates.w4 = input.w4;
  if (input.address !== undefined) updates.address = input.address;
  if (input.isActive !== undefined) updates.isActive = input.isActive;
  if (input.phone !== undefined) updates.phone = input.phone?.trim() || null;
  for (const key of ['hireDate', 'releaseDate'] as const) {
    const v = input[key];
    if (v === undefined) continue;
    if (v !== null && (!(v instanceof Date) || isNaN(v.getTime()))) throw validation(`${key === 'hireDate' ? 'Hire' : 'Release'} date is not a valid date.`);
    updates[key] = v;
  }
  if (input.workersCompCodeId !== undefined) {
    if (input.workersCompCodeId) {
      const [code] = await ctx.db
        .select({ id: workersCompCodes.id })
        .from(workersCompCodes)
        .where(and(eq(workersCompCodes.id, input.workersCompCodeId), eq(workersCompCodes.companyId, ctx.companyId)));
      if (!code) throw notFound("Workers' comp code");
    }
    updates.workersCompCodeId = input.workersCompCodeId;
  }
  if (updates.w4 && typeof updates.w4 === 'object') {
    const fs = (updates.w4 as Record<string, unknown>).filingStatus;
    if (fs !== undefined && fs !== null && !['single', 'married', 'head_of_household'].includes(String(fs))) {
      throw validation('W-4 filing status must be single, married or head_of_household.');
    }
    // State W-4 (state withholding inputs): validated and normalized; blank = not set.
    const w4Obj = updates.w4 as Record<string, unknown>;
    if ('stateW4' in w4Obj) {
      try {
        const st = normalizeStateW4(w4Obj.stateW4);
        if (st) w4Obj.stateW4 = st;
        else delete w4Obj.stateW4;
      } catch (err) {
        throw validation(err instanceof Error ? err.message : 'The state tax settings are not valid.');
      }
    }
    // City / county income taxes: validated and normalized; none = not set.
    if ('localTaxes' in w4Obj) {
      try {
        const local = normalizeLocalTaxes(w4Obj.localTaxes);
        if (local) w4Obj.localTaxes = local;
        else delete w4Obj.localTaxes;
      } catch (err) {
        throw validation(err instanceof Error ? err.message : 'The local tax settings are not valid.');
      }
    }
  }

  if (Object.keys(updates).length === 0) return existing; // already masked by getEmployee
  updates.updatedAt = new Date();

  const [row] = await ctx.db
    .update(employees)
    .set(updates)
    .where(and(eq(employees.id, id), eq(employees.companyId, ctx.companyId)))
    .returning();

  // Never write a raw SSN into the audit trail.
  const auditOld: Record<string, unknown> = {};
  const auditNew: Record<string, unknown> = {};
  for (const key of Object.keys(updates)) {
    if (key === 'updatedAt') continue;
    const oldVal = (existing as Record<string, unknown>)[key];
    const newVal = (updates as Record<string, unknown>)[key];
    auditOld[key] = key === 'ssn' ? maskSsn(oldVal as string | null) : oldVal;
    auditNew[key] = key === 'ssn' ? maskSsn(newVal as string | null) : newVal;
  }

  await writeAudit(ctx, {
    action: 'update',
    entityType: 'employee',
    entityId: id,
    oldValues: auditOld,
    newValues: auditNew,
  });

  return maskForContext(ctx, row);
}

// ---------------------------------------------------------------------------
// Paychecks
// ---------------------------------------------------------------------------

export interface ListPaychecksOptions {
  employeeId?: string;
  /** Include voided paychecks (flagged `isVoid: true`). Default: excluded. */
  includeVoided?: boolean;
  /** Include historical YTD / liability adjustments (entryType != 'paycheck'). Default: excluded. */
  includeAdjustments?: boolean;
}

/**
 * List paychecks, newest pay date first. Voided paychecks (voided_at set or GL
 * entry no longer 'posted') are excluded by default; pass `includeVoided` to get
 * them flagged. Every non-void row carries calendar-year-to-date aggregates
 * (`ytdGross` / `ytdNet`) computed through that row's pay date.
 */
export async function listPaychecks(ctx: ServiceContext, opts?: ListPaychecksOptions) {
  const rows = await ctx.db
    .select({ paycheck: paychecks, jeStatus: journalEntries.status })
    .from(paychecks)
    .leftJoin(journalEntries, eq(paychecks.postedEntryId, journalEntries.id))
    .where(eq(paychecks.companyId, ctx.companyId))
    // Checks of one day: the one entered later first, so "the newest" is the same every time.
    .orderBy(desc(paychecks.payDate), desc(paychecks.createdAt));

  const all = rows.map((r) => ({
    ...r.paycheck,
    isVoid:
      r.paycheck.voidedAt != null ||
      (r.paycheck.postedEntryId != null && r.jeStatus !== 'posted'),
  }));

  // Cumulative YTD per employee per UTC calendar year over NON-VOID checks,
  // ordered chronologically (pay date, then creation order for same-day checks).
  const live = all
    .filter((p) => !p.isVoid)
    .slice()
    .sort(
      (a, b) =>
        a.payDate.getTime() - b.payDate.getTime() ||
        a.createdAt.getTime() - b.createdAt.getTime(),
    );
  const running = new Map<string, { gross: ReturnType<typeof Money.zero>; net: ReturnType<typeof Money.zero> }>();
  const ytdById = new Map<string, { gross: string; net: string }>();
  for (const p of live) {
    const key = `${p.employeeId}:${p.payDate.getUTCFullYear()}`;
    const prev = running.get(key) ?? { gross: Money.zero(), net: Money.zero() };
    const next = {
      gross: prev.gross.plus(Money.of(p.grossPay)),
      net: prev.net.plus(Money.of(p.netPay)),
    };
    running.set(key, next);
    ytdById.set(p.id, { gross: toAmountString(next.gross), net: toAmountString(next.net) });
  }

  let list = all.map((p) => ({
    ...p,
    ytdGross: ytdById.get(p.id)?.gross ?? null,
    ytdNet: ytdById.get(p.id)?.net ?? null,
  }));

  if (!opts?.includeVoided) list = list.filter((p) => !p.isVoid);
  if (!opts?.includeAdjustments) list = list.filter((p) => p.entryType === 'paycheck');
  if (opts?.employeeId) list = list.filter((p) => p.employeeId === opts.employeeId);
  return list;
}

/**
 * What to tell the person who just voided or changed a paycheck when payroll liabilities were
 * paid on or after its pay date: that payment may already hold this check's taxes and
 * deductions, and a form filed for the period no longer matches. Nothing said so before; the
 * by-item balance simply went negative. A notice, never a refusal: voiding a wrong check is the
 * right thing to do. Null when no such payment exists (a Liability Check that is not voided).
 */
async function liabilitiesPaidNotice(tx: ServiceContext, payDate: Date, did: 'voided' | 'changed'): Promise<string | null> {
  const from = new Date(Date.UTC(payDate.getUTCFullYear(), payDate.getUTCMonth(), payDate.getUTCDate()));
  const [paid] = await tx.db
    .select({ date: paymentChecks.date, amount: paymentChecks.amount, payeeName: paymentChecks.payeeName })
    .from(paymentChecks)
    .where(
      and(
        eq(paymentChecks.companyId, tx.companyId),
        eq(paymentChecks.kind, 'payroll_liability'),
        isNull(paymentChecks.voidedAt),
        gte(paymentChecks.date, from),
      ),
    )
    .orderBy(paymentChecks.date)
    .limit(1);
  if (!paid) return null;
  const day = paid.date.toISOString().slice(0, 10);
  return (
    `Payroll liabilities were paid on ${day} (${toAmountString(Money.of(paid.amount))} to ${paid.payeeName}), on or after this paycheck's pay date, ` +
    `so that payment may already include the taxes and deductions of the paycheck you just ${did}. ` +
    'Open Payroll Liability Balances before the next payment: what was paid for this check now counts toward what is owed next. ' +
    'If a payroll form (941, state) was already filed for that period, it no longer matches the paychecks and may need to be amended.'
  );
}

/** The lines of a check that become a payroll liability: everything but the earnings. */
function liabilityLinesKey(lines: Array<{ kind: string; name: string; amount: string | number }>): string {
  return lines
    .filter((l) => l.kind !== 'earning')
    .map((l) => `${l.kind}|${l.name}|${toAmountString(Money.of(l.amount))}`)
    .sort()
    .join('\n');
}

/**
 * Void a paycheck: voids the underlying GL entry (which enforces the closed-period
 * and completed-reconciliation guards) and stamps paychecks.voided_at so the check
 * drops out of W-2 / 941 / pay-stub aggregations.
 */
export async function voidPaycheck(ctx: ServiceContext, paycheckId: string) {
  return inTransaction(ctx, async (tx) => {
    const [pc] = await tx.db
      .select()
      .from(paychecks)
      .where(and(eq(paychecks.id, paycheckId), eq(paychecks.companyId, tx.companyId)));
    if (!pc) throw notFound('Paycheck');
    if (pc.voidedAt) throw validation('Paycheck is already voided.');

    // A condensed paycheck cannot be voided: its GL posting was folded into a monthly summary.
    if (pc.entryType === 'paycheck') {
      await assertNotCondensed(tx, pc.payDate, pc.postedEntryId, 'paycheck', 'void');
    }

    // Void the GL posting first — voidJournalEntry throws CONFLICT when a line was
    // cleared in a completed reconciliation and PERIOD_CLOSED for closed periods,
    // so a guarded failure leaves the paycheck untouched (same transaction).
    if (pc.postedEntryId) {
      await voidJournalEntry(tx, pc.postedEntryId);
    } else {
      // Nothing posted (a year-to-date adjustment that did not affect accounts): there is no
      // journal entry to run the closing-date check, yet the void still changes the closed
      // period's W-2 / 941 figures. Checked here, as voidPayrollAdjustment does; this path (the
      // paycheck list's Void) used to skip it.
      await recordClosingDateException(tx, await assertPeriodOpen(tx, pc.payDate, { movable: false }), {
        entryId: pc.id,
        operation: 'void',
        transactionDate: pc.payDate,
        sourceRef: `paycheck:${pc.id}`,
      });
    }

    const [updated] = await tx.db
      .update(paychecks)
      .set({ voidedAt: new Date() })
      .where(eq(paychecks.id, paycheckId))
      .returning();

    // The hours this check paid were never paid after all: release the time entries it pulled in
    // (their [payroll:<id>] tag) so the corrected check can pay them again.
    await releaseTimeEntriesFromPaycheck(tx, paycheckId);

    await writeAudit(tx, {
      action: 'void',
      entityType: 'paycheck',
      entityId: paycheckId,
      oldValues: { voidedAt: null, postedEntryId: pc.postedEntryId },
      newValues: { voidedAt: updated.voidedAt },
    });

    // Only a check that posted to the accounts can have had its liabilities paid.
    const liabilityNotice = pc.postedEntryId ? await liabilitiesPaidNotice(tx, pc.payDate, 'voided') : null;
    return liabilityNotice ? { ...updated, liabilityNotice } : updated;
  });
}

// ---------------------------------------------------------------------------
// Pay stub data (single check + calendar-YTD aggregates)
// ---------------------------------------------------------------------------

/** Strip the "(… hrs @ …)" detail suffix so YTD grouping matches across checks. */
function lineGroupName(name: string): string {
  return stripLineDetail(name);
}

export interface PayStubLineWithYtd {
  kind: string;
  name: string;
  amount: string;
  /** Calendar-YTD total for this line (grouped by kind + base name) through the stub's pay date. */
  ytdAmount: string;
}

export interface PayStubData {
  paycheck: typeof paychecks.$inferSelect;
  employee: typeof employees.$inferSelect;
  lines: PayStubLineWithYtd[];
  ytd: { gross: string; taxes: string; deductions: string; net: string };
  /**
   * Taxable wages: federal income-tax wages (gross less 401(k)/Section 125) and Social Security /
   * Medicare wages (gross less Section 125 only), this check and calendar YTD.
   */
  taxableWages: {
    current: { federal: string; fica: string };
    ytd: { federal: string; fica: string };
  };
  /**
   * Current sick/vacation balances in hours (employees.accruals policy, derived by
   * payrollReports.sickVacationBalances). Null when the employee has no accrual policy.
   */
  accruals: { sickBalance: string; vacationBalance: string } | null;
  /** The check was voided (or its journal entry is no longer posted): the stub prints VOID. */
  isVoid: boolean;
}

/**
 * Load one paycheck with its lines plus year-to-date aggregates: all POSTED,
 * NON-VOID paychecks for the same employee in the same UTC calendar year with
 * payDate <= the stub's payDate (the stub itself included when non-void).
 */
export async function payStubData(ctx: ServiceContext, paycheckId: string): Promise<PayStubData> {
  const [pc] = await ctx.db
    .select()
    .from(paychecks)
    .where(and(eq(paychecks.id, paycheckId), eq(paychecks.companyId, ctx.companyId)));
  if (!pc) throw notFound('Paycheck');

  const employee = await getEmployee(ctx, pc.employeeId);

  const lines = await ctx.db
    .select()
    .from(paycheckLines)
    .where(eq(paycheckLines.paycheckId, paycheckId));

  // Same rule as listPaychecks' isVoid: never infer void from a NULL postedEntryId (condensed checks stay live).
  let isVoid = pc.voidedAt != null;
  if (!isVoid && pc.postedEntryId) {
    const [je] = await ctx.db
      .select({ status: journalEntries.status })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, pc.postedEntryId), eq(journalEntries.companyId, ctx.companyId)));
    isVoid = je?.status !== 'posted';
  }

  const year = pc.payDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));

  const ytdChecks = (
    await ctx.db
      .select({
        id: paychecks.id,
        grossPay: paychecks.grossPay,
        totalTaxes: paychecks.totalTaxes,
        totalDeductions: paychecks.totalDeductions,
        netPay: paychecks.netPay,
        payDate: paychecks.payDate,
        createdAt: paychecks.createdAt,
      })
      .from(paychecks)
      .leftJoin(journalEntries, eq(paychecks.postedEntryId, journalEntries.id))
      .where(
        and(
          eq(paychecks.companyId, ctx.companyId),
          eq(paychecks.employeeId, pc.employeeId),
          // Live checks + historical YTD amounts entered at mid-year setup.
          paycheckCountsCondition(),
          gte(paychecks.payDate, yearStart),
          lte(paychecks.payDate, pc.payDate),
        ),
      )
  ).filter(
    // "Through this check": a check of the same day entered AFTER it (a bonus check) is not on
    // this stub — the same order listPaychecks' YTD column uses.
    (c) => c.payDate.getTime() < pc.payDate.getTime() || c.id === pc.id || c.createdAt.getTime() <= pc.createdAt.getTime(),
  );

  const ytdIds = ytdChecks.map((c) => c.id);
  const ytdLines = ytdIds.length
    ? await ctx.db
        .select()
        .from(paycheckLines)
        .where(inArray(paycheckLines.paycheckId, ytdIds))
    : [];

  const ytdByKey = new Map<string, ReturnType<typeof Money.zero>>();
  for (const l of ytdLines) {
    const key = `${l.kind}|${lineGroupName(l.name)}`;
    ytdByKey.set(key, (ytdByKey.get(key) ?? Money.zero()).plus(Money.of(l.amount)));
  }

  const sumCol = (col: 'grossPay' | 'totalTaxes' | 'totalDeductions' | 'netPay') =>
    toAmountString(ytdChecks.reduce((s, c) => s.plus(Money.of(c[col])), Money.zero()));

  // Sick/vacation balances (hours) — informational only; never block stub rendering.
  let accruals: PayStubData['accruals'] = null;
  try {
    // As of THIS check (its pay date), not today: a March stub reprinted in October must show
    // March's balance.
    const [balanceRow] = await sickVacationBalances(ctx, {
      employeeId: pc.employeeId,
      through: pc.payDate,
      throughPaycheck: { id: pc.id, createdAt: pc.createdAt },
    });
    if (balanceRow?.hasPolicy) {
      accruals = {
        sickBalance: balanceRow.sick.balance,
        vacationBalance: balanceRow.vacation.balance,
      };
    }
  } catch {
    /* balances are an additive extra on the stub */
  }

  const currentBases = paycheckWageBases(pc.grossPay, lines);
  const ytdLinesByCheck = new Map<string, typeof ytdLines>();
  for (const l of ytdLines) {
    const arr = ytdLinesByCheck.get(l.paycheckId) ?? [];
    arr.push(l);
    ytdLinesByCheck.set(l.paycheckId, arr);
  }
  let ytdFederal = Money.zero();
  let ytdFica = Money.zero();
  for (const c of ytdChecks) {
    const b = paycheckWageBases(c.grossPay, ytdLinesByCheck.get(c.id) ?? []);
    ytdFederal = ytdFederal.plus(b.incomeTaxWages);
    ytdFica = ytdFica.plus(b.ficaWages);
  }

  return {
    paycheck: pc,
    employee,
    taxableWages: {
      current: {
        federal: toAmountString(currentBases.incomeTaxWages),
        fica: toAmountString(currentBases.ficaWages),
      },
      ytd: { federal: toAmountString(ytdFederal), fica: toAmountString(ytdFica) },
    },
    lines: lines.map((l) => {
      const key = `${l.kind}|${lineGroupName(l.name)}`;
      // A voided stub's own lines are excluded from the YTD set — fall back to the
      // line's own amount so the stub still renders sensibly.
      const ytd = ytdByKey.get(key) ?? Money.of(l.amount);
      return { kind: l.kind, name: l.name, amount: l.amount, ytdAmount: toAmountString(ytd) };
    }),
    ytd: {
      gross: sumCol('grossPay'),
      taxes: sumCol('totalTaxes'),
      deductions: sumCol('totalDeductions'),
      net: sumCol('netPay'),
    },
    accruals,
    isVoid,
  };
}

/**
 * Wages already paid to an employee in the given UTC calendar year: posted paychecks plus
 * historical YTD / liability adjustments (non-posting adjustments count too — QB's YTD setup
 * amounts drive the wage-base limits). Voided checks don't count. `excludePaycheckId` leaves
 * out the check being edited.
 *
 * `fica` is the Social Security / Medicare / FUTA / SUI wage total (gross minus Section 125
 * deductions) — the figure every wage base and the Additional Medicare threshold apply to.
 * Retirement deferrals do NOT reduce it.
 */
export async function ytdWagesPaid(
  ctx: ServiceContext,
  employeeId: string,
  payDate: Date,
  excludePaycheckId?: string | null,
): Promise<{ gross: string; fica: string; incomeTax: string }> {
  const year = payDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const yearEnd   = new Date(Date.UTC(year + 1, 0, 1));

  // Only what was paid BEFORE this check: checks dated earlier, and same-day checks created
  // before it (the order pay stubs use). Counting the whole year made an edited or backdated
  // check see the later checks' wages and withhold too little Social Security / FUTA / SUI.
  const day = payDate.toISOString().slice(0, 10);
  let editedCreatedAt: Date | null = null;
  if (excludePaycheckId) {
    const [edited] = await ctx.db
      .select({ createdAt: paychecks.createdAt })
      .from(paychecks)
      .where(and(eq(paychecks.id, excludePaycheckId), eq(paychecks.companyId, ctx.companyId)));
    editedCreatedAt = edited?.createdAt ?? null;
  }
  const rows = (
    await ctx.db
      .select({ id: paychecks.id, grossPay: paychecks.grossPay, payDate: paychecks.payDate, createdAt: paychecks.createdAt })
      .from(paychecks)
      .leftJoin(journalEntries, eq(paychecks.postedEntryId, journalEntries.id))
      .where(
        and(
          eq(paychecks.companyId, ctx.companyId),
          eq(paychecks.employeeId, employeeId),
          paycheckCountsCondition(),
          gte(paychecks.payDate, yearStart),
          lt(paychecks.payDate, yearEnd),
        ),
      )
  ).filter((r) => {
    if (r.id === excludePaycheckId) return false;
    const d = r.payDate.toISOString().slice(0, 10);
    if (d < day) return true;
    if (d > day) return false;
    // Same day: a new check comes after every check already there; an edited one keeps its place.
    return !editedCreatedAt || r.createdAt.getTime() < editedCreatedAt.getTime();
  });

  const ids = rows.map((r) => r.id);
  const lines = ids.length
    ? await ctx.db
        .select({
          paycheckId: paycheckLines.paycheckId,
          kind: paycheckLines.kind,
          name: paycheckLines.name,
          amount: paycheckLines.amount,
          taxTracking: paycheckLines.taxTracking,
        })
        .from(paycheckLines)
        .where(and(inArray(paycheckLines.paycheckId, ids), inArray(paycheckLines.kind, ['deduction', 'employer_contribution'])))
    : [];
  const byCheck = new Map<string, typeof lines>();
  for (const l of lines) {
    const arr = byCheck.get(l.paycheckId) ?? [];
    arr.push(l);
    byCheck.set(l.paycheckId, arr);
  }

  let gross = Money.zero();
  let fica = Money.zero();
  let incomeTax = Money.zero();
  for (const r of rows) {
    const w = paycheckWageBases(r.grossPay, byCheck.get(r.id) ?? []);
    gross = gross.plus(w.gross);
    fica = fica.plus(w.ficaWages);
    incomeTax = incomeTax.plus(w.incomeTaxWages);
  }
  return { gross: toAmountString(gross), fica: toAmountString(fica), incomeTax: toAmountString(incomeTax) };
}

/** Two-letter work state of an employee: W-4 `state` (state withholding) else address state. */
export function employeeWorkState(employee: {
  w4?: Record<string, unknown> | null;
  address?: Record<string, unknown> | null;
}): string | null {
  const w4State = (employee.w4 ?? {})['state'];
  const addrState = (employee.address ?? {})['state'];
  for (const v of [w4State, addrState]) {
    if (typeof v === 'string' && /^[A-Za-z]{2}$/.test(v.trim())) return v.trim().toUpperCase();
  }
  return null;
}

/**
 * Extract a valid US two-letter state code from a paycheck's state tax lines (e.g.
 * "State Withholding (CA)", "State Income Tax (NY)", "State Disability (CA)",
 * "State Unemployment (TX)"). Prefers state withholding over SDI/SUI.
 */
export function stateCodeFromPaycheckLines(
  lines: ReadonlyArray<{ kind: string; name: string; taxTracking?: string | null }>,
): string | null {
  const parse = (name: string): string | null => {
    const m = name.match(/\(([A-Za-z]{2})\)/);
    if (!m) return null;
    const code = m[1].toUpperCase();
    return stateInfo(code) ? code : null;
  };
  for (const l of lines) {
    if (l.kind !== 'tax') continue;
    const tr = l.taxTracking ?? inferEmployeeTaxTracking(l.name);
    if (tr !== 'state_withholding') continue;
    const code = parse(l.name);
    if (code) return code;
  }
  for (const l of lines) {
    const isSdi = l.kind === 'tax' && (l.taxTracking === 'sdi' || inferEmployeeTaxTracking(l.name) === 'sdi');
    const isSui = l.kind === 'employer_contribution' && (l.taxTracking === 'sui' || inferEmployerTracking(l.name) === 'sui');
    if (!isSdi && !isSui) continue;
    const code = parse(l.name);
    if (code) return code;
  }
  return null;
}

type Dec = ReturnType<typeof Money.zero>;
type PersistLine = {
  kind: string;
  name: string;
  amount: string;
  payrollItemId: string | null;
  taxTracking?: string | null;
};

/** Everything runPaycheck / editPaycheck need to persist + post one check. */
interface PreparedPaycheck {
  employee: Awaited<ReturnType<typeof getEmployee>>;
  gross: Dec;
  totalTaxes: Dec;
  totalDeductions: Dec;
  totalEmployerTaxes: Dec;
  netPay: Dec;
  earningLines: PersistLine[];
  taxLines: PaycheckLineInput[];
  deductionLines: PaycheckLineInput[];
  employerTaxLines: PaycheckLineInput[];
  /** This check's wage bases (income-tax wages = W-2 Box 1 basis; FICA wages = Box 3/5 basis). */
  wages: { gross: string; incomeTaxWages: string; ficaWages: string };
  itemFor: (id: string | null | undefined) => PayrollItem | null;
  /** Plain-language notes about the calculation (state not set up, nearest-year tables, local taxes). */
  notes: string[];
  accountsUsed: { payrollExpenseId: string; payrollTaxExpenseId: string; payrollLiabId: string; checkingId: string };
  /** Pay periods per year the withholding was calculated with (stored on the check). */
  periodsPerYear: number;
  /** Two-letter US work state for this paycheck (stored on paychecks.work_state). */
  workState: string | null;
}

/**
 * Validate + compute a paycheck (read-only). Shared by runPaycheck and editPaycheck so an edit
 * recomputes exactly like a new check (with the edited check excluded from YTD).
 */
async function preparePaycheck(
  ctx: ServiceContext,
  input: RunPaycheckInput,
  opts: { excludePaycheckId?: string | null; allowInactive?: boolean; storedPeriodsPerYear?: number | null } = {},
): Promise<PreparedPaycheck> {
  // --- Validate employee ---
  const employee = await getEmployee(ctx, input.employeeId);
  if (!employee.isActive && !opts.allowInactive) {
    throw validation('Cannot run paycheck for an inactive employee.');
  }
  if (!(input.payDate instanceof Date) || isNaN(input.payDate.getTime())) {
    throw validation('A valid pay date is required.');
  }
  const periodsPerYear = await resolvePeriodsPerYear(ctx, input.periodsPerYear, opts.storedPeriodsPerYear);

  // --- Compute gross from itemized earnings (or the legacy single amount) ---
  const earningsInput = input.earnings ?? [];
  const earningLines: PersistLine[] = [];
  let gross: Dec;

  if (earningsInput.length > 0) {
    let total = Money.zero();
    for (const e of earningsInput) {
      const label = EARNING_LABELS[e.kind];
      if (!label) throw validation(`Unknown earning kind "${e.kind}".`);
      const hours = e.hours != null && e.hours !== '' ? Money.of(e.hours) : null;
      const rate = e.rate != null && e.rate !== '' ? Money.of(e.rate) : null;
      if (hours?.isNegative()) throw validation(`Earning "${label}": hours cannot be negative.`);
      if (rate?.isNegative()) throw validation(`Earning "${label}": rate cannot be negative.`);

      let amount =
        e.amount != null && e.amount !== '' ? Money.round2(e.amount) : null;
      if (amount === null) {
        if (!hours || !rate) {
          throw validation(`Earning "${label}" needs an amount, or both hours and rate.`);
        }
        amount = Money.round2(hours.times(rate));
      }
      if (amount.isNegative()) throw validation(`Earning "${label}" cannot be negative.`);
      total = total.plus(amount);

      // Leave taken comes off the balance by its hours, which the name must therefore carry.
      const isLeave = e.kind === 'sick' || e.kind === 'vacation';
      if (isLeave && (!hours || !hours.greaterThan(0))) {
        throw validation(`Earning "${label}" needs the hours taken, so they come off the ${e.kind} balance.`);
      }
      // A leave line typed as hours and an amount shows the rate the amount works out to.
      const shownRate = rate ?? (isLeave && hours ? Money.round2(amount.div(hours)) : null);

      // hours x rate ride along in the name — paycheck_lines has only kind/name/amount.
      const name =
        hours && shownRate ? `${label} (${hours.toFixed(2)} hrs @ ${shownRate.toFixed(2)})` : label;
      earningLines.push({
        kind: 'earning',
        name,
        amount: toAmountString(amount),
        payrollItemId: e.payrollItemId ?? null,
      });
    }
    gross = Money.round2(total);
  } else {
    if (input.grossPay == null || input.grossPay === '') {
      throw validation('Provide grossPay or at least one earnings line.');
    }
    gross = Money.round2(input.grossPay);
    earningLines.push({
      kind: 'earning',
      name: 'Gross Pay',
      amount: toAmountString(gross),
      payrollItemId: null,
    });
  }

  if (gross.lessThanOrEqualTo(0)) throw validation('Gross pay must be greater than zero.');

  // --- Resolve payroll items referenced by any line (GL mapping + tax tracking) ---
  const overrides = input.taxOverrides ?? [];
  const callerSuppliedTaxes = Array.isArray(input.taxes);
  const callerSuppliedEmployerTaxes = Array.isArray(input.employerTaxes);
  if (overrides.length > 0 && (callerSuppliedTaxes || callerSuppliedEmployerTaxes)) {
    throw validation(
      'Tax overrides adjust the calculated taxes. Leave the tax lists out when you send overrides.',
    );
  }
  const referencedItemIds = [
    ...earningLines.map((l) => l.payrollItemId),
    ...(input.deductions ?? []).map((l) => l.payrollItemId),
    ...(input.taxes ?? []).map((l) => l.payrollItemId),
    ...(input.employerTaxes ?? []).map((l) => l.payrollItemId),
    ...overrides.map((o) => o.payrollItemId),
  ].filter((id): id is string => !!id);
  const itemMap = await getPayrollItemsByIds(ctx, referencedItemIds);

  const itemFor = (id: string | null | undefined): PayrollItem | null =>
    id ? itemMap.get(id) ?? null : null;
  const notes: string[] = [];
  /** The item's tracking type (stored, else inferred from its name / pre-tax flag). */
  const itemTracking = (item: PayrollItem): TaxTracking | null =>
    resolveItemTracking(item.kind, item.name, item.taxTracking, item.pretax);

  // Kind sanity: a line may only reference an item of a compatible kind.
  for (const l of earningLines) {
    const item = itemFor(l.payrollItemId);
    if (item && item.kind !== 'earning') {
      throw validation(`Earning line "${l.name}" references a ${item.kind} payroll item.`);
    }
  }
  for (const t of input.taxes ?? []) {
    const item = itemFor(t.payrollItemId);
    if (item && item.kind !== 'tax') {
      throw validation(`Tax line "${t.name}" references a ${item.kind} payroll item.`);
    }
  }
  for (const d of input.deductions ?? []) {
    const item = itemFor(d.payrollItemId);
    if (item && item.kind !== 'deduction' && item.kind !== 'garnishment') {
      throw validation(`Deduction line "${d.name}" references a ${item.kind} payroll item.`);
    }
  }
  for (const t of input.employerTaxes ?? []) {
    const item = itemFor(t.payrollItemId);
    if (item && item.kind !== 'employer_contribution') {
      throw validation(`Employer tax line "${t.name}" references a ${item.kind} payroll item.`);
    }
  }

  // --- Deductions carry their tax tracking type: an item's type, else after-tax ('none'). ---
  const deductionLines: PaycheckLineInput[] = (input.deductions ?? []).map((d) => {
    const item = itemFor(d.payrollItemId);
    return { ...d, taxTracking: item ? itemTracking(item) ?? 'none' : 'none' };
  });

  /** Tax tracking for an employee tax line: item → explicit → standard name, else refuse. */
  const employeeTaxTracking = (t: PaycheckLineInput): TaxTracking => {
    const item = itemFor(t.payrollItemId);
    const tr = item
      ? itemTracking(item)
      : t.taxTracking && isEmployeeTaxTracking(t.taxTracking)
        ? t.taxTracking
        : inferEmployeeTaxTracking(t.name);
    if (!tr || !isEmployeeTaxTracking(tr)) {
      throw validation(
        `"${t.name}" isn't a payroll tax we can report. Pick a tax item (federal withholding, Social Security, Medicare, state withholding, SDI or local tax) so it lands on the W-2 and 941.`,
      );
    }
    return tr;
  };
  /** Tracking for an employer line: item → explicit → standard name (unknown = 'other'). */
  const employerTracking = (t: PaycheckLineInput): TaxTracking => {
    const item = itemFor(t.payrollItemId);
    if (item) return itemTracking(item) ?? 'other';
    if (t.taxTracking && isTrackingValidForKind('employer_contribution', t.taxTracking)) return t.taxTracking;
    return inferEmployerTracking(t.name);
  };

  // --- Wage bases (QuickBooks tax tracking): 401(k)/403(b)/457(b) deferrals reduce only the
  // income-tax wages; Section 125 items reduce income-tax AND Social Security / Medicare /
  // FUTA / SUI / SDI wages; after-tax deductions and garnishments reduce nothing. ---
  const bases = paycheckWageBases(
    gross,
    deductionLines.map((d) => ({ kind: 'deduction', name: d.name, amount: d.amount, taxTracking: d.taxTracking })),
  );
  const incomeTaxWages = Money.round2(bases.incomeTaxWages);
  const ficaWages = Money.round2(bases.ficaWages);

  let taxLines: PaycheckLineInput[];
  let employerTaxLines: PaycheckLineInput[] | undefined;

  // Tax context shared by the employee and employer calculations: the PAY DATE's tax year,
  // YTD FICA wages before this check, and the employee's work-state settings.
  const year = input.payDate.getUTCFullYear();
  type TaxCtx = {
    ytdFicaBefore: string;
    /** Every wage total paid this year before this check (a local tax with a yearly wage limit). */
    ytdBefore: Awaited<ReturnType<typeof ytdWagesPaid>>;
    state: string | null;
    stateSettings: Awaited<ReturnType<typeof stateSettingsFor>> | null;
  };
  let taxCtx: TaxCtx | undefined;
  const getTaxCtx = async (): Promise<TaxCtx> => {
    if (!taxCtx) {
      const ytd = await ytdWagesPaid(ctx, input.employeeId, input.payDate, opts.excludePaycheckId);
      const state = employeeWorkState(employee);
      taxCtx = {
        ytdFicaBefore: ytd.fica,
        ytdBefore: ytd,
        state: state ?? null,
        stateSettings: state ? await stateSettingsFor(ctx, state, year) : null,
      };
    }
    return taxCtx;
  };

  /**
   * Employer payroll taxes (employer FICA match + FUTA + SUI + workers comp) from the year's
   * tables on this check's FICA wages. Computed whenever the caller did not supply them —
   * including when the employee taxes were typed in — so no paycheck can skip employer taxes.
   */
  const computeEmployerTaxLines = async (): Promise<PaycheckLineInput[]> => {
    const { ytdFicaBefore, state, stateSettings } = await getTaxCtx();
    const employer = computeEmployerTaxes({
      grossPerPeriod: ficaWages.toNumber(),
      ytdGrossBefore: ytdFicaBefore,
      year,
    });
    const lines: PaycheckLineInput[] = [
      { kind: 'employer_contribution' as const, name: 'Employer Social Security',     amount: employer.socialSecurity, taxTracking: 'employer_social_security' },
      { kind: 'employer_contribution' as const, name: 'Employer Medicare',            amount: employer.medicare,       taxTracking: 'employer_medicare' },
      { kind: 'employer_contribution' as const, name: 'Federal Unemployment (FUTA)',  amount: employer.futa,           taxTracking: 'futa' },
    ];
    if (state && stateSettings && Money.gt(stateSettings.suiRate, 0)) {
      const suiTaxable = taxableUnderBase(ficaWages, ytdFicaBefore, stateSettings.suiWageBase);
      lines.push({
        kind: 'employer_contribution',
        name: `State Unemployment (${state})`,
        amount: toAmountString(Money.round2(suiTaxable.times(Money.of(stateSettings.suiRate)))),
        taxTracking: 'sui',
      });
    }
    const wc = await workersCompFor(ctx, employee.workersCompCodeId ?? null);
    if (wc && Money.gt(wc.ratePer100, 0)) {
      lines.push({
        kind: 'employer_contribution',
        name: `Workers Compensation (${wc.code})`,
        amount: toAmountString(Money.round2(gross.times(Money.of(wc.ratePer100)).dividedBy(100))),
        taxTracking: 'workers_comp',
      });
    }
    return lines.filter((t) => Money.gt(t.amount, 0));
  };

  if (callerSuppliedTaxes) {
    taxLines = input.taxes!.map((t) => ({ ...t, taxTracking: employeeTaxTracking(t) }));
  } else {
    // Derive taxes from the PAY DATE's tax-year tables and the employee's W-4 (unless the caller
    // overrides the filing status): federal income tax on income-tax wages; Social Security and
    // Medicare on FICA wages. The SS wage base and Additional Medicare threshold apply against
    // ACTUAL YTD FICA wages, which include historical YTD amounts entered at mid-year setup.
    const { ytdFicaBefore, ytdBefore, state, stateSettings } = await getTaxCtx();
    const w4 = (employee.w4 ?? {}) as W4Data;
    const withholding = computeWithholding({
      grossPerPeriod: incomeTaxWages.toNumber(),
      ficaWagesPerPeriod: ficaWages.toNumber(),
      periodsPerYear,
      filingStatus: input.filingStatus ?? normalizeFilingStatus(w4.filingStatus),
      ytdGrossBefore: ytdFicaBefore,
      year,
      w4: input.filingStatus ? { ...w4, filingStatus: input.filingStatus } : w4,
    });
    taxLines = [
      { kind: 'tax' as const, name: 'Federal Income Tax', amount: withholding.federalIncomeTax, taxTracking: 'federal_withholding' },
      { kind: 'tax' as const, name: 'Social Security',    amount: withholding.socialSecurity,   taxTracking: 'social_security' },
      { kind: 'tax' as const, name: 'Medicare',            amount: withholding.medicare,         taxTracking: 'medicare' },
    ];

    // State payroll taxes configured for the employee's work state (employee SDI).
    if (state && stateSettings && Money.gt(stateSettings.sdiRate, 0)) {
      const sdiTaxable = taxableUnderBase(ficaWages, ytdFicaBefore, stateSettings.sdiWageBase);
      const sdi = Money.round2(sdiTaxable.times(Money.of(stateSettings.sdiRate)));
      taxLines.push({ kind: 'tax', name: `State Disability (${state})`, amount: toAmountString(sdi), taxTracking: 'sdi' });
    }

    // State income tax withholding for the work state (year-keyed engine, statePayrollTax.ts),
    // posted to the company's State Withholding payroll item (its liability account) when set up.
    if (!hasTaxYearTable(year)) {
      notes.push(`Federal withholding tables for ${year} are not in this version; the nearest year's figures were used. Check the amounts before paying.`);
    }
    /** State income tax the formula gave for this check, before extra withholding (Yonkers). */
    let stateFormulaTax: Dec | null = null;
    if (state) {
      let sw;
      try {
        sw = calculateStateWithholding({
          state,
          year,
          wagesPerPeriod: incomeTaxWages,
          ficaWagesPerPeriod: ficaWages,
          ficaTaxPerPeriod: Money.of(withholding.socialSecurity).plus(Money.of(withholding.medicare)),
          periodsPerYear,
          stateW4: (w4 as Record<string, unknown>).stateW4 as StateW4 | undefined,
          // A state that changed its figures part-way through the year (Georgia, Ohio, Utah,
          // Virginia) needs the check's own dates to pick the right set.
          payDate: input.payDate,
          periodStart: input.periodStart ?? null,
          // Colorado's DR 1098 subtracts an amount by the federal W-4 filing status when DR 0004
          // Line 2 is blank; the same status the federal withholding above used.
          federalFilingStatus: input.filingStatus ?? normalizeFilingStatus(w4.filingStatus),
        });
      } catch (err) {
        throw validation(err instanceof Error ? err.message : 'The state withholding could not be calculated.');
      }
      // The state's "local taxes are not calculated" reminder is dropped once the employee has
      // a local tax of that state set up.
      const hasLocalSetup = (((w4 as { localTaxes?: LocalTaxSetup[] | null }).localTaxes ?? []) as LocalTaxSetup[]).some(
        (t) => t?.state === state,
      );
      const localReminder = stateInfo(state)?.localNote;
      notes.push(...sw.notes.filter((n) => !(hasLocalSetup && n === localReminder)));
      if (sw.method === 'formula') {
        const extra = (w4 as { stateW4?: StateW4 }).stateW4?.extraWithholding;
        stateFormulaTax = Money.of(sw.amount).minus(extra != null && extra !== '' ? Money.of(extra) : 0);
      }
      if (Money.gt(sw.amount, 0)) {
        const stateItem = await stateWithholdingItem(ctx);
        if (stateItem) itemMap.set(stateItem.id, stateItem);
        taxLines.push({
          kind: 'tax',
          name: `State Withholding (${state})`,
          amount: sw.amount,
          payrollItemId: stateItem?.id ?? null,
          taxTracking: 'state_withholding',
        });
      }
    }

    // City / county income taxes set up on the employee (localPayrollTax.ts): one line per place,
    // posted to the company's local tax payroll item (its liability account) when there is one.
    const localTaxes = ((w4 as { localTaxes?: LocalTaxSetup[] | null }).localTaxes ?? []) as LocalTaxSetup[];
    if (Array.isArray(localTaxes) && localTaxes.length > 0) {
      const localItems = await localTaxItems(ctx);
      for (const setup of localTaxes) {
        let lw;
        try {
          lw = calculateLocalWithholding({
            setup,
            payDate: input.payDate,
            incomeTaxWagesPerPeriod: incomeTaxWages,
            ficaWagesPerPeriod: ficaWages,
            grossPerPeriod: gross,
            periodsPerYear,
            stateTaxPerPeriod: stateFormulaTax,
            stateW4: (w4 as { stateW4?: StateW4 }).stateW4 ?? null,
            // Covington and Florence stop the tax at the year's Social Security wage limit.
            ytdWagesBefore: ytdBefore,
          });
        } catch (err) {
          throw validation(err instanceof Error ? err.message : 'The local tax could not be calculated.');
        }
        notes.push(...lw.notes);
        if (!Money.gt(lw.amount, 0)) continue;
        // The item named for the place, else the company's only / first local tax item.
        const wanted = lw.name.toLowerCase();
        const localItem = localItems.find((i) => i.name.toLowerCase().includes(wanted)) ?? localItems[0] ?? null;
        if (localItem) itemMap.set(localItem.id, localItem);
        taxLines.push({
          kind: 'tax',
          name: localTaxLineName(lw.name),
          amount: lw.amount,
          payrollItemId: localItem?.id ?? null,
          taxTracking: 'local_tax',
        });
      }
    }

    if (!callerSuppliedEmployerTaxes) employerTaxLines = await computeEmployerTaxLines();

    // --- Per-item overrides (QB: type over a calculated tax on the paycheck). Matched by the
    // item's tax tracking type — never by free-text name. ---
    if (overrides.length > 0) {
      const seenTracking = new Set<string>();
      for (const o of overrides) {
        const item = itemFor(o.payrollItemId)!;
        const amount = Money.round2(o.amount);
        if (amount.isNegative()) throw validation(`The ${item.name} amount cannot be negative.`);
        const tr = itemTracking(item);
        const isEmployee = item.kind === 'tax' && isEmployeeTaxTracking(tr);
        const isEmployer = item.kind === 'employer_contribution' && isEmployerTaxTracking(tr);
        if (!tr || (!isEmployee && !isEmployer)) {
          throw validation(
            `"${item.name}" isn't a payroll tax item. Only tax items (withholding, Social Security, Medicare, FUTA, SUI and similar) can override a calculated tax.`,
          );
        }
        if (seenTracking.has(tr)) {
          throw validation(`Only one override is allowed for ${TAX_TRACKING_LABELS[tr]}.`);
        }
        seenTracking.add(tr);
        const list = isEmployee ? taxLines : (employerTaxLines ??= []);
        // Several lines can share a type (two local taxes): the one posted to this item first.
        const own = list.findIndex((l) => l.taxTracking === tr && l.payrollItemId === item.id);
        const idx = own >= 0 ? own : list.findIndex((l) => l.taxTracking === tr);
        const line: PaycheckLineInput = {
          kind: isEmployee ? 'tax' : 'employer_contribution',
          // Keep the engine's standard name (it carries the state code, e.g. "(CA)").
          name: idx >= 0 ? list[idx].name : item.name,
          amount: toAmountString(amount),
          payrollItemId: item.id,
          taxTracking: tr,
        };
        if (idx >= 0) list[idx] = line;
        else list.push(line);
      }
    }

    taxLines = taxLines.filter((t) => Money.gt(t.amount, 0));
    if (employerTaxLines) employerTaxLines = employerTaxLines.filter((t) => Money.gt(t.amount, 0));
  }

  // Caller-supplied employer taxes always win; explicit [] means "no employer taxes".
  // When employee taxes were typed in but employerTaxes was omitted, the employer taxes are
  // still calculated (QB: employer FICA / FUTA / SUI are never silently skipped).
  employerTaxLines ??= callerSuppliedEmployerTaxes
    ? input.employerTaxes!.map((t) => ({ ...t, taxTracking: employerTracking(t) }))
    : await computeEmployerTaxLines();

  let totalEmployerTaxes = Money.zero();
  for (const t of employerTaxLines) {
    const amt = Money.of(t.amount);
    if (amt.isNegative()) throw validation(`Employer tax line "${t.name}" cannot be negative.`);
    totalEmployerTaxes = totalEmployerTaxes.plus(amt);
  }

  let totalTaxes = Money.zero();
  for (const t of taxLines) {
    const amt = Money.of(t.amount);
    if (amt.isNegative()) throw validation(`Tax line "${t.name}" cannot be negative.`);
    totalTaxes = totalTaxes.plus(amt);
  }

  let totalDeductions = Money.zero();
  for (const d of deductionLines) {
    const amt = Money.of(d.amount);
    if (amt.isNegative()) throw validation(`Deduction line "${d.name}" cannot be negative.`);
    totalDeductions = totalDeductions.plus(amt);
  }

  const netPay = Money.round2(gross.minus(totalTaxes).minus(totalDeductions));
  if (netPay.isNegative()) {
    throw validation('Net pay cannot be negative — taxes + deductions exceed gross pay.');
  }

  // --- Resolve GL accounts ---
  const { payrollExpenseId, payrollLiabId, checkingId } = await payrollDefaultAccounts(ctx);

  // Employer payroll taxes post to 6510 Payroll Tax Expense when the company has one,
  // otherwise fall back to 6500 Payroll Expense (the default COA has no 6510).
  let payrollTaxExpenseId = payrollExpenseId;
  if (totalEmployerTaxes.greaterThan(0)) {
    try {
      payrollTaxExpenseId = await accountIdByCode(ctx, '6510');
    } catch {
      payrollTaxExpenseId = payrollExpenseId;
    }
  }

  const lineState = stateCodeFromPaycheckLines([...taxLines, ...employerTaxLines]);
  const workState = callerSuppliedTaxes
    ? lineState ?? employeeWorkState(employee)
    : employeeWorkState(employee) ?? lineState;

  return {
    employee,
    gross,
    totalTaxes,
    totalDeductions,
    totalEmployerTaxes,
    netPay,
    earningLines,
    taxLines,
    deductionLines,
    employerTaxLines,
    wages: {
      gross: toAmountString(gross),
      incomeTaxWages: toAmountString(incomeTaxWages),
      ficaWages: toAmountString(ficaWages),
    },
    itemFor,
    notes,
    accountsUsed: { payrollExpenseId, payrollTaxExpenseId, payrollLiabId, checkingId },
    periodsPerYear,
    workState,
  };
}

/** The company's active State Withholding tax item (tax tracking 'state_withholding'), if any. */
async function stateWithholdingItem(ctx: ServiceContext): Promise<PayrollItem | null> {
  const rows = await ctx.db
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.companyId, ctx.companyId),
        eq(payrollItems.kind, 'tax'),
        eq(payrollItems.taxTracking, 'state_withholding'),
        eq(payrollItems.isActive, true),
      ),
    );
  return rows.find((r) => r.name.toLowerCase() === 'state withholding') ?? rows[0] ?? null;
}

/** The company's active local tax items (tax tracking 'local_tax'), oldest first. */
async function localTaxItems(ctx: ServiceContext): Promise<PayrollItem[]> {
  return ctx.db
    .select()
    .from(payrollItems)
    .where(
      and(
        eq(payrollItems.companyId, ctx.companyId),
        eq(payrollItems.kind, 'tax'),
        eq(payrollItems.taxTracking, 'local_tax'),
        eq(payrollItems.isActive, true),
      ),
    )
    .orderBy(payrollItems.createdAt);
}

/** The paycheck_lines rows for a prepared check. */
function paycheckLineRows(prep: PreparedPaycheck, paycheckId: string) {
  // Garnishment-item lines persist as kind 'deduction' (the ITEM's kind carries the
  // garnishment semantics) so stubs / W-2 / YTD groupings keep working.
  return [
    ...prep.earningLines.map((e) => ({ paycheckId, ...e, taxTracking: null })),
    ...prep.taxLines.map((t) => ({
      paycheckId,
      kind: 'tax' as const,
      name: t.name,
      amount: toAmountString(Money.of(t.amount)),
      payrollItemId: t.payrollItemId ?? null,
      taxTracking: t.taxTracking ?? null,
    })),
    ...prep.deductionLines.map((d) => ({
      paycheckId,
      kind: 'deduction' as const,
      name: d.name,
      amount: toAmountString(Money.of(d.amount)),
      payrollItemId: d.payrollItemId ?? null,
      taxTracking: d.taxTracking ?? 'none',
    })),
    ...prep.employerTaxLines.map((t) => ({
      paycheckId,
      kind: 'employer_contribution' as const,
      name: t.name,
      amount: toAmountString(Money.of(t.amount)),
      payrollItemId: t.payrollItemId ?? null,
      taxTracking: t.taxTracking ?? null,
    })),
  ];
}

/**
 * Build and post the balanced journal entry for a prepared check. Each line posts to its
 * payroll item's mapped account when set, otherwise to the legacy defaults:
 *
 *   Dr item.expense ?? 6500       = earning amounts (sum = grossPay)
 *   Dr item.expense ?? 6510/6500  = employer taxes               (only if > 0)
 *   Cr item.liability ?? 2300     = taxes + deductions           (only if > 0)
 *   Cr item.liability ?? 2300     = employer taxes               (only if > 0)
 *   Cr 1000 Checking              = netPay
 *
 * Proof: grossPay = netPay + totalTaxes + totalDeductions, and employer taxes appear once as
 * a debit and once as a credit.
 */
async function postPaycheckEntry(
  tx: ServiceContext,
  prep: PreparedPaycheck,
  paycheckId: string,
  payDate: Date,
  bankAccountId?: string | null,
  /** Check number already stamped on the paycheck (Print Checks); default: the id prefix. */
  checkNumber?: string | null,
) {
  const { employee, itemFor } = prep;
  const { payrollExpenseId, payrollTaxExpenseId, payrollLiabId, checkingId } = prep.accountsUsed;
  const fullName = `${employee.firstName} ${employee.lastName}`;
  const payDateStr = payDate.toISOString().slice(0, 10);

  const sumInto = (map: Map<string, Dec>, key: string, amt: Dec) =>
    map.set(key, (map.get(key) ?? Money.zero()).plus(amt));

  const wageDebits = new Map<string, Dec>();
  for (const e of prep.earningLines) {
    const item = itemFor(e.payrollItemId);
    sumInto(wageDebits, item?.expenseAccountId ?? payrollExpenseId, Money.of(e.amount));
  }
  const withholdingCredits = new Map<string, Dec>();
  for (const t of prep.taxLines) {
    const item = itemFor(t.payrollItemId);
    sumInto(withholdingCredits, item?.liabilityAccountId ?? payrollLiabId, Money.of(t.amount));
  }
  for (const d of prep.deductionLines) {
    const item = itemFor(d.payrollItemId);
    sumInto(withholdingCredits, item?.liabilityAccountId ?? payrollLiabId, Money.of(d.amount));
  }
  const employerDebits = new Map<string, Dec>();
  const employerCredits = new Map<string, Dec>();
  for (const t of prep.employerTaxLines) {
    const item = itemFor(t.payrollItemId);
    const amt = Money.of(t.amount);
    sumInto(employerDebits, item?.expenseAccountId ?? payrollTaxExpenseId, amt);
    sumInto(employerCredits, item?.liabilityAccountId ?? payrollLiabId, amt);
  }

  const postingLines: Array<{ accountId: string; debit?: string; credit?: string; memo?: string }> = [];
  for (const [accountId, amt] of wageDebits) {
    if (amt.greaterThan(0)) {
      postingLines.push({ accountId, debit: toAmountString(amt), memo: `Payroll — ${fullName} (${payDateStr})` });
    }
  }
  for (const [accountId, amt] of withholdingCredits) {
    if (amt.greaterThan(0)) {
      postingLines.push({ accountId, credit: toAmountString(amt), memo: `Taxes & deductions — ${fullName}` });
    }
  }
  for (const [accountId, amt] of employerDebits) {
    if (amt.greaterThan(0)) {
      postingLines.push({ accountId, debit: toAmountString(amt), memo: `Employer payroll taxes — ${fullName}` });
    }
  }
  for (const [accountId, amt] of employerCredits) {
    if (amt.greaterThan(0)) {
      postingLines.push({ accountId, credit: toAmountString(amt), memo: `Employer payroll taxes payable — ${fullName}` });
    }
  }
  if (prep.netPay.greaterThan(0)) {
    postingLines.push({
      accountId: bankAccountId ?? checkingId,
      credit: toAmountString(prep.netPay),
      memo: `Net pay — ${fullName}`,
    });
  }

  return postJournalEntry(tx, {
    date: payDate,
    description: `Payroll — ${fullName}`,
    reference: checkNumber?.trim() || paycheckId.slice(0, 8),
    sourceRef: `paycheck:${paycheckId}`,
    lines: postingLines,
  });
}

/**
 * Calculate a paycheck exactly as runPaycheck would (same engine as pay runs) WITHOUT saving or
 * posting anything — QB's paycheck preview. Lines carry their tax tracking type and payroll
 * item so the UI can show and override each calculated tax by item.
 */
export async function previewPaycheck(ctx: ServiceContext, input: RunPaycheckInput) {
  const prep = await preparePaycheck(ctx, input);
  const lines = paycheckLineRows(prep, '').map(({ paycheckId: _ignored, ...l }) => l);
  return {
    employeeId: input.employeeId,
    payDate: input.payDate,
    grossPay: toAmountString(prep.gross),
    totalTaxes: toAmountString(prep.totalTaxes),
    totalDeductions: toAmountString(prep.totalDeductions),
    totalEmployerTaxes: toAmountString(prep.totalEmployerTaxes),
    netPay: toAmountString(prep.netPay),
    wages: prep.wages,
    lines,
    notes: prep.notes,
  };
}

export async function runPaycheck(ctx: ServiceContext, input: RunPaycheckInput) {
  // --- Calculate AND persist in a single transaction --- the YTD wages the wage bases (Social
  // Security, FUTA, SUI, Additional Medicare) are applied against must be read in the same
  // transaction that posts the check, or two checks entered at once both use the room left
  // under the base.
  return inTransaction(ctx, async (tx) => {
    const prep = await preparePaycheck(tx, input);
    // Read before this check is inserted: only checks paid earlier count. Every caller (Run
    // Payroll on Employees, POST /api/payroll for agents and the API, a pay run) is told.
    const secondCheck = await samePayDateWarning(tx, input.employeeId, input.payDate);
    // Print later puts the check straight into the Print Checks queue (lib/services/printQueue.ts
    // lists paychecks.toPrint). A $0 net check has nothing to print, as queuePaychecks says.
    const toPrint = input.toPrint === true && prep.netPay.greaterThan(0);
    // 1) Insert paycheck header.
    const [paycheck] = await tx.db
      .insert(paychecks)
      .values({
        companyId: tx.companyId,
        employeeId: input.employeeId,
        payDate: input.payDate,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        grossPay: toAmountString(prep.gross),
        totalTaxes: toAmountString(prep.totalTaxes),
        totalDeductions: toAmountString(prep.totalDeductions),
        netPay: toAmountString(prep.netPay),
        payRunId: input.payRunId ?? null,
        entryType: 'paycheck',
        periodsPerYear: prep.periodsPerYear,
        workState: prep.workState,
        toPrint,
        // postedEntryId set below
      })
      .returning();

    // 2) Insert paycheck lines (itemized earnings + taxes + deductions + employer taxes).
    const lineValues = paycheckLineRows(prep, paycheck.id);
    if (lineValues.length > 0) {
      await tx.db.insert(paycheckLines).values(lineValues);
    }

    // 3) Post the balanced journal entry.
    const entry = await postPaycheckEntry(tx, prep, paycheck.id, input.payDate);

    // 4) Stamp postedEntryId.
    const [updated] = await tx.db
      .update(paychecks)
      .set({ postedEntryId: entry.id })
      .where(eq(paychecks.id, paycheck.id))
      .returning();

    // 5) Audit trail.
    await writeAudit(tx, {
      action: 'create',
      entityType: 'paycheck',
      entityId: paycheck.id,
      newValues: {
        employeeId: input.employeeId,
        payDate: input.payDate,
        grossPay: toAmountString(prep.gross),
        netPay: toAmountString(prep.netPay),
        postedEntryId: entry.id,
        ...(toPrint ? { toPrint: true } : {}),
      },
    });

    return { ...updated, lines: lineValues, notes: prep.notes, ...(secondCheck ? { warning: secondCheck } : {}) };
  });
}

// ---------------------------------------------------------------------------
// Edit a paycheck (sanctioned void + repost)
// ---------------------------------------------------------------------------

// An edit does not move the check in or out of the print queue: Print Checks does (reprint).
export type EditPaycheckInput = Omit<RunPaycheckInput, 'employeeId' | 'payRunId' | 'toPrint'>;

/**
 * Edit a posted paycheck in place (QB "Edit Paycheck"). Same sanctioned pattern as
 * updateBill / updateInvoice, all inside ONE transaction:
 *   1. Void the check's current journal entry — voidJournalEntry refuses (CONFLICT) when a
 *      line was cleared in a COMPLETED bank reconciliation, and PERIOD_CLOSED when the old
 *      date is in a closed period.
 *   2. Replace the paycheck lines and header amounts (id, employee, pay run kept).
 *   3. Post a fresh balanced entry (the new date's period must be open) and re-stamp
 *      postedEntryId.
 *   4. Audit old → new values.
 * The recomputation excludes the check itself from YTD, so wage-base limits stay correct.
 * Only real paychecks are edited here; YTD / liability adjustments have their own editor.
 */
export async function editPaycheck(ctx: ServiceContext, paycheckId: string, input: EditPaycheckInput) {
  const [existing] = await ctx.db
    .select()
    .from(paychecks)
    .where(and(eq(paychecks.id, paycheckId), eq(paychecks.companyId, ctx.companyId)));
  if (!existing) throw notFound('Paycheck');
  if (existing.voidedAt) throw new ServiceError('CONFLICT', 'A voided paycheck cannot be edited.');
  if (existing.entryType !== 'paycheck') {
    throw validation('This is a payroll adjustment, not a paycheck. Edit it from the adjustments list.');
  }

  return inTransaction(ctx, async (tx) => {
    const [pc] = await tx.db
      .select()
      .from(paychecks)
      .where(and(eq(paychecks.id, paycheckId), eq(paychecks.companyId, tx.companyId)));
    if (!pc) throw notFound('Paycheck');
    if (pc.voidedAt) throw new ServiceError('CONFLICT', 'A voided paycheck cannot be edited.');
    await assertNotCondensed(tx, pc.payDate, pc.postedEntryId, 'paycheck', 'edit');

    // Recalculate at the check's OWN pay frequency (a monthly check must not be re-withheld as if
    // it were biweekly) unless the edit names a new one — inside the transaction, so the YTD
    // wages under the wage bases are the ones this edit commits against.
    const prep = await preparePaycheck(
      tx,
      { ...input, employeeId: pc.employeeId, payRunId: pc.payRunId },
      { excludePaycheckId: paycheckId, allowInactive: true, storedPeriodsPerYear: pc.periodsPerYear },
    );

    const oldLines = await tx.db
      .select()
      .from(paycheckLines)
      .where(eq(paycheckLines.paycheckId, paycheckId));

    // The bank account the check was drawn on: the edit keeps it (the paycheck account preference
    // may have changed since — re-posting to today's default moved an old check between registers).
    let paidFrom: string | null = null;
    if (pc.postedEntryId) {
      const [bankLine] = await tx.db
        .select({ accountId: journalEntryLines.accountId })
        .from(journalEntryLines)
        .innerJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
        .where(
          and(
            eq(journalEntryLines.journalEntryId, pc.postedEntryId),
            eq(accounts.type, 'asset'),
            sql`${journalEntryLines.credit} IS NOT NULL`,
            // The net-pay line (postPaycheckEntry's memo) — a deduction can credit an asset too
            // (an employee-advance repayment), which is not the account the check was drawn on.
            sql`${journalEntryLines.memo} LIKE ${'Net pay —%'}`,
          ),
        )
        .limit(1);
      paidFrom = bankLine?.accountId ?? null;
    }

    // 1) Void the old posting (reconciliation + closed-period guards live here).
    if (pc.postedEntryId) await voidJournalEntry(tx, pc.postedEntryId);
    else {
      await recordClosingDateException(tx, await assertPeriodOpen(tx, pc.payDate, { movable: false }), {
        entryId: pc.id,
        operation: 'edit',
        transactionDate: pc.payDate,
        sourceRef: `paycheck:${pc.id}`,
      });
    }

    // 2) Replace lines + header.
    await tx.db.delete(paycheckLines).where(eq(paycheckLines.paycheckId, paycheckId));
    const lineValues = paycheckLineRows(prep, paycheckId);
    if (lineValues.length > 0) await tx.db.insert(paycheckLines).values(lineValues);

    // 3) Re-post.
    // A printed paycheck keeps its check number on the re-posted entry (registers show it).
    const entry = await postPaycheckEntry(tx, prep, paycheckId, input.payDate, paidFrom, pc.checkNumber);
    const [updated] = await tx.db
      .update(paychecks)
      .set({
        payDate: input.payDate,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        grossPay: toAmountString(prep.gross),
        totalTaxes: toAmountString(prep.totalTaxes),
        totalDeductions: toAmountString(prep.totalDeductions),
        netPay: toAmountString(prep.netPay),
        periodsPerYear: prep.periodsPerYear,
        workState: prep.workState,
        postedEntryId: entry.id,
      })
      .where(eq(paychecks.id, paycheckId))
      .returning();

    await writeAudit(tx, {
      action: 'update',
      entityType: 'paycheck',
      entityId: paycheckId,
      oldValues: {
        payDate: pc.payDate,
        grossPay: pc.grossPay,
        netPay: pc.netPay,
        postedEntryId: pc.postedEntryId,
        lines: oldLines.map((l) => ({ kind: l.kind, name: l.name, amount: l.amount })),
      },
      newValues: {
        payDate: input.payDate,
        grossPay: updated.grossPay,
        netPay: updated.netPay,
        postedEntryId: entry.id,
        lines: lineValues.map((l) => ({ kind: l.kind, name: l.name, amount: l.amount })),
      },
    });

    // Said only when what the check withheld (or the employer owes on it) changed.
    const liabilityNotice =
      liabilityLinesKey(oldLines) !== liabilityLinesKey(lineValues) ? await liabilitiesPaidNotice(tx, pc.payDate, 'changed') : null;
    return { ...updated, lines: lineValues, ...(liabilityNotice ? { liabilityNotice } : {}) };
  });
}

/** One paycheck with its lines (for the edit form). */
export async function getPaycheck(ctx: ServiceContext, paycheckId: string) {
  const [pc] = await ctx.db
    .select()
    .from(paychecks)
    .where(and(eq(paychecks.id, paycheckId), eq(paychecks.companyId, ctx.companyId)));
  if (!pc) throw notFound('Paycheck');
  const lines = await ctx.db.select().from(paycheckLines).where(eq(paycheckLines.paycheckId, paycheckId));
  return { ...pc, lines };
}

// ---------------------------------------------------------------------------
// State payroll tax settings + workers comp lookups (rows managed in payrollAdjustments.ts)
// ---------------------------------------------------------------------------

/** The company's SUI/SDI settings for a state and year (latest earlier year as fallback). */
export async function stateSettingsFor(ctx: ServiceContext, state: string, year: number) {
  const rows = await ctx.db
    .select()
    .from(payrollStateSettings)
    .where(
      and(
        eq(payrollStateSettings.companyId, ctx.companyId),
        eq(payrollStateSettings.state, state.toUpperCase()),
        lte(payrollStateSettings.year, year),
      ),
    )
    .orderBy(desc(payrollStateSettings.year))
    .limit(1);
  return rows[0] ?? null;
}

async function workersCompFor(ctx: ServiceContext, id: string | null) {
  if (!id) return null;
  const [row] = await ctx.db
    .select()
    .from(workersCompCodes)
    .where(and(eq(workersCompCodes.id, id), eq(workersCompCodes.companyId, ctx.companyId)));
  return row && row.isActive ? row : null;
}

// ---------------------------------------------------------------------------
// Time -> payroll link
// ---------------------------------------------------------------------------

/**
 * Unbilled-to-payroll time entries for an employee within a pay period.
 *
 * NOTE on "approved": the app has no time-approval workflow column, so every
 * entry of the employee in the window that has NOT already been consumed by a
 * paycheck counts. Consumption is tracked via the `[payroll:<paycheckId>]` tag
 * in the entry description (time_entries has no paycheck FK — see
 * markTimeEntriesPaidInPayroll in timeTracking.ts). Billable-to-customer status
 * is independent: time can be both billed to a customer and paid to the employee.
 */
export async function unpaidTimeForPayroll(
  ctx: ServiceContext,
  opts: { employeeId: string; periodStart: Date; periodEnd: Date },
) {
  const rows = await ctx.db
    .select()
    .from(timeEntries)
    .where(
      and(
        eq(timeEntries.companyId, ctx.companyId),
        eq(timeEntries.employeeId, opts.employeeId),
        gte(timeEntries.date, opts.periodStart),
        // The whole last day of the period (an entry saved with a time of day was left out).
        lt(timeEntries.date, new Date(Date.UTC(opts.periodEnd.getUTCFullYear(), opts.periodEnd.getUTCMonth(), opts.periodEnd.getUTCDate() + 1))),
      ),
    )
    .orderBy(timeEntries.date);

  const entries = rows.filter((r) => !(r.description ?? '').includes(PAYROLL_PAID_TAG));
  const totalHours = entries.reduce((s, e) => s.plus(Money.of(e.hours)), Money.zero());
  return { entries, totalHours: totalHours.toFixed(2) };
}

// ---------------------------------------------------------------------------
// Pay runs (batch payroll)
// ---------------------------------------------------------------------------

export interface PayRunEmployeeInput {
  employeeId: string;
  /** Hours for hourly employees (required unless time is pulled). Ignored when `amount` is set. */
  hours?: string | number | null;
  /** Override gross for this check (wins over hours x rate and the salary default). */
  amount?: string | number | null;
  /** Itemized deductions; lines may carry payrollItemId (pre-tax / garnishment / GL mapping). */
  deductions?: PaycheckLineInput[];
  /**
   * Earning payroll item of the check's wage line: the wages debit its expense account instead
   * of the default payroll expense account. Null or omitted: the default account.
   */
  payrollItemId?: string | null;
  /**
   * Time entries pulled into this check. For an hourly employee, hours = sum of entry hours,
   * paid at the employee's pay rate (the hourly earning line); a salaried employee is paid the
   * period's salary. Entries are tagged
   * `[payroll:<paycheckId>]` after the check posts so they cannot be paid twice.
   */
  timeEntryIds?: string[];
}

/**
 * What to tell the caller of runPaycheck (and so of a pay run) when the employee already has a
 * paycheck (not voided) for the same pay date. The Pay Runs screen leaves an employee it just paid
 * unticked and names anyone being paid twice before it runs (REVIEW-TODO F3), but a single
 * paycheck, an API or an agent caller was told nothing. A second check on one day can be right
 * (a separate bonus check), so it is a warning on the result, never a refusal. Null when there is
 * no earlier check that day.
 */
async function samePayDateWarning(tx: ServiceContext, employeeId: string, payDate: Date): Promise<string | null> {
  // The whole calendar day of the pay date, as liabilitiesPaidNotice reads dates.
  const from = new Date(Date.UTC(payDate.getUTCFullYear(), payDate.getUTCMonth(), payDate.getUTCDate()));
  const to = new Date(Date.UTC(payDate.getUTCFullYear(), payDate.getUTCMonth(), payDate.getUTCDate() + 1));
  const earlier = await tx.db
    .select({ netPay: paychecks.netPay })
    .from(paychecks)
    .where(
      and(
        eq(paychecks.companyId, tx.companyId),
        eq(paychecks.employeeId, employeeId),
        // Year-to-date and liability adjustments are not checks paid to the employee.
        eq(paychecks.entryType, 'paycheck'),
        isNull(paychecks.voidedAt),
        gte(paychecks.payDate, from),
        lt(paychecks.payDate, to),
      ),
    )
    .orderBy(paychecks.createdAt);
  if (!earlier.length) return null;
  const day = from.toISOString().slice(0, 10);
  const nets = earlier.map((p) => toAmountString(Money.of(p.netPay))).join(', ');
  const what = earlier.length === 1 ? `a paycheck dated ${day} (net pay ${nets})` : `${earlier.length} paychecks dated ${day} (net pay ${nets})`;
  return (
    `This employee already had ${what}, so this is a second paycheck for the same pay date. ` +
    "If it was not meant, void it from the employee's paychecks under Employees & payroll."
  );
}

export interface CreatePayRunInput {
  payDate: Date;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  memo?: string | null;
  /** Pay periods per year used for salary defaults and withholding (default 26). */
  periodsPerYear?: number;
  /** Print later: every check that posts waits in Print Checks for its number (runPaycheck). */
  toPrint?: boolean;
  employees: PayRunEmployeeInput[];
}

export interface PayRunEmployeeResult {
  employeeId: string;
  employeeName: string;
  ok: boolean;
  paycheckId?: string;
  grossPay?: string;
  netPay?: string;
  error?: string;
  /** Non-fatal issue: the check posted, but it is the employee's second for this pay date (samePayDateWarning). */
  warning?: string;
  /** Calculation notes (state withholding not set up, nearest-year tables, local taxes). */
  notes?: string[];
  /** The check is waiting in Print Checks (the run asked for Print later and it has net pay). */
  toPrint?: boolean;
}

/**
 * Batch payroll: one pay_runs row + runPaycheck per selected employee.
 * Deliberately NOT all-or-nothing — each employee posts independently; failures
 * are recorded per employee and reported in `results` (QB-style "Create Paychecks"
 * behavior, so one bad record doesn't block the whole run).
 *
 * Defaults per employee when no override is given:
 *   hourly:     hours (input.hours, or pulled time; refused when neither) x payRate
 *   salary:     payRate / periodsPerYear (annual salary spread per period), pulled time or not
 *   commission: requires an explicit amount
 * Pulled time entries are marked as used by the check for every pay type.
 * Withholding uses the employee's W-4 filing status and is auto-computed.
 * With toPrint (Print later) every check that posts with net pay waits in Print Checks.
 */
export async function createPayRun(ctx: ServiceContext, input: CreatePayRunInput) {
  if (!(input.payDate instanceof Date) || isNaN(input.payDate.getTime())) {
    throw validation('A valid pay date is required.');
  }
  if (!input.employees || input.employees.length === 0) {
    throw validation('Select at least one employee for the pay run.');
  }
  const seen = new Set<string>();
  for (const e of input.employees) {
    if (seen.has(e.employeeId)) {
      throw validation('Each employee may appear only once per pay run.');
    }
    seen.add(e.employeeId);
  }
  // Salary defaults and withholding use the run's frequency, else the company pay period.
  const periodsPerYear = await resolvePeriodsPerYear(ctx, input.periodsPerYear);

  // The header row is created inside the FIRST employee transaction that posts a paycheck, so it
  // commits (or rolls back) with that check: a run where every check is refused leaves no empty
  // pay run behind. Each employee still posts in its own transaction; later checks attach to the
  // committed header via paychecks.pay_run_id.
  let run = null as typeof payRuns.$inferSelect | null;
  const ensureRun = async (tx: ServiceContext) => {
    if (run) return run;
    const [created] = await tx.db
      .insert(payRuns)
      .values({
        companyId: tx.companyId,
        payDate: input.payDate,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        memo: input.memo?.trim() || null,
      })
      .returning();
    await writeAudit(tx, {
      action: 'create',
      entityType: 'pay_run',
      entityId: created.id,
      newValues: { payDate: input.payDate, employees: input.employees.length, ...(input.toPrint ? { toPrint: true } : {}) },
    });
    run = created;
    return created;
  };

  const results: PayRunEmployeeResult[] = [];
  let firstFailure: unknown = null;

  for (const empInput of input.employees) {
    let employeeName = empInput.employeeId;
    // If this employee's transaction creates the header and then rolls back, so does the header.
    const runBefore = run;
    try {
      // One transaction per employee: the "time not paid yet" check, the paycheck and the time
      // tags commit together, so two pay runs at once cannot both pay the same hours.
      const result = await inTransaction(ctx, async (tx) => {
        const employee = await getEmployee(tx, empInput.employeeId);
        employeeName = `${employee.firstName} ${employee.lastName}`;

        // --- Pulled time entries: validate ownership + unpaid, sum hours ---
        let timeHours: ReturnType<typeof Money.zero> | null = null;
        const timeEntryIds = [...new Set(empInput.timeEntryIds ?? [])];
        if (timeEntryIds.length > 0) {
          const rows = await tx.db
            .select()
            .from(timeEntries)
            .where(
              and(
                eq(timeEntries.companyId, tx.companyId),
                inArray(timeEntries.id, timeEntryIds),
              ),
            );
          if (rows.length !== timeEntryIds.length) throw notFound('Time entry');
          for (const r of rows) {
            if (r.employeeId !== employee.id) {
              throw validation('Time entry belongs to a different employee.');
            }
            if ((r.description ?? '').includes(PAYROLL_PAID_TAG)) {
              throw validation('Time entry was already paid on a previous paycheck.');
            }
            // Pulled time belongs to this pay period (whole calendar days).
            const day = r.date.toISOString().slice(0, 10);
            if (input.periodStart && day < input.periodStart.toISOString().slice(0, 10)) {
              throw validation(`Time entry dated ${day} is before this pay period.`);
            }
            if (input.periodEnd && day > input.periodEnd.toISOString().slice(0, 10)) {
              throw validation(`Time entry dated ${day} is after this pay period.`);
            }
          }
          timeHours = rows.reduce((s, r) => s.plus(Money.of(r.hours)), Money.zero());
        }

        // --- Default earnings ---
        // Pulled time sets the HOURS of an hourly check only. A salaried employee's pay is the
        // salary for the period whatever the timesheet says (hours x the ANNUAL salary paid
        // $2,080,000 for a 40-hour week); a commission check still needs its amount. The time is
        // marked as used by the check either way.
        const earnings: EarningLineInput[] = [];
        // The wage item picked on the pay run line decides which expense account the wages hit.
        const payrollItemId = empInput.payrollItemId || null;
        if (empInput.amount != null && empInput.amount !== '') {
          earnings.push({ kind: 'regular', amount: empInput.amount, payrollItemId });
        } else if (employee.payType === 'hourly') {
          // No hours, no amount and no pulled time: refused, never a hidden 80 hours (a cleared
          // hours box — "not this week" — used to post a full two-week check).
          if (timeHours == null && (empInput.hours == null || String(empInput.hours).trim() === '')) {
            throw validation(`${employee.firstName} ${employee.lastName}: enter the hours worked (or an amount), or leave this employee out of the pay run.`);
          }
          const hours = timeHours ?? Money.of(empInput.hours!);
          earnings.push({
            kind: 'regular',
            hours: hours.toFixed(2),
            rate: employee.payRate,
            payrollItemId,
          });
        } else if (employee.payType === 'salary') {
          const perPeriod = Money.round2(Money.div(employee.payRate, periodsPerYear));
          earnings.push({ kind: 'regular', amount: toAmountString(perPeriod), payrollItemId });
        } else {
          throw validation('Commission employees need an explicit amount.');
        }

        // Withholding follows the employee's W-4 (filing status incl. head of household,
        // Steps 2-4 or pre-2020 allowances) — runPaycheck reads it from the employee row.
        const paycheck = await runPaycheck(tx, {
          employeeId: employee.id,
          payDate: input.payDate,
          periodStart: input.periodStart ?? null,
          periodEnd: input.periodEnd ?? null,
          earnings,
          deductions: empInput.deductions ?? [],
          periodsPerYear,
          payRunId: (await ensureRun(tx)).id,
          toPrint: input.toPrint === true,
        });

        const done: PayRunEmployeeResult = {
          employeeId: employee.id,
          employeeName,
          ok: true,
          paycheckId: paycheck.id,
          grossPay: paycheck.grossPay,
          netPay: paycheck.netPay,
          // runPaycheck read it in this transaction before the check posted (samePayDateWarning).
          ...(paycheck.warning ? { warning: paycheck.warning } : {}),
          ...(paycheck.notes.length ? { notes: paycheck.notes } : {}),
          ...(paycheck.toPrint ? { toPrint: true } : {}),
        };

        // Tag pulled time entries AFTER the check posts (in the same transaction).
        // A failure to mark them rolls this employee's check back: left unmarked, the same hours were
        // offered — and paid — again on the next run.
        if (timeEntryIds.length > 0) await markTimeEntriesPaidInPayroll(tx, timeEntryIds, paycheck.id);
        return done;
      });

      results.push(result);
    } catch (err) {
      run = runBefore;
      results.push({
        employeeId: empInput.employeeId,
        employeeName,
        ok: false,
        error: err instanceof Error ? err.message : 'Unknown error',
      });
      if (!firstFailure) firstFailure = err;
    }
  }

  if (!run) {
    // No paycheck posted: nothing was saved (no header either) — refuse the run as a whole with
    // the first employee's reason (e.g. PERIOD_CLOSED, so the client can offer the closing-date
    // password) and every employee's result in details.
    const first = firstFailure;
    const code = first instanceof ServiceError && first.code !== 'INTERNAL' ? first.code : 'VALIDATION';
    const reason = results[0]?.error ?? 'No paychecks could be created.';
    throw new ServiceError(code, `No paychecks were created: ${reason}`, { results });
  }
  return { payRun: run, results };
}

export interface PayRunPaycheckSummary {
  id: string;
  employeeId: string;
  employeeName: string;
  grossPay: string;
  netPay: string;
  isVoid: boolean;
}

export interface PayRunSummary {
  id: string;
  payDate: Date;
  periodStart: Date | null;
  periodEnd: Date | null;
  memo: string | null;
  createdAt: Date;
  paychecks: PayRunPaycheckSummary[];
  /** Totals over NON-VOID paychecks in the run. */
  totalGross: string;
  totalNet: string;
}

/** Past pay runs, newest first, each with its paychecks (voided ones flagged). */
export async function listPayRuns(ctx: ServiceContext): Promise<PayRunSummary[]> {
  const runs = await ctx.db
    .select()
    .from(payRuns)
    .where(eq(payRuns.companyId, ctx.companyId))
    .orderBy(desc(payRuns.payDate), desc(payRuns.createdAt));

  const checks = await ctx.db
    .select({
      paycheck: paychecks,
      jeStatus: journalEntries.status,
      firstName: employees.firstName,
      lastName: employees.lastName,
    })
    .from(paychecks)
    .leftJoin(journalEntries, eq(paychecks.postedEntryId, journalEntries.id))
    .innerJoin(employees, eq(paychecks.employeeId, employees.id))
    .where(and(eq(paychecks.companyId, ctx.companyId), isNotNull(paychecks.payRunId)))
    .orderBy(employees.lastName, employees.firstName);

  const byRun = new Map<string, PayRunPaycheckSummary[]>();
  for (const c of checks) {
    const runId = c.paycheck.payRunId!;
    const list = byRun.get(runId) ?? [];
    list.push({
      id: c.paycheck.id,
      employeeId: c.paycheck.employeeId,
      employeeName: `${c.firstName} ${c.lastName}`,
      grossPay: c.paycheck.grossPay,
      netPay: c.paycheck.netPay,
      isVoid:
        c.paycheck.voidedAt != null ||
        (c.paycheck.postedEntryId != null && c.jeStatus !== 'posted'),
    });
    byRun.set(runId, list);
  }

  return runs.map((r) => {
    const pcs = byRun.get(r.id) ?? [];
    const live = pcs.filter((p) => !p.isVoid);
    return {
      id: r.id,
      payDate: r.payDate,
      periodStart: r.periodStart,
      periodEnd: r.periodEnd,
      memo: r.memo,
      createdAt: r.createdAt,
      paychecks: pcs,
      totalGross: toAmountString(
        live.reduce((s, p) => s.plus(Money.of(p.grossPay)), Money.zero()),
      ),
      totalNet: toAmountString(live.reduce((s, p) => s.plus(Money.of(p.netPay)), Money.zero())),
    };
  });
}
