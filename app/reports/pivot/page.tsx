'use client';

/**
 * Advanced Reporting (lite): pick what goes down the side, what goes across the top and what to
 * add up — over your ledger lines or your item sales. Settings live in the URL so Back from
 * QuickZoom restores the exact table, scroll position, and highlighted row.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ChevronRight, Grid3x3, Type } from 'lucide-react';
import { Button, Card, Input, Label, PageHeader, Select, Spinner, toast } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { todayISO } from '@/lib/dates';
import { resolveClientDateMacro } from '@/lib/reports/dates';
import { formattedTableRows, reportToTable, type StdReport } from '@/lib/reports/types';
import ReportToolbar from '../_components/ReportToolbar';
import StdReportTable, { useCollapse } from '../_components/StdReportTable';
import NumberFormatPanel, { useNumberFormat } from '../_components/NumberFormatPanel';
import { DATE_CHOICES } from '../_components/ReportFilters';
import { recordRecentReport, useReportViewState, useReportWindowTitle } from '../_components/useReportViewState';

const DIMS: Record<'gl' | 'sales', [string, string][]> = {
  gl: [
    ['account', 'Account'],
    ['accountType', 'Account type'],
    ['class', 'Class'],
    ['customer', 'Customer'],
    ['vendor', 'Vendor'],
    ['name', 'Name (any)'],
    ['txnType', 'Transaction type'],
    ['month', 'Month'],
    ['quarter', 'Quarter'],
    ['year', 'Year'],
  ],
  sales: [
    ['customer', 'Customer'],
    ['item', 'Item'],
    ['month', 'Month'],
    ['quarter', 'Quarter'],
    ['year', 'Year'],
  ],
};

const SECTIONS: [string, string][] = [
  ['', 'All accounts'],
  ['income,other_income', 'Income'],
  ['cogs,expense,other_expense', 'Costs & expenses'],
  ['income,cogs,expense,other_income,other_expense', 'Profit & loss accounts'],
  ['bank', 'Bank accounts'],
  ['ar', 'Accounts receivable'],
  ['ap', 'Accounts payable'],
];

export default function PivotPage() {
  return (
    <Suspense fallback={null}>
      <PivotView />
    </Suspense>
  );
}

function PivotView() {
  const router = useRouter();
  const pathname = usePathname() || '/reports/pivot';
  const search = useSearchParams();
  const mainRef = useRef<HTMLElement | null>(null);
  const prefs = usePreferences();
  const classOn = prefs.company.classTrackingEnabled;
  const year = new Date().getFullYear();
  const defaultFrom = `${year}-01-01`;
  const defaultTo = todayISO();

  const [source, setSource] = useState<'gl' | 'sales'>(() => (search?.get('source') === 'sales' ? 'sales' : 'gl'));
  const [rows, setRows] = useState(() => search?.get('rows') || (search?.get('source') === 'sales' ? 'customer' : 'account'));
  const [cols, setCols] = useState(() => (search?.has('cols') ? search.get('cols') ?? '' : search?.get('source') === 'sales' ? 'item' : 'month'));
  const [measure, setMeasure] = useState(() => search?.get('measure') || 'amount');
  const [section, setSection] = useState(() =>
    search?.has('section') ? search.get('section') ?? '' : 'income,cogs,expense,other_income,other_expense',
  );
  const [dates, setDates] = useState(() => search?.get('dates') || '');
  const [from, setFrom] = useState(() => search?.get('from') || defaultFrom);
  const [to, setTo] = useState(() => search?.get('to') || defaultTo);
  const [report, setReport] = useState<StdReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [formatOpen, setFormatOpen] = useState(false);
  const [format, setFormat] = useNumberFormat();
  const { collapsed, setCollapsed, toggle } = useCollapse(report);

  useReportWindowTitle('Advanced Reporting');
  useEffect(() => {
    recordRecentReport({ key: 'pivot', title: 'Advanced Reporting', href: '/reports/pivot' });
  }, []);

  const searchKey = search?.toString() ?? '';
  const currentHref = `${pathname}${searchKey ? `?${searchKey}` : ''}`;

  const { save: saveViewState } = useReportViewState({
    viewKey: currentHref,
    ready: !loading && !!report,
    collapsed,
    setCollapsed,
    rootRef: mainRef,
  });

  const resolvedDates = dates ? resolveClientDateMacro(dates, prefs.today, prefs.company.fiscalYearEnd) : null;
  const effectiveFrom = dates ? (resolvedDates?.from ?? '1900-01-01') : from;
  const effectiveTo = dates ? (resolvedDates?.to ?? defaultTo) : to;

  const execute = useCallback(
    async (opts: { source: 'gl' | 'sales'; rows: string; cols: string; measure: string; section: string; dates: string; from: string; to: string }, syncUrl = true) => {
      const macro = opts.dates ? resolveClientDateMacro(opts.dates, prefs.today, prefs.company.fiscalYearEnd) : null;
      const runFrom = opts.dates ? (macro?.from ?? '1900-01-01') : opts.from;
      const runTo = opts.dates ? (macro?.to ?? defaultTo) : opts.to;
      if (syncUrl) {
        const u = new URLSearchParams({
          source: opts.source,
          rows: opts.rows,
          cols: opts.cols,
          measure: opts.measure,
        });
        if (opts.source === 'gl') u.set('section', opts.section);
        if (opts.dates) u.set('dates', opts.dates);
        else {
          if (opts.from) u.set('from', opts.from);
          if (opts.to) u.set('to', opts.to);
        }
        router.replace(`${pathname}?${u.toString()}`, { scroll: false });
      }
      setLoading(true);
      try {
        const qs = new URLSearchParams({ rows: opts.rows, measure: opts.measure, source: opts.source, from: runFrom, to: runTo });
        if (opts.cols) qs.set('cols', opts.cols);
        if (opts.source === 'gl' && opts.section) qs.set('section', opts.section);
        setReport(await api.get<StdReport>(`/api/reports/pivot?${qs.toString()}`));
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'Could not build the table.', 'danger');
      } finally {
        setLoading(false);
      }
    },
    [pathname, router, prefs.today, prefs.company.fiscalYearEnd, defaultTo],
  );

  // Auto-run on initial mount (and when returning from QuickZoom with URL params intact).
  const booted = useRef(false);
  useEffect(() => {
    if (booted.current) return;
    booted.current = true;
    void execute({ source, rows, cols, measure, section, dates, from, to }, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = () => void execute({ source, rows, cols, measure, section, dates, from, to }, true);

  const changeSource = (s: 'gl' | 'sales') => {
    const nextRows = s === 'gl' ? 'account' : 'customer';
    const nextCols = s === 'gl' ? 'month' : 'item';
    setSource(s);
    setRows(nextRows);
    setCols(nextCols);
    setMeasure('amount');
    void execute({ source: s, rows: nextRows, cols: nextCols, measure: 'amount', section, dates, from, to }, true);
  };

  const exportTable = useMemo(() => {
    if (!report) return null;
    const t = reportToTable(report);
    return {
      filename: 'advanced-reporting',
      title: report.title,
      subtitle: report.subtitle,
      ...t,
      pdfRows: formattedTableRows(report, format),
      notes: report.notes,
    };
  }, [report, format]);

  return (
    <main ref={mainRef} className="min-h-screen bg-offwhite p-8 font-sans">
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <span>Report tools</span>
      </nav>
      <PageHeader title="Advanced Reporting" icon={Grid3x3} />
      <p className="text-sm text-navy/60 -mt-4 mb-4 print-hidden">
        Build a summary table from your own books: choose rows, columns and what to total. Click any number to see the transactions behind it.
      </p>
      <Card className="p-4 mb-4 print-hidden">
        <form
          data-filter-form=""
          className="flex items-end gap-3 flex-wrap"
          onSubmit={(e) => {
            e.preventDefault();
            run();
          }}
        >
          <div>
            <Label htmlFor="pv-src">Data</Label>
            <Select id="pv-src" value={source} onChange={(e) => changeSource(e.target.value as 'gl' | 'sales')}>
              <option value="gl">Ledger (all postings)</option>
              <option value="sales">Item sales</option>
            </Select>
          </div>
          <div>
            <Label htmlFor="pv-rows">Rows</Label>
            <Select
              id="pv-rows"
              value={rows}
              onChange={(e) => {
                const nextRows = e.target.value;
                const nextCols = cols === nextRows ? '' : cols;
                setRows(nextRows);
                if (cols === nextRows) setCols('');
                void execute({ source, rows: nextRows, cols: nextCols, measure, section, dates, from, to }, true);
              }}
            >
              {DIMS[source].filter(([k]) => classOn || k !== 'class' || rows === 'class' || cols === 'class').map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="pv-cols">Columns</Label>
            <Select
              id="pv-cols"
              value={cols}
              onChange={(e) => {
                const nextCols = e.target.value;
                setCols(nextCols);
                void execute({ source, rows, cols: nextCols, measure, section, dates, from, to }, true);
              }}
            >
              <option value="">Total only</option>
              {DIMS[source]
                .filter(([k]) => classOn || k !== 'class' || rows === 'class' || cols === 'class')
                .filter(([k]) => k !== rows)
                .map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="pv-measure">Add up</Label>
            <Select
              id="pv-measure"
              value={measure}
              onChange={(e) => {
                const nextMeasure = e.target.value;
                setMeasure(nextMeasure);
                void execute({ source, rows, cols, measure: nextMeasure, section, dates, from, to }, true);
              }}
            >
              <option value="amount">Amount</option>
              {source === 'gl' && <option value="debit">Debits</option>}
              {source === 'gl' && <option value="credit">Credits</option>}
              {source === 'sales' && <option value="quantity">Quantity</option>}
              <option value="count">Number of lines</option>
            </Select>
          </div>
          {source === 'gl' && (
            <div>
              <Label htmlFor="pv-sec">Accounts</Label>
              <Select
                id="pv-sec"
                value={section}
                onChange={(e) => {
                  const nextSec = e.target.value;
                  setSection(nextSec);
                  void execute({ source, rows, cols, measure, section: nextSec, dates, from, to }, true);
                }}
              >
                {SECTIONS.map(([k, l]) => (
                  <option key={k} value={k}>
                    {l}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div>
            <Label htmlFor="pv-dates">Dates</Label>
            <Select
              id="pv-dates"
              value={dates}
              onChange={(e) => {
                const nextDates = e.target.value;
                setDates(nextDates);
                if (nextDates) {
                  void execute({ source, rows, cols, measure, section, dates: nextDates, from, to }, true);
                }
              }}
            >
              <option value="">Custom</option>
              {DATE_CHOICES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="pv-from">From</Label>
            <Input
              id="pv-from"
              type="date"
              value={dates ? (resolvedDates?.from ?? '') : from}
              onChange={(e) => {
                setDates('');
                setFrom(e.target.value);
                if (dates && resolvedDates?.to) setTo(resolvedDates.to);
              }}
            />
          </div>
          <div>
            <Label htmlFor="pv-to">To</Label>
            <Input
              id="pv-to"
              type="date"
              value={dates ? (resolvedDates?.to ?? effectiveTo) : to}
              onChange={(e) => {
                setDates('');
                setTo(e.target.value);
                if (dates && resolvedDates?.from) setFrom(resolvedDates.from);
              }}
            />
          </div>
          <Button type="submit" size="sm">
            Build table
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => setFormatOpen((o) => !o)} aria-expanded={formatOpen}>
            <Type className="h-4 w-4" />
            Fonts &amp; numbers
          </Button>
        </form>
        {formatOpen && (
          <div className="mt-3" data-filter-form="">
            <NumberFormatPanel format={format} onChange={setFormat} />
          </div>
        )}
        <p className="text-xs text-navy/50 mt-2">
          Amounts follow each account’s normal side (income and liabilities as positive credits, expenses and assets as positive debits). Showing {effectiveFrom} – {effectiveTo}.
        </p>
      </Card>
      <ReportToolbar table={exportTable} disabled={loading} />
      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center gap-2 justify-center py-16 text-navy/50 text-sm">
            <Spinner className="text-electric" /> Building…
          </div>
        ) : report ? (
          <StdReportTable
            report={report}
            format={format}
            collapsed={collapsed}
            onToggle={toggle}
            backHref={currentHref}
            onNavigate={saveViewState}
          />
        ) : (
          <p className="p-8 text-center text-sm text-navy/50">Choose your rows and columns, then Build table.</p>
        )}
      </Card>
      {report?.notes?.map((n) => (
        <p key={n} className="text-xs text-navy/50 mt-2">
          {n}
        </p>
      ))}
    </main>
  );
}
