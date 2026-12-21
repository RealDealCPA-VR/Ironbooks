'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { CalendarClock, AlertTriangle, CheckCircle2, Lock } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Label,
  Modal,
  PageHeader,
  toast,
} from '@/components/ui';
import { SetClosingDateDialog } from '@/components/SetClosingDateDialog';
import { api } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface CloseResult {
  entryId: string;
  entryNumber: number;
  description: string;
  date: string;
  netIncome: string;
  totalRevenue: string;
  totalExpenses: string;
  /** The account the net income went to (the equity account of type Retained Earnings). */
  retainedEarnings?: { code: string; name: string };
}

/** GET /api/year-end-close (lib/services/fiscalClose.ts yearEndCloseStatus). */
interface CloseStatus {
  today: string;
  fiscalYearEnd: string;
  lastEndedFiscalYear: number;
  runningFiscalYear: { fiscalYear: number; endsOn: string; closableFrom: string };
  closedYears: { fiscalYear: number; entryId: string; entryNumber: number; date: string; reference: string | null }[];
}

// ---------------------------------------------------------------------------
// Confirmation modal
// ---------------------------------------------------------------------------

interface ConfirmModalProps {
  open: boolean;
  fiscalYear: number;
  running: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

function ConfirmModal({ open, fiscalYear, running, onConfirm, onClose }: ConfirmModalProps) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Confirm Year-End Close"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={running}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={running}>
            Close FY {fiscalYear}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg bg-gold/10 border border-gold/30 px-4 py-3">
          <AlertTriangle className="h-5 w-5 text-gold mt-0.5 flex-shrink-0" />
          <div className="text-sm text-navy/80">
            <p className="font-semibold text-navy mb-1">This action cannot be undone without voiding the closing entry.</p>
            <p>
              Running year-end close for <strong>Fiscal Year {fiscalYear}</strong> will post a
              journal entry that zeros out all revenue and expense accounts and transfers
              net income into your <strong>Retained Earnings</strong> account.
            </p>
          </div>
        </div>
        <p className="text-sm text-navy/60">
          Make sure you have reviewed all transactions for FY {fiscalYear} and that the trial
          balance is balanced before proceeding.
        </p>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Result card
// ---------------------------------------------------------------------------

interface ResultCardProps {
  result: CloseResult;
}

function ResultCard({ result }: ResultCardProps) {
  const netPositive = parseFloat(result.netIncome) >= 0;

  return (
    <Card className="p-6 mt-6">
      <div className="flex items-center gap-3 mb-5">
        <CheckCircle2 className="h-6 w-6 text-emerald flex-shrink-0" />
        <div>
          <p className="font-bold text-navy text-lg">Year-End Close Completed</p>
          <p className="text-sm text-navy/50">Journal Entry #{result.entryNumber}</p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 mb-5">
        <div className="rounded-xl bg-navy/5 px-4 py-3">
          <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">
            Total Revenue
          </p>
          <p className="text-xl font-bold text-emerald tabular-nums">
            {formatCurrency(result.totalRevenue)}
          </p>
        </div>
        <div className="rounded-xl bg-navy/5 px-4 py-3">
          <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">
            Total Expenses
          </p>
          <p className="text-xl font-bold text-red-500 tabular-nums">
            {formatCurrency(result.totalExpenses)}
          </p>
        </div>
        <div className="rounded-xl bg-navy/5 px-4 py-3">
          <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">
            Net Income
          </p>
          <p
            className={`text-xl font-bold tabular-nums ${
              netPositive ? 'text-emerald' : 'text-red-500'
            }`}
          >
            {formatCurrency(result.netIncome)}
          </p>
        </div>
      </div>

      <div className="rounded-lg border border-slate-200 px-4 py-3 bg-slate-50 text-sm text-navy/70">
        <span className="font-semibold text-navy">Closing Entry: </span>
        {result.description}
        <span className="ml-3 text-navy/40 text-xs">
          {result.date ? formatDate(result.date) : ''}
        </span>
      </div>

      <p className="mt-3 text-xs text-navy/40">
        Net income of {formatCurrency(result.netIncome)} has been transferred to{' '}
        {result.retainedEarnings
          ? `${result.retainedEarnings.code} · ${result.retainedEarnings.name}`
          : 'Retained Earnings'}
        . Revenue and expense accounts are now zeroed out for the new fiscal year.
      </p>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Closing date
// ---------------------------------------------------------------------------

interface ClosingDateSettings {
  closingDate: string | null;
  hasPassword: boolean;
}

/**
 * The closing date and the Set Closing Date dialog. With QuickBooks names on, the sidebar calls
 * this page "Set Closing Date" (QuickBooks closes a year by setting the closing date, not with a
 * closing entry), so the page has to offer it, not only the closing entry below.
 * Hidden when the closing date cannot be read (a role without Closing Date access).
 */
function ClosingDateCard({ suggestedDate }: { suggestedDate: string | null }) {
  const [settings, setSettings] = useState<ClosingDateSettings | null>(null);
  const [open, setOpen] = useState(false);

  function load() {
    api
      .get<ClosingDateSettings>('/api/company/closing-date')
      .then(setSettings)
      .catch(() => setSettings(null));
  }
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!settings) return null;
  return (
    <Card className="p-6 mb-6">
      <div className="flex items-start gap-3">
        <Lock className="h-5 w-5 text-navy/50 mt-0.5 flex-shrink-0" />
        <div className="flex-1">
          <p className="font-semibold text-navy">Closing Date</p>
          <p className="text-sm text-navy/70 mt-1">
            {settings.closingDate
              ? `Books are closed through ${formatDate(settings.closingDate)}${settings.hasPassword ? ' (password protected)' : ''}.`
              : 'No closing date is set.'}{' '}
            Transactions dated on or before the closing date can&apos;t be added, changed or voided without the
            closing date password.
          </p>
          <Button variant="secondary" className="mt-4" onClick={() => setOpen(true)}>
            <Lock className="h-4 w-4" />
            Set Closing Date…
          </Button>
        </div>
      </div>
      {open && (
        <SetClosingDateDialog
          suggestedDate={suggestedDate}
          onClose={() => {
            setOpen(false);
            load();
          }}
        />
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Years already closed
// ---------------------------------------------------------------------------

function ClosedYearsCard({ closedYears }: { closedYears: CloseStatus['closedYears'] }) {
  return (
    <Card className="p-6 mt-6">
      <p className="font-semibold text-navy mb-3">Years Already Closed</p>
      {closedYears.length === 0 ? (
        <p className="text-sm text-navy/60">No fiscal year has been closed with a closing entry yet.</p>
      ) : (
        <ul className="divide-y divide-slate-100 text-sm" aria-label="Years already closed">
          {closedYears.map((c) => (
            <li key={c.entryId} className="flex items-center justify-between py-2">
              <span className="font-semibold text-navy">FY {c.fiscalYear}</span>
              <span className="text-navy/60">
                <Link href={`/journal?focus=${c.entryId}`} className="text-electric font-semibold hover:underline">
                  Journal Entry #{c.entryNumber}
                </Link>
                <span className="ml-3 text-xs text-navy/40">dated {formatDate(c.date)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function YearEndPage() {
  const currentYear = new Date().getFullYear();
  const [fiscalYear, setFiscalYear] = useState<string>(String(currentYear - 1));
  const [showConfirm, setShowConfirm] = useState(false);
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<CloseResult | null>(null);
  // The years already closed and the newest year that has ended (null until read, or when the
  // read fails: the server still refuses a year that has not ended).
  const [status, setStatus] = useState<CloseStatus | null>(null);
  // Once someone types a year, a late answer must not replace it.
  const yearTouched = useRef(false);

  function loadStatus() {
    api
      .get<CloseStatus>('/api/year-end-close')
      .then((s) => {
        setStatus(s);
        // Start on the most recent fiscal year that has ended (the browser's calendar year minus
        // one is wrong for a fiscal year that does not end on Dec 31).
        if (!yearTouched.current) setFiscalYear(String(s.lastEndedFiscalYear));
      })
      .catch(() => setStatus(null));
  }
  useEffect(() => {
    loadStatus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const yearNum = parseInt(fiscalYear, 10);
  const yearValid =
    !isNaN(yearNum) && yearNum >= 1900 && yearNum <= 2100;
  // A year whose last day has not passed: the close refuses it (lib/services/fiscalClose.ts).
  const notEnded = !!status && yearValid && yearNum > status.lastEndedFiscalYear;
  const alreadyClosed = status && yearValid ? status.closedYears.filter((c) => c.fiscalYear === yearNum) : [];

  async function handleClose() {
    if (!yearValid) {
      toast('Please enter a valid four-digit fiscal year.', 'danger');
      return;
    }
    setRunning(true);
    try {
      const data = await api.post<CloseResult>('/api/year-end-close', {
        fiscalYear: yearNum,
      });
      setResult(data);
      toast(`FY ${yearNum} closed successfully.`, 'success');
      setShowConfirm(false);
      yearTouched.current = true; // keep the year just closed on screen
      loadStatus();
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : 'Failed to run year-end close.';
      toast(msg, 'danger');
    } finally {
      setRunning(false);
    }
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Year-End Close" icon={CalendarClock} />

      <div className="max-w-xl">
        {/* After a close, the dialog starts at the closed year's last day (the closing entry's date). */}
        <ClosingDateCard suggestedDate={result?.date ? result.date.slice(0, 10) : null} />

        <Card className="p-6">
          <p className="text-sm text-navy/70 mb-5">
            Year-end close zeroes out all revenue and expense accounts for the selected fiscal year
            and transfers net income into your <strong>Retained Earnings</strong> account. Run this once
            at the end of each fiscal year after all transactions have been entered and reviewed.
          </p>

          <div className="mb-5">
            <Label htmlFor="fiscal-year">Fiscal Year</Label>
            <Input
              id="fiscal-year"
              type="number"
              min="1900"
              max="2100"
              step="1"
              placeholder="e.g. 2024"
              value={fiscalYear}
              onChange={(e) => {
                yearTouched.current = true;
                setFiscalYear(e.target.value);
                setResult(null);
              }}
              className="w-40"
            />
            {fiscalYear && !yearValid && (
              <p className="mt-1 text-xs text-red-500">
                Enter a valid year between 1900 and 2100.
              </p>
            )}
          </div>

          {notEnded && status ? (
            <div
              role="alert"
              className="flex items-start gap-3 rounded-lg bg-red-50 border border-red-200 px-4 py-3 mb-5"
            >
              <AlertTriangle className="h-5 w-5 text-red-500 mt-0.5 flex-shrink-0" />
              <p className="text-xs text-navy/80">
                {yearNum === status.runningFiscalYear.fiscalYear
                  ? `Fiscal year ${yearNum} ends on ${formatDate(status.runningFiscalYear.endsOn)} and has not ended yet. You can close it on or after ${formatDate(status.runningFiscalYear.closableFrom)}, once all of the year's transactions are entered.`
                  : `Fiscal year ${yearNum} has not ended yet. The most recent fiscal year that has ended is FY ${status.lastEndedFiscalYear}.`}
              </p>
            </div>
          ) : (
            <div className="flex items-start gap-3 rounded-lg bg-gold/10 border border-gold/30 px-4 py-3 mb-5">
              <AlertTriangle className="h-5 w-5 text-gold mt-0.5 flex-shrink-0" />
              <p className="text-xs text-navy/70">
                This will post a permanent journal entry. Ensure your fiscal year {yearValid ? yearNum : '___'}{' '}
                books are complete and reviewed before proceeding.
              </p>
            </div>
          )}

          {alreadyClosed.length > 0 && (
            <p className="text-xs text-navy/70 mb-5">
              FY {yearNum} is already closed (
              {alreadyClosed.map((c) => `Journal Entry #${c.entryNumber}`).join(', ')}). Running the close again
              only closes what has been entered for that year since.
            </p>
          )}

          <Button
            onClick={() => setShowConfirm(true)}
            disabled={!yearValid || notEnded || running}
          >
            <CalendarClock className="h-4 w-4" />
            Run Year-End Close for FY {yearValid ? yearNum : '—'}
          </Button>
        </Card>

        {result && <ResultCard result={result} />}

        {status && <ClosedYearsCard closedYears={status.closedYears} />}
      </div>

      <ConfirmModal
        open={showConfirm}
        fiscalYear={yearNum}
        running={running}
        onConfirm={handleClose}
        onClose={() => setShowConfirm(false)}
      />
    </main>
  );
}
