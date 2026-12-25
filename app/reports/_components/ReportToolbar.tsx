'use client';

/**
 * Shared report toolbar — one component gives every report page identical
 * Export CSV / Excel / PDF / Print / Email controls plus customization:
 *  - custom report header & subtitle (per-run, applied on screen, in print and
 *    in every export format)
 *  - optional column show/hide picker
 *  - optional accrual/cash basis toggle
 *
 * CSV is built client-side; Excel and PDF post the current table to
 * POST /api/export/reports (server renders via lib/export). Print uses
 * window.print() with the @media print rules in app/reports/print.css.
 * Email sends the report as a PDF or Excel attachment through the company's
 * mail server (POST /api/export/reports/email; Preferences > Send Forms), as a
 * scheduled report is sent. Without a mail server it says how to set one up,
 * and "Open in my email program" still starts a draft there (the file is then
 * attached by hand).
 *
 * Excel, PDF and Email need the Print right of the report on screen (or, as
 * before, of Company & Financial reports): the page names it (`reportKey`, else
 * its own path) and the server checks that report's activity
 * (lib/services/reportExport.ts). The same rule (lib/reports/exportRight.ts)
 * greys those buttons out here, and CSV and Print too when the report's own
 * activity has a Print right the role lacks: those two are made in the browser,
 * so this is the only place they can be held back (gap audit F31-04).
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import { openMailDraft } from '@/lib/mailLink';
import { usePathname, useRouter } from 'next/navigation';
import {
  Columns3,
  FileDown,
  FileSpreadsheet,
  FileText,
  Mail,
  Printer,
  RotateCcw,
  Settings2,
} from 'lucide-react';
import { Button, Input, Label, Modal, Select, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { useMe } from '@/lib/usePermissions';
import { downloadCsv, type CsvCell } from './shared';
import { RESET_COLUMN_WIDTHS_EVENT } from './ReportColumnSizer';
import { exportNotes, withNoteRows } from '@/lib/reports/exportNotes';
import { mayCopyReportInBrowser, mayExportReport } from '@/lib/reports/exportRight';

/** Tooltip and note on the buttons a role without the report's Print right cannot use. */
const NO_PRINT_RIGHT = 'Your role cannot print or export this report. Ask your administrator for access.';
/** The same, when only the files (Excel, PDF, Email) are held back. */
const NO_FILE_RIGHT = 'Your role cannot save this report as Excel or PDF or email it. Ask your administrator for access.';

export interface ExportColumn {
  header: string;
  numeric?: boolean;
}

/** The currently rendered report as a flat exportable table. */
export interface ExportTable {
  /** Download base name, no extension (e.g. 'profit-loss'). */
  filename: string;
  title: string;
  subtitle?: string;
  columns: ExportColumn[];
  rows: CsvCell[][];
  /**
   * The same rows with their amounts as the page shows them (the standard report's Fonts &
   * Numbers), for a PDF, which is a printed copy. CSV and Excel always use `rows`: plain amounts a
   * spreadsheet can add up. Without it the PDF prints `rows`.
   */
  pdfRows?: CsvCell[][];
  /** Footer/totals rows (rendered bold in PDF, appended in CSV/Excel). */
  totals?: CsvCell[][];
  /** Force PDF orientation (defaults to landscape when > 6 columns). */
  landscape?: boolean;
  /**
   * The notes shown under the report ("only the first 50,000 lines…"). They go into every
   * export, so a file of a report that was cut short says so too.
   */
  notes?: string[];
}

export interface ColumnToggle {
  key: string;
  label: string;
  visible: boolean;
}

/** The custom report header and subtitle typed under Customize ('' = the report's own). */
export interface ReportHeader {
  title: string;
  subtitle: string;
}

export default function ReportToolbar({
  table,
  disabled,
  basis,
  basisNav,
  columnPicker,
  onToggleColumn,
  onShowAllColumns,
  className,
  reportKey,
  csvLabel = 'CSV',
  header,
  onHeaderChange,
  suppressHeaderBanner,
}: {
  /** Null while the report is still loading — buttons disable themselves. */
  table: ExportTable | null;
  disabled?: boolean;
  /** Accrual/cash toggle, only for reports with a cash-basis variant. */
  basis?: { value: 'accrual' | 'cash'; onChange: (value: 'accrual' | 'cash') => void };
  /**
   * Serializable variant of `basis` for server-rendered pages: navigates to the
   * accrual/cash sibling report instead of invoking a callback, preserving active URL params.
   */
  basisNav?: { value: 'accrual' | 'cash'; accrualHref: string; cashHref: string };
  /** Column show/hide picker entries (controlled by the page). */
  columnPicker?: ColumnToggle[];
  onToggleColumn?: (key: string) => void;
  /** Restore all hidden columns in one click. */
  onShowAllColumns?: () => void;
  className?: string;
  /**
   * The report's key in lib/reports/catalog.ts, when the page knows it: Excel, PDF and Email then
   * need the Print right of that report. Without it, the page's path decides.
   */
  reportKey?: string;
  /** Optional label for the CSV export button (defaults to "CSV"). */
  csvLabel?: string;
  /**
   * The custom header, when the page keeps it (the standard report viewer memorizes it with the
   * report). Without these two the toolbar keeps it for this run only.
   */
  header?: ReportHeader;
  onHeaderChange?: (header: ReportHeader) => void;
  /** When the host page already renders customTitle/customSubtitle inside PageHeader (avoids double title on screen/print). */
  suppressHeaderBanner?: boolean;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const [busy, setBusy] = useState<'xlsx' | 'pdf' | null>(null);
  const [showCustomize, setShowCustomize] = useState(false);
  const [showColumns, setShowColumns] = useState(false);
  const [ownHeader, setOwnHeader] = useState<ReportHeader>({ title: '', subtitle: '' });
  const [emailOpen, setEmailOpen] = useState(false);
  const { title: customTitle, subtitle: customSubtitle } = header && onHeaderChange ? header : ownHeader;
  const setHeader = (next: ReportHeader) => {
    if (header && onHeaderChange) onHeaderChange(next);
    else setOwnHeader(next);
  };

  // Escape closes whichever inline toolbar popover (Columns / Customize) is open before WindowList sees it.
  useEffect(() => {
    if (!showColumns && !showCustomize) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.key !== 'Escape' || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      e.preventDefault();
      e.stopPropagation();
      setShowColumns(false);
      setShowCustomize(false);
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [showColumns, showCustomize]);

  /** Preserve active query parameters (dates, filters, classId…) when switching via basisNav. */
  const navigateBasis = (targetHref: string) => {
    if (typeof window === 'undefined') {
      router.push(targetHref);
      return;
    }
    try {
      const current = new URLSearchParams(window.location.search);
      current.delete('basis');
      const target = new URL(targetHref, 'http://ironbooks.local');
      for (const [k, v] of current.entries()) {
        if (!target.searchParams.has(k)) target.searchParams.set(k, v);
      }
      router.push(`${target.pathname}${target.search}${target.hash}`);
    } catch {
      router.push(targetHref);
    }
  };

  const hiddenCount = columnPicker ? columnPicker.filter((c) => !c.visible).length : 0;
  const hasCustomHeader = Boolean(customTitle.trim() || customSubtitle.trim());

  const off = disabled || !table;
  const effTitle = (t: ExportTable) => customTitle.trim() || t.title;
  const effSubtitle = (t: ExportTable) => customSubtitle.trim() || t.subtitle || '';
  // Which report this is, for the Print right the server asks for.
  const reportRef = reportKey || pathname || undefined;
  // The same rule as the server, so a button it would refuse is greyed out instead. Until the rights
  // are known (or when they cannot be read) everything is offered and the server decides.
  const { me } = useMe();
  const access = me?.permissions ? { permissions: me.permissions, activities: me.activities ?? undefined } : null;
  const mayFile = !access || mayExportReport(access, reportRef);
  const mayCopy = !access || mayCopyReportInBrowser(access, reportRef);
  const fileOff = off || !mayFile;
  const copyOff = off || !mayCopy;
  const lockedTitle = (ok: boolean) => (ok ? undefined : mayCopy ? NO_FILE_RIGHT : NO_PRINT_RIGHT);

  /** The body of an Excel / PDF file of the table on screen (downloaded or emailed). */
  const filePayload = (t: ExportTable, format: 'xlsx' | 'pdf') => ({
    format,
    filename: t.filename,
    title: effTitle(t),
    subtitle: effSubtitle(t) || undefined,
    columns: t.columns,
    rows: format === 'pdf' && t.pdfRows ? t.pdfRows : t.rows,
    totals: t.totals,
    notes: exportNotes(t.notes).slice(0, 50),
    landscape: t.landscape,
    ...(reportRef ? { report: reportRef } : {}),
  });

  const exportCsv = () => {
    if (!table) return;
    const sub = effSubtitle(table);
    downloadCsv(
      `${table.filename}.csv`,
      sub ? `${effTitle(table)} — ${sub}` : effTitle(table),
      table.columns.map((c) => c.header),
      withNoteRows([...table.rows, ...(table.totals ?? [])], table.notes),
    );
  };

  const exportFile = async (format: 'xlsx' | 'pdf') => {
    if (!table) return;
    setBusy(format);
    try {
      const res = await fetch('/api/export/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(filePayload(table, format)),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        throw new Error(data?.error || `${format.toUpperCase()} export failed.`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${table.filename}.${format}`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err) {
      toast(err instanceof Error ? err.message : `${format.toUpperCase()} export failed.`, 'danger');
    } finally {
      setBusy(null);
    }
  };

  /** A draft in the person's own email program, with the file to attach by hand. */
  const openInMailProgram = () => {
    if (!table) return;
    const subject = encodeURIComponent(effTitle(table));
    const body = encodeURIComponent(
      `${effTitle(table)}${effSubtitle(table) ? ` (${effSubtitle(table)})` : ''}\n\n` +
        'Export the report from Ironbooks (CSV, Excel or PDF) and attach the downloaded file to this email.',
    );
    // A new window, not a navigation: the desktop shell blocks navigating away (lib/mailLink.ts).
    openMailDraft(`mailto:?subject=${subject}&body=${body}`);
  };

  return (
    <>
      {/* Custom header is NOT print-hidden — it shows on screen and on paper (unless the host page already renders it in PageHeader). */}
      {!suppressHeaderBanner && (customTitle.trim() || customSubtitle.trim()) && (
        <div className="mb-3">
          {customTitle.trim() && (
            <div className="text-lg font-bold text-navy">{customTitle.trim()}</div>
          )}
          {customSubtitle.trim() && (
            <div className="text-sm text-navy/60">{customSubtitle.trim()}</div>
          )}
        </div>
      )}

      <div className={`print-hidden mb-4 ${className ?? ''}`} data-filter-form="">
        <div className="flex items-center gap-2 flex-wrap">
          {basisNav && (
            <div className="flex rounded-lg border border-slate-200 overflow-hidden mr-1" role="group" aria-label="Report basis">
              {(['accrual', 'cash'] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() =>
                    b !== basisNav.value &&
                    navigateBasis(b === 'accrual' ? basisNav.accrualHref : basisNav.cashHref)
                  }
                  className={`px-3 py-1.5 text-xs font-semibold transition-colors ${
                    basisNav.value === b
                      ? 'bg-electric text-white'
                      : 'bg-white text-navy/60 hover:bg-electric/5'
                  }`}
                >
                  {b === 'accrual' ? 'Accrual' : 'Cash'}
                </button>
              ))}
            </div>
          )}
          {basis && (
            <div className="flex rounded-lg border border-slate-200 overflow-hidden mr-1" role="group" aria-label="Report basis">
              {(['accrual', 'cash'] as const).map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => basis.onChange(b)}
                  className={`px-3 py-1.5 text-xs font-semibold transition-colors ${
                    basis.value === b
                      ? 'bg-electric text-white'
                      : 'bg-white text-navy/60 hover:bg-electric/5'
                  }`}
                >
                  {b === 'accrual' ? 'Accrual' : 'Cash'}
                </button>
              ))}
            </div>
          )}

          <Button variant="secondary" size="sm" disabled={copyOff} title={lockedTitle(mayCopy)} onClick={exportCsv}>
            <FileDown className="h-4 w-4" />
            {csvLabel}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={fileOff}
            title={lockedTitle(mayFile)}
            loading={busy === 'xlsx'}
            onClick={() => exportFile('xlsx')}
          >
            <FileSpreadsheet className="h-4 w-4" />
            Excel
          </Button>
          <Button
            variant="secondary"
            size="sm"
            disabled={fileOff}
            title={lockedTitle(mayFile)}
            loading={busy === 'pdf'}
            onClick={() => exportFile('pdf')}
          >
            <FileText className="h-4 w-4" />
            PDF
          </Button>
          <Button variant="secondary" size="sm" disabled={copyOff} title={lockedTitle(mayCopy)} onClick={() => window.print()}>
            <Printer className="h-4 w-4" />
            Print
          </Button>
          <Button variant="secondary" size="sm" disabled={fileOff} title={lockedTitle(mayFile)} onClick={() => setEmailOpen(true)}>
            <Mail className="h-4 w-4" />
            Email
          </Button>
          {!mayFile && (
            <span data-report-print-locked className="text-xs text-navy/50">
              {mayCopy ? NO_FILE_RIGHT : NO_PRINT_RIGHT}
            </span>
          )}

          {columnPicker && columnPicker.length > 0 && (
            <Button
              variant="secondary"
              size="sm"
              aria-expanded={showColumns}
              onClick={() => {
                setShowColumns((v) => !v);
                setShowCustomize(false);
              }}
            >
              <Columns3 className="h-4 w-4" />
              Columns
              {hiddenCount > 0 && (
                <span className="ml-0.5 rounded-full bg-electric/15 px-1.5 py-0.2 text-[11px] font-semibold text-electric tabular-nums">
                  {hiddenCount} hidden
                </span>
              )}
            </Button>
          )}
          <Button
            variant="secondary"
            size="sm"
            aria-expanded={showCustomize}
            onClick={() => {
              setShowCustomize((v) => !v);
              setShowColumns(false);
            }}
          >
            <Settings2 className="h-4 w-4" />
            Customize
            {hasCustomHeader && (
              <span aria-hidden="true" className="ml-0.5 inline-block h-2 w-2 rounded-full bg-electric" />
            )}
          </Button>
        </div>

        {showColumns && columnPicker && (
          <div className="mt-2 rounded-xl border border-slate-200 bg-white p-3 max-w-2xl shadow-sm space-y-2.5">
            <div className="flex flex-wrap gap-x-5 gap-y-2">
              {columnPicker.map((col) => (
                <label key={col.key} className="flex items-center gap-1.5 text-sm text-navy cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={col.visible}
                    onChange={() => onToggleColumn?.(col.key)}
                    className="accent-electric"
                  />
                  {col.label}
                </label>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 pt-2 text-xs">
              {hiddenCount > 0 && onShowAllColumns && (
                <button type="button" onClick={onShowAllColumns} className="font-medium text-electric hover:underline">
                  Show all columns
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  window.dispatchEvent(new Event(RESET_COLUMN_WIDTHS_EVENT));
                  toast('Column widths reset to automatic.', 'info');
                }}
                className="inline-flex items-center gap-1 font-medium text-navy/65 hover:text-electric"
              >
                <RotateCcw className="h-3 w-3" aria-hidden="true" />
                Reset column widths
              </button>
              <span className="text-navy/40 ml-auto">Tip: drag a column edge to resize, or double-click it to reset.</span>
            </div>
          </div>
        )}

        {showCustomize && (
          <div className="mt-2 rounded-xl border border-slate-200 bg-white p-3 flex items-end gap-3 flex-wrap max-w-2xl shadow-sm">
            <div className="min-w-[220px]">
              <Label htmlFor="report-custom-title">Report header</Label>
              <Input
                id="report-custom-title"
                placeholder={table?.title ?? 'Custom header'}
                value={customTitle}
                onChange={(e) => setHeader({ title: e.target.value, subtitle: customSubtitle })}
              />
            </div>
            <div className="min-w-[220px]">
              <Label htmlFor="report-custom-subtitle">Subtitle</Label>
              <Input
                id="report-custom-subtitle"
                placeholder={table?.subtitle ?? 'Custom subtitle'}
                value={customSubtitle}
                onChange={(e) => setHeader({ title: customTitle, subtitle: e.target.value })}
              />
            </div>
            <p className="text-xs text-navy/40 mb-2 basis-full">
              {header && onHeaderChange
                ? 'Applied to the printed page and to CSV / Excel / PDF exports and emails, and kept when you memorize the report.'
                : 'Applied to the printed page and to CSV / Excel / PDF exports and emails for this run.'}
            </p>
          </div>
        )}
      </div>

      {table && (
        <EmailReportDialog
          open={emailOpen}
          onClose={() => setEmailOpen(false)}
          title={effTitle(table)}
          payload={(format) => filePayload(table, format)}
          onMailProgram={openInMailProgram}
        />
      )}
    </>
  );
}

/**
 * Email the report on screen as a PDF or Excel attachment through the company's mail server. Says
 * so when no mail server is set up (with the way to Preferences > Send Forms) and offers the
 * person's own email program instead.
 */
function EmailReportDialog({
  open,
  onClose,
  title,
  payload,
  onMailProgram,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  payload: (format: 'xlsx' | 'pdf') => Record<string, unknown>;
  onMailProgram: () => void;
}) {
  // 'unknown': the status could not be read; Send is offered and the server says what is wrong.
  // 'password_not_here': set up in the file, but its password was typed on another computer (F55-05).
  const [mail, setMail] = useState<'loading' | 'ready' | 'not_set_up' | 'password_not_here' | 'unknown'>('loading');
  const [to, setTo] = useState('');
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [format, setFormat] = useState<'pdf' | 'xlsx'>('pdf');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setSubject(title);
    setError(null);
    setMail('loading');
    let live = true;
    api
      .get<{ configured: boolean; passwordNotHere?: boolean }>('/api/email/status')
      .then((s) => live && setMail(s.configured ? 'ready' : s.passwordNotHere ? 'password_not_here' : 'not_set_up'))
      .catch(() => live && setMail('unknown'));
    return () => {
      live = false;
    };
  }, [open, title]);

  const send = async () => {
    setSending(true);
    setError(null);
    try {
      const r = await api.post<{ to: string }>(
        '/api/export/reports/email',
        { ...payload(format), to: to.trim(), subject: subject.trim() || undefined, message: message.trim() || undefined },
        { noUndo: true },
      );
      toast(`Report emailed to ${r.to}.`, 'success');
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'The report could not be emailed.');
    } finally {
      setSending(false);
    }
  };

  const canSend = mail === 'ready' || mail === 'unknown';
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Email report"
      confirmChanges={false}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={() => {
              onMailProgram();
              onClose();
            }}
          >
            Open in my email program
          </Button>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={sending} onClick={() => void send()} disabled={!canSend || !to.trim()}>
            Send
          </Button>
        </>
      }
    >
      {mail === 'not_set_up' && (
        <p role="note" data-report-email-setup className="mb-3 rounded-lg border border-gold/40 bg-gold/10 p-3 text-sm text-navy/80">
          Email is not set up for this company file, so Ironbooks cannot send the report itself.{' '}
          <Link href="/settings?tab=sendForms" className="font-semibold text-electric hover:underline">
            Set up email
          </Link>{' '}
          (Preferences &gt; Send Forms), or use Open in my email program and attach an exported file by hand.
        </p>
      )}
      {mail === 'password_not_here' && (
        <p role="note" data-report-email-setup className="mb-3 rounded-lg border border-gold/40 bg-gold/10 p-3 text-sm text-navy/80">
          Email is set up, but the mail server password is kept on the computer where it was typed.{' '}
          <Link href="/settings?tab=sendForms" className="font-semibold text-electric hover:underline">
            Type it once
          </Link>{' '}
          under Preferences &gt; Send Forms and save, or use Open in my email program and attach an exported file by hand.
        </p>
      )}
      <p className="mb-3 text-sm text-navy/60">
        Sends the report as it is on screen, with your custom header, as an attachment from the company&apos;s email address.
      </p>
      <div className="space-y-3">
        <div>
          <Label htmlFor="report-email-to">To</Label>
          <Input
            id="report-email-to"
            value={to}
            placeholder="name@example.com"
            autoComplete="off"
            onChange={(e) => setTo(e.target.value)}
            autoFocus
          />
          <p className="mt-1 text-xs text-navy/50">Separate several addresses with commas.</p>
        </div>
        <div>
          <Label htmlFor="report-email-subject">Subject</Label>
          <Input id="report-email-subject" value={subject} maxLength={255} onChange={(e) => setSubject(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="report-email-format">Attach as</Label>
          <Select id="report-email-format" value={format} onChange={(e) => setFormat(e.target.value === 'xlsx' ? 'xlsx' : 'pdf')}>
            <option value="pdf">PDF</option>
            <option value="xlsx">Excel workbook</option>
          </Select>
        </div>
        <div>
          <Label htmlFor="report-email-message">Message (optional)</Label>
          <textarea
            id="report-email-message"
            className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-navy outline-none focus:border-electric focus:ring-4 focus:ring-electric/20"
            value={message}
            rows={4}
            maxLength={5000}
            placeholder="Leave blank for a short note saying what is attached."
            onChange={(e) => setMessage(e.target.value)}
          />
        </div>
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
          {error}
        </p>
      )}
    </Modal>
  );
}
