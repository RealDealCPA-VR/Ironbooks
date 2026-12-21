/**
 * The next pay run of the company's pay schedule, for the Pay Runs screen (QB's payroll schedule:
 * "next pay period end" and "next check date", and the payroll that is due).
 *
 * Ironbooks keeps no separate schedule record: the schedule is the pay frequency (Preferences >
 * Payroll & Employees, or the Frequency box on Pay Runs) carried on from the pay runs already
 * made. So the next pay date is the last run's pay date one period on, and the next period starts
 * the day after the last run's period ended. Weekly and biweekly add 7 and 14 days; monthly keeps
 * the day of the month (the last day stays the last day); semimonthly follows the run two back one
 * month on (15th and last day, 1st and 16th, ...), or with a single run, half a month on.
 *
 * It is a proposal: the screen fills it in only when asked, and every date stays editable.
 */

export interface PastPayRun {
  /** 'YYYY-MM-DD' or an ISO date-time; only the day is read. */
  payDate: string;
  periodStart?: string | null;
  periodEnd?: string | null;
  /** When given: a run whose checks were all voided paid nobody, so it does not set the schedule. */
  paychecks?: Array<{ isVoid: boolean }>;
}

export interface NextPayRun {
  payDate: string;
  /** Null when the last run was saved without a pay period. */
  periodStart: string | null;
  periodEnd: string | null;
  /** The pay date of the run the schedule was carried on from. */
  after: string;
  /** Days from `today` to the pay date: negative when it has passed. */
  daysUntil: number;
}

const DAY_MS = 86_400_000;

function day(v: string): string {
  return String(v).slice(0, 10);
}

function parts(iso: string): [number, number, number] {
  const [y, m, d] = iso.split('-').map(Number);
  return [y, m, d];
}

function fromUtc(t: number): string {
  return new Date(t).toISOString().slice(0, 10);
}

function utc(iso: string): number {
  const [y, m, d] = parts(iso);
  return Date.UTC(y, m - 1, d);
}

function addDays(iso: string, n: number): string {
  return fromUtc(utc(iso) + n * DAY_MS);
}

/** Days in month `m` (1-12) of year `y`. */
function monthDays(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function isMonthEnd(iso: string): boolean {
  const [y, m, d] = parts(iso);
  return d === monthDays(y, m);
}

/** One month on: the same day (or the month's last day when it is shorter); a month end stays a month end. */
function addMonth(iso: string): string {
  const [y, m, d] = parts(iso);
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  const last = monthDays(ny, nm);
  const nd = isMonthEnd(iso) ? last : Math.min(d, last);
  return `${ny}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

/** Half a month on, from one date only: 15th -> month end, month end -> 15th, 1st -> 16th, 16th -> 1st. */
function addHalfMonth(iso: string): string {
  const [y, m, d] = parts(iso);
  if (isMonthEnd(iso)) return `${addMonth(`${y}-${String(m).padStart(2, '0')}-01`).slice(0, 8)}15`;
  if (d === 15) return `${y}-${String(m).padStart(2, '0')}-${String(monthDays(y, m)).padStart(2, '0')}`;
  if (d < 15) return addDays(iso, 15);
  // 16th and later: the same day less 15 in the next month.
  const next = addMonth(`${y}-${String(m).padStart(2, '0')}-01`);
  return `${next.slice(0, 8)}${String(d - 15).padStart(2, '0')}`;
}

/** The date after `dates` (newest first) at this many pay periods a year; null for a frequency it does not know. */
function nextInSeries(dates: string[], periodsPerYear: number): string | null {
  const [last, before] = dates;
  if (!last) return null;
  switch (periodsPerYear) {
    case 52:
      return addDays(last, 7);
    case 26:
      return addDays(last, 14);
    case 12:
      return addMonth(last);
    case 24: {
      // Two runs about half a month apart are a pair: the next one is the older of them a month on.
      const gap = before ? (utc(last) - utc(before)) / DAY_MS : 0;
      return before && gap >= 10 && gap <= 20 ? addMonth(before) : addHalfMonth(last);
    }
    default:
      return null;
  }
}

/**
 * The pay run after the newest one in `runs` at `periodsPerYear` (52, 26, 24 or 12), with how
 * many days it is from `today` ('YYYY-MM-DD'). Null when no run paid anyone yet, or for another
 * frequency.
 */
export function nextPayRun(runs: PastPayRun[], periodsPerYear: number, today: string): NextPayRun | null {
  const paid = runs
    .filter((r) => !r.paychecks || r.paychecks.length === 0 || r.paychecks.some((p) => !p.isVoid))
    .map((r) => ({ payDate: day(r.payDate), periodEnd: r.periodEnd ? day(r.periodEnd) : null }))
    .sort((a, b) => b.payDate.localeCompare(a.payDate));
  if (paid.length === 0) return null;
  const payDate = nextInSeries(
    paid.map((r) => r.payDate),
    periodsPerYear,
  );
  if (!payDate) return null;
  const lastEnd = paid[0].periodEnd;
  // The period ends follow the same series; only runs that had a period count.
  const periodEnd = lastEnd
    ? nextInSeries(
        paid.filter((r) => r.periodEnd).map((r) => r.periodEnd as string),
        periodsPerYear,
      )
    : null;
  return {
    payDate,
    periodStart: lastEnd && periodEnd ? addDays(lastEnd, 1) : null,
    periodEnd: lastEnd ? periodEnd : null,
    after: paid[0].payDate,
    daysUntil: Math.round((utc(payDate) - utc(day(today))) / DAY_MS),
  };
}
