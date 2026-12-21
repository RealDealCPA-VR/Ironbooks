'use client';

/**
 * Pay Runs — batch payroll (QB "Pay Employees").
 *
 * The pay schedule is the pay frequency (Preferences > Payroll & Employees, or the Frequency box)
 * carried on from the last run: the screen shows the next pay date and period and whether that
 * payroll is due (lib/paySchedule.ts), and "Use these dates" fills them in. There are no named
 * schedules for groups of employees, as QB "Scheduled Payroll" has, and the due payroll is said
 * on this screen only.
 *
 * Pick a pay date + period, check off employees (hours/amounts editable per row,
 * defaults from the employee's pay rate), optionally pull unpaid time entries for
 * the period into hourly checks, give each check its deductions (401(k), health insurance,
 * garnishments: typed, or copied from the employee's last paycheck), run the batch, and review
 * the per-employee result summary. Past runs list below with their paychecks expanded on click.
 * "Preview taxes" works out each selected check on the server first (taxes, deductions, net pay),
 * saving nothing (lib/payRunPreview.ts).
 * "Print paychecks later" puts every check that posts in the Print Checks queue.
 */
import { Fragment, useEffect, useState } from 'react';
// wave2 prefs: Payroll & Employees > pay period + standard hours drive the defaults.
import { usePreferences } from '@/lib/usePreferences';
import { PAY_PERIODS_PER_YEAR, defaultPeriodHours } from '@/lib/preferences';
import Link from 'next/link';
import {
  CalendarClock,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Play,
  UserSquare,
  XCircle,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Label,
  PageHeader,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatDate, todayISO } from '@/lib/dates';
import Decimal from 'decimal.js';
import { PaycheckDeductions } from '@/components/PaycheckDeductions';
import {
  deductionRowsBlank,
  lastPaycheckCandidates,
  deductionLinesForRequest,
  deductionRowsProblem,
  deductionsFromPaycheckLines,
  refreshPercentDeductions,
  deductionsTotal,
  type DeductionItem,
  type DeductionRow,
} from '@/lib/paycheckDeductions';
import { nextPayRun } from '@/lib/paySchedule';
import { payRunPreviewBody, type PayRunPaycheckPreview } from '@/lib/payRunPreview';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Employee {
  id: string;
  firstName: string;
  lastName: string;
  payType: 'hourly' | 'salary' | 'commission';
  payRate: string;
  isActive: boolean;
}

interface RowState {
  selected: boolean;
  hours: string;
  amount: string;
  timeEntryIds: string[];
  pulledHours: string | null;
  pulling: boolean;
  /** This check's deductions (lib/paycheckDeductions.ts). */
  deductions: DeductionRow[];
  /** Earning payroll item of the wages: they post to its expense account ('' = the default account). */
  payrollItemId: string;
  /** The deductions editor under the row is open. */
  showDeductions: boolean;
  /** The last paycheck's deductions are being fetched. */
  copying: boolean;
  /**
   * The pay date of the paycheck this screen just posted for the employee. Such a row comes back
   * unticked: it used to come back ticked with default hours, so running again for the one
   * employee who had failed paid everyone else a second time.
   */
  paidOn: string | null;
}

interface PayRunPaycheck {
  id: string;
  employeeId: string;
  employeeName: string;
  grossPay: string;
  netPay: string;
  isVoid: boolean;
}

interface PayRunSummary {
  id: string;
  payDate: string;
  periodStart: string | null;
  periodEnd: string | null;
  memo: string | null;
  createdAt: string;
  paychecks: PayRunPaycheck[];
  totalGross: string;
  totalNet: string;
}

interface RunResult {
  employeeId: string;
  employeeName: string;
  ok: boolean;
  paycheckId?: string;
  grossPay?: string;
  netPay?: string;
  error?: string;
  warning?: string;
  /** Calculation notes (state withholding not set up, nearest-year tables, local taxes). */
  notes?: string[];
  /** The check is waiting in Print Checks (the run was made with Print later). */
  toPrint?: boolean;
}

/** One employee's line of "Preview taxes": the server's figures, or why the check cannot be worked out. */
interface PreviewRow {
  employeeId: string;
  name: string;
  figures?: PayRunPaycheckPreview;
  error?: string;
}

interface UnpaidTime {
  entries: Array<{ id: string; date: string; hours: string; description: string | null }>;
  totalHours: string;
}

const PAY_TYPE_LABELS: Record<string, string> = {
  hourly: 'Hourly',
  salary: 'Salary',
  commission: 'Commission',
};

const FREQUENCIES: Array<{ value: string; label: string }> = [
  { value: '52', label: 'Weekly (52)' },
  { value: '26', label: 'Biweekly (26)' },
  { value: '24', label: 'Semimonthly (24)' },
  { value: '12', label: 'Monthly (12)' },
];

function toDec(v: string): Decimal {
  try {
    return new Decimal(v || '0');
  } catch {
    return new Decimal(0);
  }
}

/** Default hourly hours for one pay period (set from Preferences by the page). */
let defaultHours = '80';

function emptyRow(emp: Employee): RowState {
  return {
    selected: emp.isActive,
    hours: emp.payType === 'hourly' ? defaultHours : '',
    amount: '',
    timeEntryIds: [],
    pulledHours: null,
    pulling: false,
    deductions: [],
    payrollItemId: '',
    showDeductions: false,
    copying: false,
    paidOn: null,
  };
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function PayRunsPage() {
  const [employees, setEmployees] = useState<Employee[]>([]);
  const [runs, setRuns] = useState<PayRunSummary[]>([]);
  const [payrollItems, setPayrollItems] = useState<DeductionItem[]>([]);
  const [loading, setLoading] = useState(true);

  const [payDate, setPayDate] = useState(todayISO());
  const [periodStart, setPeriodStart] = useState('');
  const [periodEnd, setPeriodEnd] = useState('');
  const [memo, setMemo] = useState('');
  // Print later: the checks wait in Print Checks, which assigns their numbers (QB "To be printed").
  const [toPrint, setToPrint] = useState(false);
  const [periodsPerYear, setPeriodsPerYear] = useState('26');
  const prefs = usePreferences();
  useEffect(() => {
    if (!prefs.loaded) return;
    const period = prefs.company.payrollPayPeriod;
    setPeriodsPerYear(String(PAY_PERIODS_PER_YEAR[period] ?? 26));
    const hours = String(defaultPeriodHours(period, prefs.company.payrollStandardHours));
    const previous = defaultHours;
    defaultHours = hours;
    // Rows still showing the old default pick up the preference.
    setRows((prev) => {
      const next: Record<string, RowState> = {};
      for (const [id, r] of Object.entries(prev)) {
        next[id] = r.hours === previous && r.timeEntryIds.length === 0 ? { ...r, hours } : r;
      }
      return next;
    });
  }, [prefs.loaded, prefs.company.payrollPayPeriod, prefs.company.payrollStandardHours]);

  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<RunResult[] | null>(null);
  // "Preview taxes": each selected check worked out by the server, nothing saved. `key` is what
  // was previewed; once the run is changed the old figures are no longer shown as its own.
  const [preview, setPreview] = useState<{ key: string; rows: PreviewRow[] } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  const [expandedRun, setExpandedRun] = useState<string | null>(null);

  async function fetchAll() {
    setLoading(true);
    try {
      const [empData, runData, itemData] = await Promise.all([
        api.get<Employee[]>('/api/employees'),
        api.get<PayRunSummary[]>('/api/payroll/pay-runs'),
        // Without the items a deduction can still be typed as a custom (after-tax) line.
        api.get<DeductionItem[]>('/api/payroll-items').catch(() => [] as DeductionItem[]),
      ]);
      const active = empData.filter((e) => e.isActive);
      setEmployees(active);
      setRuns(runData);
      setPayrollItems(itemData);
      setRows((prev) => {
        const next: Record<string, RowState> = {};
        for (const e of active) next[e.id] = prev[e.id] ?? emptyRow(e);
        return next;
      });
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load data', 'danger');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    fetchAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateRow(empId: string, patch: Partial<RowState>) {
    setRows((prev) => ({ ...prev, [empId]: { ...prev[empId], ...patch } }));
  }

  /** A change to what the employee is paid (hours, amount, pulled time): percent deductions follow the new gross. */
  function updatePay(emp: Employee, patch: Partial<RowState>) {
    setRows((prev) => {
      const before = prev[emp.id];
      const after = { ...before, ...patch };
      return {
        ...prev,
        [emp.id]: {
          ...after,
          deductions: refreshPercentDeductions(after.deductions, payrollItems, estimatedGross(emp, before), estimatedGross(emp, after)),
        },
      };
    });
  }

  // ---- Pull unpaid time entries for the period into a row ----

  async function pullTime(emp: Employee) {
    if (!periodStart || !periodEnd) {
      toast('Set the period start and end dates first', 'danger');
      return;
    }
    updateRow(emp.id, { pulling: true });
    try {
      const data = await api.get<UnpaidTime>(
        `/api/payroll/unpaid-time?employeeId=${emp.id}&periodStart=${periodStart}&periodEnd=${periodEnd}`,
      );
      if (data.entries.length === 0) {
        toast('No unpaid time entries in this period', 'info');
        updateRow(emp.id, { pulling: false });
        return;
      }
      updatePay(emp, {
        pulling: false,
        selected: true,
        hours: data.totalHours,
        amount: '',
        timeEntryIds: data.entries.map((e) => e.id),
        pulledHours: data.totalHours,
      });
      toast(
        `Pulled ${data.entries.length} time entr${data.entries.length === 1 ? 'y' : 'ies'} (${data.totalHours} hrs)`,
        'success',
      );
    } catch (err) {
      updateRow(emp.id, { pulling: false });
      toast(err instanceof ApiError ? err.message : 'Failed to pull time entries', 'danger');
    }
  }

  function clearPulledTime(empId: string, emp: Employee) {
    updateRow(empId, {
      timeEntryIds: [],
      pulledHours: null,
      hours: emp.payType === 'hourly' ? defaultHours : '',
    });
  }

  // ---- Deductions: the same ones as the employee's last paycheck ----

  /** The deduction rows of the employee's newest paycheck (null when there is none). */
  async function lastDeductions(emp: Employee): Promise<{ rows: DeductionRow[]; dropped: string[] } | null> {
    const checks = await api.get<Array<{ id: string; payDate?: string | null; entryType?: string | null; isVoid?: boolean | null }>>(
      `/api/payroll?employeeId=${emp.id}`,
    );
    // The newest real paycheck on or before this run's pay date; one written without deductions
    // (a bonus check) gives way to the one before it (lib/paycheckDeductions.ts).
    let first: { rows: DeductionRow[]; dropped: string[] } | null = null;
    for (const id of lastPaycheckCandidates(checks, payDate)) {
      const pc = await api.get<{ lines: Array<{ kind: string; name: string; amount: string; payrollItemId: string | null }> }>(`/api/payroll/${id}`);
      const got = deductionsFromPaycheckLines(pc.lines, payrollItems, rows[emp.id] ? estimatedGross(emp, rows[emp.id]) : null);
      first ??= got;
      if (pc.lines.some((l) => l.kind === 'deduction')) return got;
    }
    return first;
  }

  async function copyLastDeductions(emp: Employee) {
    updateRow(emp.id, { copying: true });
    try {
      const got = await lastDeductions(emp);
      if (!got) {
        toast(`${emp.firstName} ${emp.lastName} has no earlier paycheck to copy from.`, 'info');
      } else {
        updateRow(emp.id, { deductions: got.rows, showDeductions: true });
        toast(
          got.rows.length === 0
            ? `The last paycheck of ${emp.firstName} ${emp.lastName} had no deductions.`
            : `Copied ${got.rows.length} deduction${got.rows.length === 1 ? '' : 's'} from the last paycheck.` +
                (got.dropped.length ? ` Left out (payroll item no longer in use): ${got.dropped.join(', ')}.` : ''),
          got.dropped.length ? 'danger' : 'success',
        );
      }
    } catch (err) {
      toast(err instanceof ApiError ? err.message : "Could not read the last paycheck's deductions.", 'danger');
    } finally {
      updateRow(emp.id, { copying: false });
    }
  }

  const [copyingAll, setCopyingAll] = useState(false);
  /** Every selected employee who has no deductions typed yet gets the last paycheck's. */
  async function copyLastDeductionsForAll() {
    setCopyingAll(true);
    let filled = 0;
    const dropped: string[] = [];
    try {
      for (const emp of employees) {
        const row = rows[emp.id];
        // A line added and left blank is still "no deductions typed yet".
        if (!row?.selected || !deductionRowsBlank(row.deductions)) continue;
        const got = await lastDeductions(emp).catch(() => null);
        if (!got || got.rows.length === 0) {
          if (got?.dropped.length) dropped.push(...got.dropped.map((n) => `${n} (${emp.firstName} ${emp.lastName})`));
          continue;
        }
        updateRow(emp.id, { deductions: got.rows });
        dropped.push(...got.dropped.map((n) => `${n} (${emp.firstName} ${emp.lastName})`));
        filled += 1;
      }
      toast(
        (filled === 0
          ? 'No deductions to copy: no selected employee has an earlier paycheck with deductions.'
          : `Deductions copied from the last paycheck for ${filled} employee${filled === 1 ? '' : 's'}. Check them before you run payroll.`) +
          (dropped.length ? ` Left out (payroll item no longer in use): ${dropped.join(', ')}.` : ''),
        dropped.length ? 'danger' : filled === 0 ? 'info' : 'success',
      );
    } finally {
      setCopyingAll(false);
    }
  }

  // ---- Per-row gross estimate ----

  function estimatedGross(emp: Employee, row: RowState): Decimal | null {
    if (row.amount) return toDec(row.amount);
    // Pulled time sets an HOURLY check's hours; salaried employees get the period's salary
    // (the server's rule — hours x an annual salary is not a paycheck).
    if (emp.payType === 'hourly') {
      const hours = row.hours ? toDec(row.hours) : new Decimal(0);
      return hours.times(toDec(emp.payRate));
    }
    if (emp.payType === 'salary') {
      const periods = toDec(periodsPerYear || '26');
      return periods.greaterThan(0) ? toDec(emp.payRate).dividedBy(periods) : null;
    }
    return null; // commission without an amount — server will reject the row
  }

  const selectedEmployees = employees.filter((e) => rows[e.id]?.selected);
  /** Paid by this screen for the pay date now shown. */
  const paidAlready = (id: string) => !!rows[id]?.paidOn && rows[id].paidOn === payDate;
  const unpaidEmployees = employees.filter((e) => !paidAlready(e.id));
  const paidAgain = selectedEmployees.filter((e) => paidAlready(e.id));
  const totalEstimate = selectedEmployees.reduce((sum, e) => {
    const est = estimatedGross(e, rows[e.id]);
    return est ? sum.plus(est) : sum;
  }, new Decimal(0));
  const totalDeductions = selectedEmployees.reduce((sum, e) => sum.plus(deductionsTotal(rows[e.id].deductions)), new Decimal(0));
  /** Earning payroll items a line's wages can post through (Salary, Hourly, Officer wages...). */
  const earningItems = payrollItems.filter((i) => i.kind === 'earning' && i.isActive !== false);
  /** The schedule's next pay run: the frequency shown, carried on from the last run that paid someone. */
  const next = nextPayRun(runs, Number(periodsPerYear) || 26, todayISO());
  const nextShown =
    !!next && payDate === next.payDate && periodStart === (next.periodStart ?? '') && periodEnd === (next.periodEnd ?? '');
  const dayCount = (n: number) => `${n} day${n === 1 ? '' : 's'}`;

  /** Checks the deductions before the confirmation opens, so a half-typed line is not lost in the run. */
  function askToRun() {
    for (const e of selectedEmployees) {
      const problem = deductionRowsProblem(rows[e.id].deductions);
      if (problem) {
        updateRow(e.id, { showDeductions: true });
        toast(`${e.firstName} ${e.lastName}: ${problem}`, 'danger');
        return;
      }
    }
    setConfirmOpen(true);
  }

  // ---- Preview taxes ----

  /**
   * Each selected employee's check as the run will post it (lib/payRunPreview.ts builds the
   * earning line the way the run does), or the reason the run would refuse it.
   */
  function previewRequests() {
    const run = { payDate, periodStart, periodEnd, periodsPerYear: Number(periodsPerYear) || 26 };
    return selectedEmployees.map((e) => {
      const row = rows[e.id];
      const problem = deductionRowsProblem(row.deductions);
      return {
        emp: e,
        built: problem ? { problem } : payRunPreviewBody(e.id, e, row, deductionLinesForRequest(row.deductions), run),
      };
    });
  }
  const previewKey = JSON.stringify(previewRequests().map((p) => [p.emp.id, p.built]));

  /** Asks the server to work out every selected check (POST /api/payroll?preview=true); nothing is saved. */
  async function handlePreview() {
    const requests = previewRequests();
    const key = JSON.stringify(requests.map((p) => [p.emp.id, p.built]));
    setPreviewing(true);
    try {
      const out = await Promise.all(
        requests.map(async ({ emp, built }): Promise<PreviewRow> => {
          const name = `${emp.firstName} ${emp.lastName}`;
          if (!('body' in built)) return { employeeId: emp.id, name, error: built.problem };
          try {
            const figures = await api.post<PayRunPaycheckPreview>('/api/payroll?preview=true', built.body);
            return { employeeId: emp.id, name, figures };
          } catch (err) {
            return { employeeId: emp.id, name, error: err instanceof ApiError ? err.message : 'Could not work out this paycheck.' };
          }
        }),
      );
      setPreview({ key, rows: out });
    } finally {
      setPreviewing(false);
    }
  }

  const previewShown = preview && preview.key === previewKey ? preview.rows : null;
  const previewTotal = (field: 'grossPay' | 'totalTaxes' | 'totalDeductions' | 'netPay' | 'totalEmployerTaxes') =>
    (previewShown ?? []).reduce((sum, p) => (p.figures ? sum.plus(toDec(p.figures[field])) : sum), new Decimal(0)).toFixed(2);

  // ---- Run ----

  async function handleRun() {
    setRunning(true);
    try {
      const body = {
        payDate,
        periodStart: periodStart || undefined,
        periodEnd: periodEnd || undefined,
        memo: memo.trim() || undefined,
        periodsPerYear: Number(periodsPerYear) || 26,
        toPrint: toPrint || undefined,
        employees: selectedEmployees.map((e) => {
          const row = rows[e.id];
          return {
            employeeId: e.id,
            hours: row.timeEntryIds.length === 0 && row.hours ? row.hours : undefined,
            amount: row.amount || undefined,
            timeEntryIds: row.timeEntryIds.length > 0 ? row.timeEntryIds : undefined,
            deductions: deductionLinesForRequest(row.deductions),
            payrollItemId: row.payrollItemId || undefined,
          };
        }),
      };
      const data = await api.post<{ results: RunResult[] }>('/api/payroll/pay-runs', body);
      setResults(data.results);
      setPreview(null); // the previewed checks are posted now (or refused, with the reason in the results)
      const failed = data.results.filter((r) => !r.ok).length;
      const queued = data.results.filter((r) => r.ok && r.toPrint).length;
      toast(
        failed === 0
          ? `Pay run complete — ${data.results.length} paycheck${data.results.length === 1 ? '' : 's'} posted${
              queued ? `; ${queued} waiting in Print Checks` : ''
            }`
          : `Pay run finished with ${failed} failure${failed === 1 ? '' : 's'}`,
        failed === 0 ? 'success' : 'danger',
      );
      setConfirmOpen(false);
      // Reset pulled time on success rows; refresh data.
      setRows((prev) => {
        const next = { ...prev };
        for (const r of data.results) {
          if (r.ok && next[r.employeeId]) {
            const emp = employees.find((e) => e.id === r.employeeId);
            // Paid: cleared and UNTICKED, so the next Run Payroll does not pay them again.
            next[r.employeeId] = emp ? { ...emptyRow(emp), selected: false, paidOn: payDate } : next[r.employeeId];
          }
        }
        return next;
      });
      await fetchAll();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to run payroll', 'danger');
    } finally {
      setRunning(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Pay Runs"
        icon={CalendarClock}
        action={
          <Link href="/employees">
            <Button variant="secondary">
              <UserSquare className="h-4 w-4" />
              Employees &amp; Payroll
            </Button>
          </Link>
        }
      />

      {/* ---- Result summary (after a run) ---- */}
      {results && (
        <Card className="mb-6 p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">
              Run Results
            </h2>
            <Button variant="ghost" size="sm" onClick={() => setResults(null)}>
              Dismiss
            </Button>
          </div>
          <div className="flex flex-col gap-2">
            {results.map((r) => (
              <div
                key={r.employeeId}
                className={`flex items-center justify-between rounded-lg border px-4 py-2 ${
                  r.ok ? 'bg-emerald/5 border-emerald/20' : 'bg-red-50 border-red-200'
                }`}
              >
                <div className="flex items-center gap-2">
                  {r.ok ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald" />
                  ) : (
                    <XCircle className="h-4 w-4 text-red-500" />
                  )}
                  <span className="text-sm font-medium text-navy">{r.employeeName}</span>
                  {r.ok && r.toPrint && <Badge tone="neutral">To print</Badge>}
                  {r.warning && <Badge tone="warning">{r.warning}</Badge>}
                  {(r.notes ?? []).map((n) => (
                    <span key={n} className="text-[11px] text-amber-700">{n}</span>
                  ))}
                </div>
                {r.ok ? (
                  <span className="text-sm font-mono text-navy">
                    gross {formatCurrency(r.grossPay ?? '0')} / net {formatCurrency(r.netPay ?? '0')}
                  </span>
                ) : (
                  <span className="text-xs text-red-600">{r.error}</span>
                )}
              </div>
            ))}
          </div>
          {results.some((r) => r.ok && r.toPrint) && (
            <p className="mt-3 text-sm text-navy/70">
              The paychecks marked To print are waiting in{' '}
              <Link href="/print-checks" className="text-electric hover:underline">
                Print Checks
              </Link>
              , which assigns their check numbers when they print.
            </p>
          )}
        </Card>
      )}

      {/* ---- New pay run ---- */}
      <Card className="mb-6">
        <div className="px-5 pt-4 pb-2">
          <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">
            New Pay Run
          </h2>
        </div>
        {next && (
          <div className="px-5 pb-3" aria-label="Next pay run">
            <p className="flex flex-wrap items-center gap-2 text-sm text-navy">
              <span>
                Next pay date: <strong>{formatDate(next.payDate)}</strong>
                {next.periodStart && next.periodEnd && (
                  <> for the period {formatDate(next.periodStart)} to {formatDate(next.periodEnd)}</>
                )}
              </span>
              <Badge tone={next.daysUntil < 0 ? 'danger' : next.daysUntil === 0 ? 'warning' : 'neutral'}>
                {next.daysUntil < 0
                  ? `Overdue by ${dayCount(-next.daysUntil)}`
                  : next.daysUntil === 0
                    ? 'Due today'
                    : `Due in ${dayCount(next.daysUntil)}`}
              </Badge>
              {!nextShown && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setPayDate(next.payDate);
                    setPeriodStart(next.periodStart ?? '');
                    setPeriodEnd(next.periodEnd ?? '');
                  }}
                >
                  Use these dates
                </Button>
              )}
            </p>
            <p className="text-xs text-navy/50 mt-0.5">
              {(FREQUENCIES.find((f) => f.value === periodsPerYear)?.label ?? 'Pay frequency').replace(/ \(\d+\)$/, '')} after
              the pay run of {formatDate(next.after)}. The frequency comes from Preferences (Payroll &amp; Employees) or the
              Frequency box below.
            </p>
          </div>
        )}
        <div className="px-5 pb-4">
          <div className="grid grid-cols-5 gap-3 mb-4">
            <div>
              <Label htmlFor="runPayDate">Pay Date *</Label>
              <Input
                id="runPayDate"
                type="date"
                value={payDate}
                onChange={(e) => setPayDate(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="runPeriodStart">Period Start</Label>
              <Input
                id="runPeriodStart"
                type="date"
                value={periodStart}
                onChange={(e) => setPeriodStart(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="runPeriodEnd">Period End</Label>
              <Input
                id="runPeriodEnd"
                type="date"
                value={periodEnd}
                onChange={(e) => setPeriodEnd(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="runFrequency">Frequency</Label>
              <Select
                id="runFrequency"
                value={periodsPerYear}
                onChange={(e) => setPeriodsPerYear(e.target.value)}
              >
                {FREQUENCIES.map((f) => (
                  <option key={f.value} value={f.value}>{f.label}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label htmlFor="runMemo">Memo</Label>
              <Input
                id="runMemo"
                placeholder="e.g. June 1-15 payroll"
                value={memo}
                onChange={(e) => setMemo(e.target.value)}
              />
            </div>
          </div>
          <label className="-mt-2 mb-4 flex items-center gap-2 text-sm text-navy/70">
            <input
              type="checkbox"
              className="h-4 w-4 accent-electric"
              checked={toPrint}
              onChange={(e) => setToPrint(e.target.checked)}
            />
            Print paychecks later (check numbers are assigned in Print Checks)
          </label>

          {loading ? (
            <div className="p-8 flex justify-center text-electric">
              <Spinner className="h-6 w-6" />
            </div>
          ) : employees.length === 0 ? (
            <EmptyState
              icon={UserSquare}
              title="No active employees"
              message="Add employees before running batch payroll."
              action={
                <Link href="/employees">
                  <Button>Go to Employees</Button>
                </Link>
              }
            />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th className="w-8">
                      <input
                        type="checkbox"
                        className="accent-electric"
                        aria-label="Select all employees not yet paid for this pay date"
                        checked={unpaidEmployees.length > 0 && unpaidEmployees.every((e) => rows[e.id]?.selected)}
                        onChange={(e) =>
                          setRows((prev) => {
                            const next = { ...prev };
                            // "All" is everyone not yet paid for this pay date; someone just paid
                            // is ticked again only by their own box.
                            for (const emp of unpaidEmployees) {
                              next[emp.id] = { ...next[emp.id], selected: e.target.checked };
                            }
                            return next;
                          })
                        }
                      />
                    </Th>
                    <Th>Employee</Th>
                    <Th>Pay Basis</Th>
                    <Th numeric>Hours</Th>
                    <Th numeric>Amount Override</Th>
                    <Th>Time</Th>
                    <Th>Deductions</Th>
                    <Th numeric>Est. Gross</Th>
                  </tr>
                </thead>
                <tbody>
                  {employees.map((emp) => {
                    const row = rows[emp.id];
                    if (!row) return null;
                    const est = estimatedGross(emp, row);
                    const hoursEditable = emp.payType === 'hourly' && !row.amount;
                    const dedTotal = deductionsTotal(row.deductions);
                    const who = `${emp.firstName} ${emp.lastName}`;
                    return (
                      <Fragment key={emp.id}>
                      <Tr className={row.selected ? undefined : 'opacity-50'}>
                        <Td>
                          <input
                            type="checkbox"
                            className="accent-electric"
                            checked={row.selected}
                            onChange={(e) => updateRow(emp.id, { selected: e.target.checked })}
                          />
                        </Td>
                        <Td className="font-semibold text-navy">
                          {emp.firstName} {emp.lastName}
                          {row.paidOn === payDate && (
                            <span className="ml-2">
                              <Badge tone="success">Paid {formatDate(row.paidOn)}</Badge>
                            </span>
                          )}
                        </Td>
                        <Td className="text-navy/70 text-sm">
                          {PAY_TYPE_LABELS[emp.payType]} — {formatCurrency(emp.payRate)}
                          {emp.payType === 'hourly' && <span className="text-navy/40 text-xs">/hr</span>}
                          {emp.payType === 'salary' && <span className="text-navy/40 text-xs">/yr</span>}
                          {earningItems.length > 0 && (
                            // The earning payroll item decides which expense account the wages post to.
                            <Select
                              aria-label={`Wage item, ${who}`}
                              title="Payroll item: the wages post to its expense account"
                              className="mt-1 w-44 text-xs"
                              value={row.payrollItemId}
                              onChange={(e) => updateRow(emp.id, { payrollItemId: e.target.value })}
                            >
                              <option value="">Default wage account</option>
                              {earningItems.map((i) => (
                                <option key={i.id} value={i.id}>{i.name}</option>
                              ))}
                            </Select>
                          )}
                        </Td>
                        <Td numeric>
                          <Input
                            type="number"
                            min="0"
                            step="0.25"
                            className="w-20 text-right ml-auto"
                            value={row.hours}
                            disabled={!hoursEditable || row.timeEntryIds.length > 0}
                            placeholder={emp.payType === 'hourly' ? '80' : '—'}
                            onChange={(e) => updatePay(emp, { hours: e.target.value })}
                          />
                        </Td>
                        <Td numeric>
                          <Input
                            type="number"
                            min="0"
                            step="0.01"
                            className="w-28 text-right ml-auto"
                            value={row.amount}
                            placeholder={emp.payType === 'commission' ? 'required' : 'optional'}
                            onChange={(e) => updatePay(emp, { amount: e.target.value })}
                          />
                        </Td>
                        <Td>
                          {row.pulledHours ? (
                            <span className="inline-flex items-center gap-2">
                              <Badge tone="info">{row.pulledHours} hrs pulled</Badge>
                              <button
                                type="button"
                                className="text-xs text-navy/40 hover:text-red-500"
                                onClick={() => clearPulledTime(emp.id, emp)}
                                title="Clear pulled time entries"
                              >
                                clear
                              </button>
                            </span>
                          ) : (
                            <Button
                              variant="ghost"
                              size="sm"
                              loading={row.pulling}
                              disabled={!periodStart || !periodEnd}
                              title={
                                !periodStart || !periodEnd
                                  ? 'Set the period dates to pull time entries'
                                  : 'Pull unpaid time entries for the period (hours x pay rate)'
                              }
                              onClick={() => pullTime(emp)}
                            >
                              <Clock className="h-3.5 w-3.5" />
                              Pull time
                            </Button>
                          )}
                        </Td>
                        <Td>
                          <button
                            type="button"
                            className="text-xs text-electric hover:underline whitespace-nowrap"
                            aria-expanded={row.showDeductions}
                            aria-label={`Deductions, ${who}`}
                            onClick={() => updateRow(emp.id, { showDeductions: !row.showDeductions })}
                          >
                            {row.deductions.length === 0
                              ? 'Add'
                              : `${row.deductions.length} · ${formatCurrency(dedTotal.toFixed(2))}`}
                          </button>
                        </Td>
                        <Td numeric className="font-mono text-navy">
                          {est ? formatCurrency(est.toFixed(2)) : <span className="text-red-500 text-xs">needs amount</span>}
                        </Td>
                      </Tr>
                      {row.showDeductions && (
                        <Tr className="bg-slate-50/60">
                          <Td />
                          <Td colSpan={7}>
                            <div className="max-w-3xl py-1">
                              <PaycheckDeductions
                                rows={row.deductions}
                                onChange={(deductions) => updateRow(emp.id, { deductions })}
                                items={payrollItems}
                                gross={est}
                                label={`Deductions from this paycheck: ${who}`}
                                who={who}
                              />
                              <Button variant="ghost" size="sm" loading={row.copying} onClick={() => copyLastDeductions(emp)}>
                                Same as last paycheck
                              </Button>
                            </div>
                          </Td>
                        </Tr>
                      )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </Table>
              <div className="flex items-center justify-between mt-4">
                <p className="text-sm text-navy/60">
                  {selectedEmployees.length} of {employees.length} employees selected —
                  estimated gross{' '}
                  <span className="font-mono font-semibold text-navy">
                    {formatCurrency(totalEstimate.toFixed(2))}
                  </span>
                  {totalDeductions.greaterThan(0) && (
                    <>
                      , deductions{' '}
                      <span className="font-mono font-semibold text-navy">{formatCurrency(totalDeductions.toFixed(2))}</span>
                    </>
                  )}
                  <span className="text-xs text-navy/40 ml-2">
                    (taxes auto-withheld per W-4; failures are reported per employee)
                  </span>
                </p>
                <span className="inline-flex gap-2">
                  <Button
                    variant="secondary"
                    loading={copyingAll}
                    disabled={selectedEmployees.length === 0}
                    title="Fill in each selected employee's deductions from their last paycheck (employees who already have deductions typed here are left alone)"
                    onClick={copyLastDeductionsForAll}
                  >
                    Deductions as last time
                  </Button>
                  <Button
                    variant="secondary"
                    loading={previewing}
                    disabled={selectedEmployees.length === 0 || !payDate}
                    title="Work out each selected paycheck (taxes, deductions and net pay) without saving anything"
                    onClick={handlePreview}
                  >
                    Preview taxes
                  </Button>
                  <Button onClick={askToRun} disabled={selectedEmployees.length === 0 || !payDate}>
                    <Play className="h-4 w-4" />
                    Run Payroll
                  </Button>
                </span>
              </div>
              {preview && (
                <section className="mt-4" aria-label="Paycheck preview">
                  <h3 className="text-sm font-semibold text-navy/60 uppercase tracking-wide mb-2">Paycheck Preview</h3>
                  {!previewShown ? (
                    <p className="text-sm text-navy/60">
                      The pay run was changed after the preview. Click Preview taxes again to see the new figures.
                    </p>
                  ) : (
                    <>
                      <Table>
                        <thead>
                          <tr>
                            <Th>Employee</Th>
                            <Th numeric>Gross</Th>
                            <Th numeric>Employee Taxes</Th>
                            <Th numeric>Deductions</Th>
                            <Th numeric>Net Pay</Th>
                            <Th numeric>Employer Taxes</Th>
                          </tr>
                        </thead>
                        <tbody>
                          {previewShown.map((p) => (
                            <Tr key={p.employeeId}>
                              <Td className="font-semibold text-navy">
                                {p.name}
                                {(p.figures?.notes ?? []).map((n) => (
                                  <div key={n} className="text-[11px] font-normal text-amber-700">{n}</div>
                                ))}
                              </Td>
                              {p.figures ? (
                                <>
                                  <Td numeric className="font-mono text-navy">{formatCurrency(p.figures.grossPay)}</Td>
                                  <Td numeric className="font-mono text-navy">{formatCurrency(p.figures.totalTaxes)}</Td>
                                  <Td numeric className="font-mono text-navy">{formatCurrency(p.figures.totalDeductions)}</Td>
                                  <Td numeric className="font-mono font-semibold text-navy">{formatCurrency(p.figures.netPay)}</Td>
                                  <Td numeric className="font-mono text-navy/70">{formatCurrency(p.figures.totalEmployerTaxes)}</Td>
                                </>
                              ) : (
                                <Td colSpan={5} className="text-xs text-red-600">{p.error}</Td>
                              )}
                            </Tr>
                          ))}
                          <Tr className="font-semibold">
                            <Td className="text-navy">Total</Td>
                            <Td numeric className="font-mono text-navy">{formatCurrency(previewTotal('grossPay'))}</Td>
                            <Td numeric className="font-mono text-navy">{formatCurrency(previewTotal('totalTaxes'))}</Td>
                            <Td numeric className="font-mono text-navy">{formatCurrency(previewTotal('totalDeductions'))}</Td>
                            <Td numeric className="font-mono text-navy">{formatCurrency(previewTotal('netPay'))}</Td>
                            <Td numeric className="font-mono text-navy/70">{formatCurrency(previewTotal('totalEmployerTaxes'))}</Td>
                          </Tr>
                        </tbody>
                      </Table>
                      <p className="text-xs text-navy/50 mt-1">
                        Nothing was saved. Each check is worked out again when the run posts.
                        {previewShown.some((p) => p.error) && ' The total leaves out the checks that could not be worked out.'}
                      </p>
                    </>
                  )}
                </section>
              )}
            </>
          )}
        </div>
      </Card>

      {/* ---- Past runs ---- */}
      <Card>
        <div className="px-5 pt-4 pb-2">
          <h2 className="text-sm font-semibold text-navy/60 uppercase tracking-wide">Past Pay Runs</h2>
        </div>
        {loading ? (
          <div className="p-8 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : runs.length === 0 ? (
          <div className="p-8 text-center text-navy/40 text-sm">No pay runs yet.</div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th className="w-8" />
                <Th>Pay Date</Th>
                <Th>Period</Th>
                <Th>Memo</Th>
                <Th numeric>Paychecks</Th>
                <Th numeric>Total Gross</Th>
                <Th numeric>Total Net</Th>
              </tr>
            </thead>
            <tbody>
              {runs.map((run) => (
                <Fragment key={run.id}>
                  <Tr
                    className="cursor-pointer"
                    onClick={() => setExpandedRun(expandedRun === run.id ? null : run.id)}
                  >
                    <Td>
                      {expandedRun === run.id ? (
                        <ChevronDown className="h-4 w-4 text-navy/40" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-navy/40" />
                      )}
                    </Td>
                    <Td className="font-semibold text-navy">{formatDate(run.payDate)}</Td>
                    <Td className="text-navy/50 text-xs">
                      {run.periodStart && run.periodEnd
                        ? `${formatDate(run.periodStart)} - ${formatDate(run.periodEnd)}`
                        : '-'}
                    </Td>
                    <Td className="text-navy/70">{run.memo ?? '-'}</Td>
                    <Td numeric className="text-navy/70">{run.paychecks.length}</Td>
                    <Td numeric className="font-mono text-navy">{formatCurrency(run.totalGross)}</Td>
                    <Td numeric className="font-mono font-semibold text-navy">{formatCurrency(run.totalNet)}</Td>
                  </Tr>
                  {expandedRun === run.id &&
                    run.paychecks.map((pc) => (
                      <Tr key={pc.id} className="bg-slate-50/60">
                        <Td />
                        <Td className="text-navy/70 pl-8" colSpan={3}>
                          {pc.employeeName}
                          {pc.isVoid && (
                            <Badge tone="void" className="ml-2">Void</Badge>
                          )}
                        </Td>
                        <Td />
                        <Td numeric className="font-mono text-navy/70">{formatCurrency(pc.grossPay)}</Td>
                        <Td numeric className="font-mono text-navy/70">{formatCurrency(pc.netPay)}</Td>
                      </Tr>
                    ))}
                </Fragment>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* ---- Run confirmation ---- */}
      <ConfirmDialog
        open={confirmOpen}
        title="Run payroll?"
        message={`Post ${selectedEmployees.length} paycheck${selectedEmployees.length === 1 ? '' : 's'} dated ${payDate} (estimated gross ${formatCurrency(totalEstimate.toFixed(2))}${
          totalDeductions.greaterThan(0) ? `, deductions ${formatCurrency(totalDeductions.toFixed(2))}` : ', no deductions'
        })? Taxes are withheld automatically; each check posts to the GL.${
          toPrint ? ' The checks wait in Print Checks to be printed, where their numbers are assigned.' : ''
        }${
          paidAgain.length
            ? ` ${paidAgain.map((e) => `${e.firstName} ${e.lastName}`).join(', ')} already ${paidAgain.length === 1 ? 'has' : 'have'} a paycheck dated ${payDate} from this screen: this posts a second one.`
            : ''
        }`}
        confirmLabel="Run Payroll"
        loading={running}
        onConfirm={handleRun}
        onClose={() => setConfirmOpen(false)}
      />
    </main>
  );
}
