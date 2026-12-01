/**
 * Payroll adjustments + employer state tax setup (wave 2, after-the-fact payroll).
 *
 *  - Mid-year YTD setup (QB "Set Up YTD Amounts"): historical paychecks or per-quarter YTD
 *    summaries per employee, stored as paychecks rows with entryType 'ytd_adjustment' and their
 *    itemized paycheck_lines. They count in W-2 / W-3 / 941 / 940, pay-stub YTD, payroll reports
 *    and the wage-base limits (SS, FUTA, SUI, SDI, Additional Medicare) — see
 *    paycheckCountsCondition in payroll.ts.
 *      affectsAccounts = false (DEFAULT): no GL entry. Use this after a General Ledger import,
 *        which already brought the wages/taxes into the books (posting again would double
 *        count). The rows are excluded from the Payroll Liability Balances report for the
 *        same reason.
 *      affectsAccounts = true: posts a balanced entry exactly like a paycheck
 *        (Dr wages/employer-tax expense, Cr liabilities, Cr bank for net pay).
 *
 *  - Adjust Payroll Liabilities (QB "Adjust Payroll Liabilities"): entryType
 *    'liability_adjustment', signed tax / deduction / employer lines (negative = decrease),
 *    gross and net 0. Optionally posts: Cr (Dr when negative) the item's liability account,
 *    offset to an expense account (default Payroll Tax Expense 6510, else 6500).
 *
 *  - Employer state payroll taxes: per company/state/year SUI employer rate + wage base and
 *    SDI employee rate + wage base (payroll_state_settings). runPaycheck auto-computes
 *    "State Unemployment (XX)" (employer) and "State Disability (XX)" (employee) lines from it.
 *
 *  - Workers' compensation class codes with a rate per $100 of wages; an employee's default
 *    code makes runPaycheck accrue "Workers Compensation (CODE)" as an employer liability.
 *
 * Adjustments are never edited in place: "edit" = void the old row (its GL entry is voided
 * through voidJournalEntry, which enforces closed periods and completed reconciliations) and
 * enter a new one, so the audit trail keeps both.
 */
import { and, asc, desc, eq, inArray, ne } from 'drizzle-orm';
import { assertListDeleteAllowed } from './accountantCopy/guard';
import {
  accounts,
  employees,
  journalEntries,
  paycheckLines,
  paychecks,
  payrollStateSettings,
  workersCompCodes,
} from '@/lib/db/schema';
import { MAX_LEDGER_AMOUNT, Money, toAmountString } from '@/lib/money';
import {
  type ServiceContext,
  inTransaction,
  notFound,
  validation,
  writeAudit,
} from './_base';
import { systemAccountIdByCodeOrNull } from './accountRoles';
import { postJournalEntry, voidJournalEntry, type PostingLine } from './posting';
import { assertPeriodOpen, recordClosingDateException, type PeriodCheck } from './fiscalPeriods';
import { getEmployee, payrollDefaultAccounts } from './payroll';
import { defaultPayrollLiabilityAccountId } from './liabilityPayments';
import { getPayrollItemsByIds, resolveItemTracking, type PayrollItem } from './payrollItems';
import { inferEmployeeTaxTracking, inferEmployerTracking } from './payrollTaxTracking';
import { maskForContext } from './access';
import { isMaskedValue } from '@/lib/permissions/mask';

type Dec = ReturnType<typeof Money.zero>;

export type AdjustmentLineKind = 'earning' | 'tax' | 'deduction' | 'employer_contribution';

export interface AdjustmentLineInput {
  kind: AdjustmentLineKind;
  name: string;
  amount: string | number;
  payrollItemId?: string | null;
}

export interface YtdAdjustmentInput {
  employeeId: string;
  /** Pay date (or the last day of the quarter for a quarterly summary). */
  date: Date;
  periodStart?: Date | null;
  periodEnd?: Date | null;
  memo?: string | null;
  lines: AdjustmentLineInput[];
  /** Post to the GL (default false — the GL import already holds these amounts). */
  affectsAccounts?: boolean;
  /** Account credited with net pay when affectsAccounts (default 1000 Checking). */
  bankAccountId?: string | null;
}

export interface LiabilityAdjustmentInput {
  employeeId: string;
  date: Date;
  memo?: string | null;
  /** Signed amounts: positive increases what is owed, negative decreases it. */
  lines: Array<Omit<AdjustmentLineInput, 'kind'> & { kind: Exclude<AdjustmentLineKind, 'earning'> }>;
  affectsAccounts?: boolean;
  /** Expense account offsetting the liability change (default 6510, else 6500). */
  offsetAccountId?: string | null;
}

const KINDS: AdjustmentLineKind[] = ['earning', 'tax', 'deduction', 'employer_contribution'];

const UNDEPOSITED_FUNDS_CODE = '1050';

async function accountIdByCode(ctx: ServiceContext, code: string): Promise<string | null> {
  // System numbers (1050, 6500, 6510…) resolve by kind on a converted chart (accountRoles.ts).
  return systemAccountIdByCodeOrNull(ctx, code);
}

/**
 * The payroll liabilities account paychecks credit when a line has no item account (the
 * Preferences payroll liabilities account, else 2300) — adjustments must post there too, or
 * Pay Liabilities relieves one account while the adjustment sits in another. Null when neither exists.
 */
async function payrollLiabilityAccountId(ctx: ServiceContext): Promise<string | null> {
  try {
    return await defaultPayrollLiabilityAccountId(ctx);
  } catch {
    return null;
  }
}

/**
 * The account must belong to the company and be of the allowed kind. Never an A/R or A/P
 * control account: a payroll entry carries no customer / vendor, so posting there would break
 * control == aging.
 */
async function requireAccount(ctx: ServiceContext, id: string, label: string, allowed: 'bank' | 'expense') {
  const [row] = await ctx.db
    .select({ id: accounts.id, code: accounts.code, type: accounts.type, subtype: accounts.subtype, isActive: accounts.isActive })
    .from(accounts)
    .where(and(eq(accounts.companyId, ctx.companyId), eq(accounts.id, id)));
  if (!row) throw notFound(label);
  // Undeposited Funds (1050) is seeded as 'checking' but is a holding account, not a bank.
  const ok =
    allowed === 'bank'
      ? row.type === 'asset' && (row.subtype === 'checking' || row.subtype === 'savings') && row.code !== UNDEPOSITED_FUNDS_CODE
      : row.type === 'expense';
  if (!ok) {
    throw validation(allowed === 'bank' ? `${label} must be a bank account (checking or savings).` : `${label} must be an expense account.`);
  }
  return row.id;
}

/** A line amount as stored: a finite number, rounded to cents, within what the books can hold. */
function lineAmount(l: { name: string; amount: string | number }): Dec {
  let a: Dec;
  try {
    a = Money.of(typeof l.amount === 'string' ? l.amount.trim() : l.amount);
  } catch {
    throw validation(`"${l.name}" has an amount that is not a number.`);
  }
  if (!a.isFinite()) throw validation(`"${l.name}" has an amount that is not a number.`);
  const r = Money.round2(a);
  if (r.abs().greaterThan(MAX_LEDGER_AMOUNT)) throw validation(`"${l.name}" is larger than the books can hold.`);
  return r;
}

function withinBounds(d: Dec, label: string) {
  if (d.abs().greaterThan(MAX_LEDGER_AMOUNT)) throw validation(`${label} is larger than the books can hold.`);
}

function validDate(d: unknown, label: string): Date {
  if (!(d instanceof Date) || isNaN(d.getTime())) throw validation(`${label} is required.`);
  return d;
}

async function resolveItems(ctx: ServiceContext, lines: AdjustmentLineInput[]) {
  const ids = lines.map((l) => l.payrollItemId).filter((x): x is string => !!x);
  const map = await getPayrollItemsByIds(ctx, ids);
  for (const l of lines) {
    if (!KINDS.includes(l.kind)) throw validation(`Unknown line kind "${l.kind}".`);
    if (!l.name?.trim()) throw validation('Every line needs a payroll item name.');
    const item = l.payrollItemId ? map.get(l.payrollItemId) : null;
    if (l.payrollItemId && !item) throw notFound('Payroll item');
    if (item) {
      const ok =
        item.kind === l.kind || (l.kind === 'deduction' && item.kind === 'garnishment');
      if (!ok) throw validation(`Line "${l.name}" uses a ${item.kind} payroll item.`);
    }
  }
  return (id: string | null | undefined): PayrollItem | null => (id ? map.get(id) ?? null : null);
}

/**
 * Tax tracking type for an adjustment line (drives W-2 / 941 / 940 aggregation): the payroll
 * item's type, else the standard tax name. A tax line that is neither is refused so it can't
 * silently drop off the tax forms.
 */
function adjustmentTracking(
  l: { kind: string; name: string },
  item: PayrollItem | null,
): string | null {
  if (l.kind === 'earning') return null;
  if (item) {
    const t = resolveItemTracking(item.kind, item.name, item.taxTracking, item.pretax);
    if (t) return t;
  }
  if (l.kind === 'tax') {
    const t = inferEmployeeTaxTracking(l.name);
    if (!t) {
      throw validation(
        `"${l.name}" isn't a payroll tax we can report. Pick a tax item (federal withholding, Social Security, Medicare, state withholding, SDI or local tax).`,
      );
    }
    return t;
  }
  if (l.kind === 'employer_contribution') return inferEmployerTracking(l.name);
  return 'none';
}

/** Sum of signed amounts per account → balanced posting lines (zero nets dropped). */
function netLines(map: Map<string, Dec>, memo: string): PostingLine[] {
  const out: PostingLine[] = [];
  for (const [accountId, amt] of map) {
    const a = Money.round2(amt);
    if (a.isZero()) continue;
    out.push({
      accountId,
      debit: a.isPositive() ? toAmountString(a) : null,
      credit: a.isNegative() ? toAmountString(a.negated()) : null,
      memo,
    });
  }
  return out;
}

const add = (m: Map<string, Dec>, k: string, v: Dec) => m.set(k, (m.get(k) ?? Money.zero()).plus(v));

// ---------------------------------------------------------------------------
// YTD adjustments (mid-year setup)
// ---------------------------------------------------------------------------

/**
 * Enter historical payroll for an employee (one historical paycheck, or a quarter's summary).
 * Gross = earnings; net = gross − taxes − deductions (must not be negative).
 */
export async function createYtdAdjustment(ctx: ServiceContext, input: YtdAdjustmentInput) {
  const employee = await getEmployee(ctx, input.employeeId);
  const date = validDate(input.date, 'Date');
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw validation('Enter at least one amount.');
  }
  const itemFor = await resolveItems(ctx, input.lines);

  const totals: Record<AdjustmentLineKind, Dec> = {
    earning: Money.zero(),
    tax: Money.zero(),
    deduction: Money.zero(),
    employer_contribution: Money.zero(),
  };
  const rows = input.lines.map((l) => {
    const amt = lineAmount(l);
    if (amt.isNegative()) {
      throw validation(`"${l.name}" cannot be negative in a YTD entry. Use Adjust Liabilities to reduce amounts.`);
    }
    totals[l.kind] = totals[l.kind].plus(amt);
    return { kind: l.kind, name: l.name.trim(), amount: toAmountString(amt), payrollItemId: l.payrollItemId ?? null, taxTracking: adjustmentTracking(l, itemFor(l.payrollItemId)) };
  });
  const gross = totals.earning;
  const net = gross.minus(totals.tax).minus(totals.deduction);
  for (const k of KINDS) withinBounds(totals[k], 'The total');
  if (net.isNegative()) throw validation('Taxes and deductions are more than the gross pay.');

  // A non-posting adjustment still changes what closed periods report (W-2, 941 / 940 and the
  // wage-base YTD): the closed period is checked like a posting (which checks it itself).
  const periodCheck: PeriodCheck | null = input.affectsAccounts ? null : await assertPeriodOpen(ctx, date);

  // GL accounts (only when posting).
  let posting: PostingLine[] | null = null;
  if (input.affectsAccounts) {
    // The same default accounts a paycheck posts to (Preferences wages / liabilities accounts
    // and paycheck bank, else 6500 / 2300 / 1000) — a historical check must land where the
    // real checks do, or the P&L splits wages over two accounts.
    let defaults: { payrollExpenseId: string | null; checkingId: string | null };
    try {
      defaults = await payrollDefaultAccounts(ctx);
    } catch {
      defaults = { payrollExpenseId: null, checkingId: null };
    }
    const expense = defaults.payrollExpenseId;
    const liab = await payrollLiabilityAccountId(ctx);
    const bank = input.bankAccountId
      ? await requireAccount(ctx, input.bankAccountId, 'Bank account', 'bank')
      : defaults.checkingId;
    if (!expense || !liab || !bank) {
      throw validation('Posting needs accounts 6500 Payroll Expense, 2300 Payroll Liabilities and a bank account.');
    }
    const taxExpense = (await accountIdByCode(ctx, '6510')) ?? expense;
    const m = new Map<string, Dec>();
    for (const r of rows) {
      const item = itemFor(r.payrollItemId);
      const a = Money.of(r.amount);
      if (r.kind === 'earning') add(m, item?.expenseAccountId ?? expense, a);
      else if (r.kind === 'employer_contribution') {
        add(m, item?.expenseAccountId ?? taxExpense, a);
        add(m, item?.liabilityAccountId ?? liab, a.negated());
      } else add(m, item?.liabilityAccountId ?? liab, a.negated());
    }
    add(m, bank, net.negated());
    posting = netLines(m, `YTD payroll — ${employee.firstName} ${employee.lastName}`);
  }

  return inTransaction(ctx, async (tx) => {
    const [pc] = await tx.db
      .insert(paychecks)
      .values({
        companyId: tx.companyId,
        employeeId: employee.id,
        payDate: date,
        periodStart: input.periodStart ?? null,
        periodEnd: input.periodEnd ?? null,
        grossPay: toAmountString(gross),
        totalTaxes: toAmountString(totals.tax),
        totalDeductions: toAmountString(totals.deduction),
        netPay: toAmountString(net),
        entryType: 'ytd_adjustment',
        memo: input.memo?.trim() || null,
      })
      .returning();
    await tx.db.insert(paycheckLines).values(rows.map((r) => ({ ...r, paycheckId: pc.id })));
    // Non-posting: no entry records a closing-date password override, so record it here.
    if (periodCheck) {
      await recordClosingDateException(tx, periodCheck, { entryId: pc.id, operation: 'post', transactionDate: date, sourceRef: `paycheck:${pc.id}` });
    }

    let postedEntryId: string | null = null;
    if (posting && posting.length >= 2) {
      const entry = await postJournalEntry(tx, {
        date,
        description: `YTD payroll adjustment — ${employee.firstName} ${employee.lastName}`,
        reference: pc.id.slice(0, 8),
        sourceRef: `paycheck:${pc.id}`,
        lines: posting,
      });
      postedEntryId = entry.id;
      await tx.db.update(paychecks).set({ postedEntryId }).where(eq(paychecks.id, pc.id));
    }

    await writeAudit(tx, {
      action: 'create',
      entityType: 'payroll_ytd_adjustment',
      entityId: pc.id,
      newValues: {
        employeeId: employee.id,
        date,
        grossPay: toAmountString(gross),
        netPay: toAmountString(net),
        affectsAccounts: !!input.affectsAccounts,
        postedEntryId,
        lines: rows,
      },
    });
    return { ...pc, postedEntryId, lines: rows };
  });
}

// ---------------------------------------------------------------------------
// Liability adjustments
// ---------------------------------------------------------------------------

/** Adjust payroll liabilities for an employee (signed tax / deduction / employer lines). */
export async function createLiabilityAdjustment(ctx: ServiceContext, input: LiabilityAdjustmentInput) {
  const employee = await getEmployee(ctx, input.employeeId);
  const date = validDate(input.date, 'Date');
  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    throw validation('Enter at least one adjustment line.');
  }
  for (const l of input.lines) {
    if ((l.kind as string) === 'earning') throw validation('Liability adjustments cannot include wages.');
  }
  const itemFor = await resolveItems(ctx, input.lines);

  let taxes = Money.zero();
  let deductions = Money.zero();
  const rows = input.lines.map((l) => {
    const amt = lineAmount(l);
    if (amt.isZero()) throw validation(`"${l.name}" has no amount.`);
    if (l.kind === 'tax') taxes = taxes.plus(amt);
    if (l.kind === 'deduction') deductions = deductions.plus(amt);
    return { kind: l.kind, name: l.name.trim(), amount: toAmountString(amt), payrollItemId: l.payrollItemId ?? null, taxTracking: adjustmentTracking(l, itemFor(l.payrollItemId)) };
  });
  withinBounds(taxes, 'The tax total');
  withinBounds(deductions, 'The deduction total');

  // A non-posting adjustment still changes what closed periods report (941 / 940): checked too.
  const periodCheck: PeriodCheck | null = input.affectsAccounts ? null : await assertPeriodOpen(ctx, date);

  let posting: PostingLine[] | null = null;
  if (input.affectsAccounts) {
    const liab = await payrollLiabilityAccountId(ctx);
    if (!liab) throw validation('Posting needs account 2300 Payroll Liabilities.');
    const offset = input.offsetAccountId
      ? await requireAccount(ctx, input.offsetAccountId, 'Offset account', 'expense')
      : (await accountIdByCode(ctx, '6510')) ?? (await accountIdByCode(ctx, '6500'));
    if (!offset) throw validation('Choose the expense account that offsets this adjustment.');
    const m = new Map<string, Dec>();
    for (const r of rows) {
      const item = itemFor(r.payrollItemId);
      const a = Money.of(r.amount);
      add(m, item?.liabilityAccountId ?? liab, a.negated()); // + amount → credit liability
      add(m, offset, a);
    }
    posting = netLines(m, `Payroll liability adjustment — ${employee.firstName} ${employee.lastName}`);
  }

  return inTransaction(ctx, async (tx) => {
    const [pc] = await tx.db
      .insert(paychecks)
      .values({
        companyId: tx.companyId,
        employeeId: employee.id,
        payDate: date,
        grossPay: '0.00',
        totalTaxes: toAmountString(taxes),
        totalDeductions: toAmountString(deductions),
        netPay: '0.00',
        entryType: 'liability_adjustment',
        memo: input.memo?.trim() || null,
      })
      .returning();
    await tx.db.insert(paycheckLines).values(rows.map((r) => ({ ...r, paycheckId: pc.id })));
    // Non-posting: no entry records a closing-date password override, so record it here.
    if (periodCheck) {
      await recordClosingDateException(tx, periodCheck, { entryId: pc.id, operation: 'post', transactionDate: date, sourceRef: `paycheck:${pc.id}` });
    }

    let postedEntryId: string | null = null;
    if (posting && posting.length >= 2) {
      const entry = await postJournalEntry(tx, {
        date,
        description: `Payroll liability adjustment — ${employee.firstName} ${employee.lastName}`,
        reference: pc.id.slice(0, 8),
        sourceRef: `paycheck:${pc.id}`,
        lines: posting,
      });
      postedEntryId = entry.id;
      await tx.db.update(paychecks).set({ postedEntryId }).where(eq(paychecks.id, pc.id));
    }

    await writeAudit(tx, {
      action: 'create',
      entityType: 'payroll_liability_adjustment',
      entityId: pc.id,
      newValues: { employeeId: employee.id, date, affectsAccounts: !!input.affectsAccounts, postedEntryId, lines: rows },
    });
    return { ...pc, postedEntryId, lines: rows };
  });
}

/** YTD + liability adjustments (newest first), optionally for one employee. */
export async function listPayrollAdjustments(
  ctx: ServiceContext,
  opts: { employeeId?: string; includeVoided?: boolean } = {},
) {
  const conds = [eq(paychecks.companyId, ctx.companyId), ne(paychecks.entryType, 'paycheck')];
  if (opts.employeeId) conds.push(eq(paychecks.employeeId, opts.employeeId));
  const rows = await ctx.db
    .select({ pc: paychecks, first: employees.firstName, last: employees.lastName, jeStatus: journalEntries.status })
    .from(paychecks)
    .innerJoin(employees, eq(paychecks.employeeId, employees.id))
    .leftJoin(journalEntries, eq(paychecks.postedEntryId, journalEntries.id))
    .where(and(...conds))
    .orderBy(desc(paychecks.payDate), desc(paychecks.createdAt));
  const ids = rows.map((r) => r.pc.id);
  const lines = ids.length
    ? await ctx.db.select().from(paycheckLines).where(inArray(paycheckLines.paycheckId, ids))
    : [];
  const byPc = new Map<string, typeof lines>();
  for (const l of lines) {
    const arr = byPc.get(l.paycheckId) ?? [];
    arr.push(l);
    byPc.set(l.paycheckId, arr);
  }
  return rows
    .map((r) => ({
      ...r.pc,
      employeeName: `${r.first} ${r.last}`,
      affectsAccounts: r.pc.postedEntryId != null,
      isVoid: r.pc.voidedAt != null || (r.pc.postedEntryId != null && r.jeStatus !== 'posted'),
      lines: (byPc.get(r.pc.id) ?? []).map((l) => ({ kind: l.kind, name: l.name, amount: l.amount, payrollItemId: l.payrollItemId })),
    }))
    .filter((r) => opts.includeVoided || !r.isVoid);
}

/** Void a YTD / liability adjustment (and its GL entry when it affected accounts). */
export async function voidPayrollAdjustment(ctx: ServiceContext, id: string) {
  return inTransaction(ctx, async (tx) => {
    const [pc] = await tx.db
      .select()
      .from(paychecks)
      .where(and(eq(paychecks.id, id), eq(paychecks.companyId, tx.companyId)));
    if (!pc || pc.entryType === 'paycheck') throw notFound('Payroll adjustment');
    if (pc.voidedAt) throw validation('This adjustment is already voided.');
    if (pc.postedEntryId) await voidJournalEntry(tx, pc.postedEntryId);
    // Not posted: the void still changes the closed period's payroll forms — checked like one.
    else {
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
      .where(eq(paychecks.id, id))
      .returning();
    await writeAudit(tx, {
      action: 'void',
      entityType: pc.entryType === 'ytd_adjustment' ? 'payroll_ytd_adjustment' : 'payroll_liability_adjustment',
      entityId: id,
      oldValues: { voidedAt: null, postedEntryId: pc.postedEntryId },
      newValues: { voidedAt: updated.voidedAt },
    });
    return updated;
  });
}

// ---------------------------------------------------------------------------
// Employer state payroll tax settings (SUI / SDI)
// ---------------------------------------------------------------------------

export interface StateTaxSettingInput {
  state: string;
  year: number;
  /** Rates as FRACTIONS (0.034 = 3.4%). */
  suiRate?: string | number | null;
  suiWageBase?: string | number | null;
  sdiRate?: string | number | null;
  sdiWageBase?: string | number | null;
  accountNumber?: string | null;
}

/**
 * The employer's state account numbers come back "••••6789" unless the caller may view full
 * account numbers (maskForContext), as for vendors, other names and bank accounts.
 */
export async function listStateTaxSettings(ctx: ServiceContext) {
  const rows = await ctx.db
    .select()
    .from(payrollStateSettings)
    .where(eq(payrollStateSettings.companyId, ctx.companyId))
    .orderBy(asc(payrollStateSettings.state), desc(payrollStateSettings.year));
  return maskForContext(ctx, rows);
}

/**
 * A typed number: a finite decimal. "abc" (a MoneyParseError → HTTP 500) and "NaN" / "Infinity"
 * (which parse as decimals and were STORED — NaN in a rate column silently switched the tax off)
 * are refused as VALIDATION.
 */
function finiteOf(v: string | number | null | undefined, label: string): Dec {
  let d: Dec;
  try {
    d = Money.of(typeof v === 'string' ? v.trim() : v ?? 0);
  } catch {
    throw validation(`${label} must be a number.`);
  }
  if (!d.isFinite()) throw validation(`${label} must be a number.`);
  return d;
}

function rateOf(v: string | number | null | undefined, label: string): string {
  const d = finiteOf(v, label);
  if (d.isNegative() || d.greaterThanOrEqualTo('0.25')) {
    throw validation(`${label} must be between 0% and 25%.`);
  }
  return d.toFixed(6);
}

function baseOf(v: string | number | null | undefined, label: string): string {
  const d = Money.round2(finiteOf(v, label));
  if (d.isNegative()) throw validation(`${label} cannot be negative.`);
  withinBounds(d, label);
  return toAmountString(d);
}

/** Create or replace the settings for (state, year). */
export async function upsertStateTaxSetting(ctx: ServiceContext, input: StateTaxSettingInput) {
  const state = (input.state ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(state)) throw validation('State must be a two-letter code.');
  if (!Number.isInteger(input.year) || input.year < 2000 || input.year > 2100) {
    throw validation('Year must be a four-digit year.');
  }
  const values = {
    suiRate: rateOf(input.suiRate, 'Unemployment rate'),
    suiWageBase: baseOf(input.suiWageBase, 'Unemployment wage base'),
    sdiRate: rateOf(input.sdiRate, 'Disability rate'),
    sdiWageBase: baseOf(input.sdiWageBase, 'Disability wage base'),
    accountNumber: input.accountNumber?.trim() || null,
  };
  const maskedNumber = isMaskedValue(values.accountNumber);
  const saved = await inTransaction(ctx, async (tx) => {
    const [existing] = await tx.db
      .select()
      .from(payrollStateSettings)
      .where(
        and(
          eq(payrollStateSettings.companyId, tx.companyId),
          eq(payrollStateSettings.state, state),
          eq(payrollStateSettings.year, input.year),
        ),
      );
    // The masked number a role without "view full account numbers" was shown, sent back with the
    // form: keep the stored one. It is never stored as if it were the real number.
    if (maskedNumber) {
      if (!existing) throw validation('Enter the full state account number (a masked number cannot be saved).');
      values.accountNumber = existing.accountNumber;
    }
    let row;
    if (existing) {
      [row] = await tx.db
        .update(payrollStateSettings)
        .set({ ...values, updatedAt: new Date() })
        .where(eq(payrollStateSettings.id, existing.id))
        .returning();
    } else {
      [row] = await tx.db
        .insert(payrollStateSettings)
        .values({ companyId: tx.companyId, state, year: input.year, ...values })
        .returning();
    }
    await writeAudit(tx, {
      action: existing ? 'update' : 'create',
      entityType: 'payroll_state_setting',
      entityId: row.id,
      oldValues: existing ?? undefined,
      newValues: row,
    });
    return row;
  });
  return maskForContext(ctx, saved);
}

export async function deleteStateTaxSetting(ctx: ServiceContext, id: string) {
  // The removed row is answered like the list: account number masked for roles without the right.
  return maskForContext(ctx, await inTransaction(ctx, async (tx) => {
    const [row] = await tx.db
      .select()
      .from(payrollStateSettings)
      .where(and(eq(payrollStateSettings.id, id), eq(payrollStateSettings.companyId, tx.companyId)));
    if (!row) throw notFound('State tax setting');
    await tx.db.delete(payrollStateSettings).where(eq(payrollStateSettings.id, id));
    await writeAudit(tx, { action: 'delete', entityType: 'payroll_state_setting', entityId: id, oldValues: row });
    return row;
  }));
}

// ---------------------------------------------------------------------------
// Workers' compensation codes
// ---------------------------------------------------------------------------

export interface WorkersCompCodeInput {
  code: string;
  description?: string | null;
  /** Premium per $100 of wages. */
  ratePer100: string | number;
  isActive?: boolean;
}

export async function listWorkersCompCodes(ctx: ServiceContext) {
  return ctx.db
    .select()
    .from(workersCompCodes)
    .where(eq(workersCompCodes.companyId, ctx.companyId))
    .orderBy(asc(workersCompCodes.code));
}

function wcValues(input: Partial<WorkersCompCodeInput>) {
  const out: Partial<typeof workersCompCodes.$inferInsert> = {};
  if (input.code !== undefined) {
    const code = input.code.trim().toUpperCase();
    if (!code) throw validation('Class code is required.');
    if (code.length > 20) throw validation('Class code must be 20 characters or fewer.');
    out.code = code;
  }
  if (input.description !== undefined) out.description = input.description?.trim() || null;
  if (input.ratePer100 !== undefined) {
    const r = finiteOf(input.ratePer100, 'Rate per $100');
    if (r.isNegative() || r.greaterThan(100)) throw validation('Rate per $100 must be between 0 and 100.');
    out.ratePer100 = r.toFixed(4);
  }
  if (input.isActive !== undefined) out.isActive = input.isActive;
  return out;
}

export async function createWorkersCompCode(ctx: ServiceContext, input: WorkersCompCodeInput) {
  const v = wcValues(input);
  if (!v.code) throw validation('Class code is required.');
  if (v.ratePer100 === undefined) throw validation('Rate per $100 is required.');
  const [dup] = await ctx.db
    .select({ id: workersCompCodes.id })
    .from(workersCompCodes)
    .where(and(eq(workersCompCodes.companyId, ctx.companyId), eq(workersCompCodes.code, v.code)));
  if (dup) throw validation(`Class code ${v.code} already exists.`);
  const [row] = await ctx.db
    .insert(workersCompCodes)
    .values({ companyId: ctx.companyId, code: v.code, description: v.description ?? null, ratePer100: v.ratePer100 })
    .returning();
  await writeAudit(ctx, { action: 'create', entityType: 'workers_comp_code', entityId: row.id, newValues: row });
  return row;
}

export async function updateWorkersCompCode(ctx: ServiceContext, id: string, input: Partial<WorkersCompCodeInput>) {
  const [existing] = await ctx.db
    .select()
    .from(workersCompCodes)
    .where(and(eq(workersCompCodes.id, id), eq(workersCompCodes.companyId, ctx.companyId)));
  if (!existing) throw notFound('Workers comp code');
  // Accountant's Copy: list entries can't be made inactive while a copy is out (guard.ts).
  if (input.isActive === false && existing.isActive) await assertListDeleteAllowed(ctx, 'delete', "workers' comp codes");
  const v = wcValues(input);
  if (v.code && v.code !== existing.code) {
    const [dup] = await ctx.db
      .select({ id: workersCompCodes.id })
      .from(workersCompCodes)
      .where(and(eq(workersCompCodes.companyId, ctx.companyId), eq(workersCompCodes.code, v.code)));
    if (dup) throw validation(`Class code ${v.code} already exists.`);
  }
  if (Object.keys(v).length === 0) return existing;
  const [row] = await ctx.db.update(workersCompCodes).set(v).where(eq(workersCompCodes.id, id)).returning();
  await writeAudit(ctx, { action: 'update', entityType: 'workers_comp_code', entityId: id, oldValues: existing, newValues: row });
  return row;
}

/** Set (or clear with null) an employee's default workers' comp class code. */
export async function assignWorkersCompCode(ctx: ServiceContext, employeeId: string, codeId: string | null) {
  const employee = await getEmployee(ctx, employeeId);
  if (codeId) {
    const [code] = await ctx.db
      .select({ id: workersCompCodes.id })
      .from(workersCompCodes)
      .where(and(eq(workersCompCodes.id, codeId), eq(workersCompCodes.companyId, ctx.companyId)));
    if (!code) throw notFound('Workers comp code');
  }
  await ctx.db
    .update(employees)
    .set({ workersCompCodeId: codeId, updatedAt: new Date() })
    .where(and(eq(employees.id, employeeId), eq(employees.companyId, ctx.companyId)));
  await writeAudit(ctx, {
    action: 'update',
    entityType: 'employee',
    entityId: employeeId,
    oldValues: { workersCompCodeId: employee.workersCompCodeId ?? null },
    newValues: { workersCompCodeId: codeId },
  });
  return { employeeId, workersCompCodeId: codeId };
}
