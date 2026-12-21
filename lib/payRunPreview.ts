/**
 * Pay Runs "Preview taxes": one row of a pay run as the single-paycheck calculation takes it
 * (POST /api/payroll?preview=true, previewPaycheck in lib/services/payroll.ts, which saves and
 * posts nothing). The earning line is built the way createPayRun builds that employee's check, so
 * the preview shows the check the run will post:
 *   - an amount typed over the pay wins (one regular line of that amount);
 *   - hourly: the hours (or the pulled time's hours) at the employee's pay rate;
 *   - salary: the yearly salary over the pay periods, rounded to cents;
 *   - commission: needs an amount.
 * A row that the run would refuse gets the same reason here instead of a body.
 */
import { Money, toAmountString } from '@/lib/money';

export interface PayRunPreviewEmployee {
  firstName: string;
  lastName: string;
  payType: 'hourly' | 'salary' | 'commission';
  payRate: string;
}

export interface PayRunPreviewRow {
  hours: string;
  amount: string;
  /** Hours of the time entries pulled into the check (null when none were pulled). */
  pulledHours: string | null;
  timeEntryIds: string[];
  /** Earning payroll item of the wages ('' = the default wage account). */
  payrollItemId: string;
}

export interface PayRunPreviewRun {
  payDate: string;
  periodStart: string;
  periodEnd: string;
  periodsPerYear: number;
}

export interface PayRunPreviewBody {
  employeeId: string;
  payDate: string;
  periodStart?: string;
  periodEnd?: string;
  periodsPerYear: number;
  earnings: Array<{ kind: 'regular'; hours?: string; rate?: string; amount?: string; payrollItemId?: string }>;
  deductions: Array<{ kind: 'deduction'; name: string; amount: string; payrollItemId?: string }>;
}

/** What POST /api/payroll?preview=true answers (the parts the Pay Runs preview shows). */
export interface PayRunPaycheckPreview {
  grossPay: string;
  totalTaxes: string;
  totalDeductions: string;
  totalEmployerTaxes: string;
  netPay: string;
  notes?: string[];
}

const blank = (v: string | null | undefined) => v == null || String(v).trim() === '';

/**
 * The preview body for one employee of the run, or the reason the run would refuse the row.
 * `deductions` are the row's lines as the run sends them (deductionLinesForRequest).
 */
export function payRunPreviewBody(
  employeeId: string,
  emp: PayRunPreviewEmployee,
  row: PayRunPreviewRow,
  deductions: PayRunPreviewBody['deductions'],
  run: PayRunPreviewRun,
): { body: PayRunPreviewBody } | { problem: string } {
  const item = row.payrollItemId ? { payrollItemId: row.payrollItemId } : {};
  let earning: PayRunPreviewBody['earnings'][number];
  try {
    if (!blank(row.amount)) {
      // As typed, as the run sends it: an amount the run's check refuses is refused here too.
      earning = { kind: 'regular', amount: row.amount, ...item };
    } else if (emp.payType === 'hourly') {
      const hours = row.timeEntryIds.length > 0 && !blank(row.pulledHours) ? row.pulledHours : row.hours;
      if (blank(hours)) return { problem: 'Enter the hours worked (or an amount), or leave this employee out of the pay run.' };
      earning = { kind: 'regular', hours: Money.of(hours!).toFixed(2), rate: emp.payRate, ...item };
    } else if (emp.payType === 'salary') {
      const perPeriod = Money.round2(Money.div(emp.payRate, run.periodsPerYear));
      earning = { kind: 'regular', amount: toAmountString(perPeriod), ...item };
    } else {
      return { problem: 'Commission employees need an explicit amount.' };
    }
  } catch {
    return { problem: 'The hours or amount is not a number.' };
  }
  return {
    body: {
      employeeId,
      payDate: run.payDate,
      ...(run.periodStart ? { periodStart: run.periodStart } : {}),
      ...(run.periodEnd ? { periodEnd: run.periodEnd } : {}),
      periodsPerYear: run.periodsPerYear,
      earnings: [earning],
      deductions,
    },
  };
}
