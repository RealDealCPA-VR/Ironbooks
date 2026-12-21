/**
 * Paid leave on a paycheck: the Sick Pay and Vacation Pay earning lines.
 *
 * A paycheck line stores only its name and amount, so hours ride along in the name, as
 * "Sick Pay (8.00 hrs @ 25.00)" (lib/services/payroll.ts preparePaycheck). The leave balances
 * (lib/services/payrollReports.ts sickVacationBalances) read those hours back: hours on a leave
 * line come off the balance, and they are not hours worked, so they earn no leave themselves.
 *
 * Pure: used by the paycheck engine, the balances and the payroll screens.
 */
import { stripLineDetail } from './payrollLineNames';

export type LeaveKind = 'sick' | 'vacation';

/** The earning line label of each kind of paid leave. */
export const LEAVE_LINE_LABELS: Record<LeaveKind, string> = {
  sick: 'Sick Pay',
  vacation: 'Vacation Pay',
};

/** Hours embedded in an earning line name: "Regular (80.00 hrs @ 25.00)" gives "80.00". */
const LINE_HOURS_RE = /\((\d+(?:\.\d+)?)\s*hrs?\s*@/i;

/** The hours an earning line's name carries, as decimal text, or null when it carries none. */
export function earningLineHours(name: string): string | null {
  const m = LINE_HOURS_RE.exec(name);
  return m ? m[1] : null;
}

/** Which leave an earning line pays ("Sick Pay (8.00 hrs @ 25.00)" is sick), or null. */
export function leaveKindOfLine(name: string): LeaveKind | null {
  const label = stripLineDetail(name).toLowerCase();
  if (label === LEAVE_LINE_LABELS.sick.toLowerCase()) return 'sick';
  if (label === LEAVE_LINE_LABELS.vacation.toLowerCase()) return 'vacation';
  return null;
}
