'use client';

/**
 * QuickZoom transaction list behind one report number (/reports/drilldown).
 *
 * Everything it needs is in the URL (report, row, column and the report's own options), so a
 * drill-down link can be bookmarked or shared. Opening a transaction passes THIS drill-down URL
 * as `?back=` (preserving the 2-level chain: Report -> Drilldown -> Transaction -> Drilldown -> Report),
 * saves scroll & highlighted row in session state, and clicking Back (or pressing Esc) returns
 * deterministically to `backHref`. Includes full ReportToolbar (CSV / Excel / PDF / Print / Email),
 * sortable columns, and instant inline search (`/`).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowDown, ArrowLeft, ArrowUp, ArrowUpDown, ChevronRight, ExternalLink, ListTree, Search, X } from 'lucide-react';
import { Badge, Button, Card, EmptyState, PageHeader, Spinner, useListKeys } from '@/components/ui';
import EntryDetailModal, { sourceRefLink } from '@/components/EntryDetailModal';
import { api, ApiError } from '@/lib/client';
import { Money, toAmountString } from '@/lib/money';
import { isEditableTarget } from '@/lib/shortcuts';
import { useReportNumbers } from './NumberFormatPanel';
import ReportToolbar, { type ExportTable } from './ReportToolbar';
import { CATALOG_BY_KEY, stdReportHref } from '@/lib/reports/catalog';
import { drilldownApiUrl, drilldownListNotes, reportOptions, safeBackHref, type CellDrilldown, type DrillTransaction } from '@/lib/reports/drilldown';
import { useReportViewState, useReportWindowTitle } from './useReportViewState';

const mdy = (s: string) => `${s.slice(5, 7)}/${s.slice(8, 10)}/${s.slice(0, 4)}`;

type SortField = 'date' | 'type' | 'num' | 'name' | 'memo' | 'account' | 'amount';

/** Footer under the list: a list cut short (the total still covers all) vs. too many to add up. */
export function DrilldownListNotes({ data }: { data: Pick<CellDrilldown, 'listTruncated' | 'incomplete' | 'transactions'> }) {
  const notes = drilldownListNotes(data);
  return (
    <>
      {notes.incomplete && (
        <p className="text-xs text-amber-700 mt-2" role="status">
          {notes.incomplete}
        </p>
      )}
      {notes.listed && <p className="text-xs text-navy/50 mt-2">{notes.listed}</p>}
    </>
  );
}

export default function DrilldownView() {
  // Fonts & Numbers (the same remembered format as the standard reports).
  const nums = useReportNumbers();
  const router = useRouter();
  const search = useSearchParams();
  const mainRef = useRef<HTMLElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  const report = search?.get('report') ?? '';
  const row = search?.get('row') ?? '';
  const col = search?.get('col') ?? '';
  const searchKey = search?.toString() ?? '';
  const currentHref = `/reports/drilldown${searchKey ? `?${searchKey}` : ''}`;
  const options = useMemo(() => {
    const o: Record<string, string> = {};
    for (const [k, v] of new URLSearchParams(searchKey).entries()) o[k] = v;
    return reportOptions(o);
  }, [searchKey]);
  const entry = CATALOG_BY_KEY[report];
  const backHref = safeBackHref(search?.get('back')) ?? (entry ? stdReportHref(report, options) : '/reports');

  const [data, setData] = useState<CellDrilldown | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [entryId, setEntryId] = useState<string | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [sortBy, setSortBy] = useState<SortField>('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
  const listKeys = useListKeys<HTMLDivElement>();

  // Restore scroll position & active row when returning from a source transaction form.
  const { save: saveViewState } = useReportViewState({
    viewKey: currentHref,
    ready: !loading && !!data,
    rootRef: mainRef,
  });

  // Update browser/Electron window title + Open Windows label.
  useReportWindowTitle(
    data
      ? `${data.rowLabel} — ${entry?.title ?? data.report}`
      : entry
        ? `${entry.title} — Drilldown`
        : 'Report Drilldown',
  );

  useEffect(() => {
    if (!report || !row || !col) {
      setLoading(false);
      setError('Open this page by clicking an amount on a report.');
      return;
    }
    let live = true;
    setLoading(true);
    setError(null);
    api
      .get<CellDrilldown>(`${drilldownApiUrl(report, options, row, col)}&limit=2000`)
      .then((d) => live && setData(d))
      .catch((err) => live && setError(err instanceof ApiError ? err.message : 'The transactions could not be loaded.'))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [report, row, col, options, reloadTick]);

  // Deterministic upward navigation back to the parent report (never loops back into an edited transaction).
  const goBack = () => {
    router.push(backHref);
  };

  // Layered keyboard shortcuts: `/` focuses filter; `Esc` clears filter or steps back to parent report.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(target) && !entryId && !document.querySelector('[role="dialog"]')) {
        if (filterInputRef.current) {
          e.preventDefault();
          filterInputRef.current.focus();
          filterInputRef.current.select();
        }
        return;
      }
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (entryId || document.querySelector('[role="dialog"]')) return;
        if (filterQuery) {
          e.preventDefault();
          e.stopPropagation();
          setFilterQuery('');
          return;
        }
        if (isEditableTarget(target)) return;
        e.preventDefault();
        e.stopPropagation();
        router.push(backHref);
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [entryId, filterQuery, backHref, router]);

  const toggleSort = (field: SortField) => {
    if (sortBy === field) {
      setSortDir((d) => (d === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortBy(field);
      // Largest amounts first when clicking Amount; ascending otherwise.
      setSortDir(field === 'amount' ? 'desc' : 'asc');
    }
  };

  const { visibleTxns, filteredTotal } = useMemo(() => {
    const base: DrillTransaction[] = data?.transactions ?? [];
    const tokens = filterQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const matched = tokens.length
      ? base.filter((t) => {
          const hay = `${mdy(t.date)} ${t.date} ${t.type} ${t.num} ${t.name} ${t.memo} ${t.account} ${t.amount}`.toLowerCase();
          return tokens.every((tok) => hay.includes(tok));
        })
      : base;
    const dir = sortDir === 'asc' ? 1 : -1;
    const sorted = [...matched].sort((a, b) => {
      if (sortBy === 'amount') {
        const diff = Number(a.amount) - Number(b.amount);
        return diff !== 0 ? diff * dir : a.date.localeCompare(b.date);
      }
      const va = a[sortBy] ?? '';
      const vb = b[sortBy] ?? '';
      const cmp = va.localeCompare(vb, undefined, { numeric: true, sensitivity: 'base' });
      return cmp !== 0 ? cmp * dir : a.date.localeCompare(b.date);
    });
    const subtotal = tokens.length
      ? toAmountString(Money.add(...sorted.map((t) => t.amount), 0))
      : null;
    return { visibleTxns: sorted, filteredTotal: subtotal };
  }, [data, filterQuery, sortBy, sortDir]);

  const exportTable: ExportTable | null = useMemo(() => {
    if (!data) return null;
    const notesObj = drilldownListNotes(data);
    const notes = [notesObj.incomplete, notesObj.listed].filter((n): n is string => Boolean(n));
    return {
      filename: `${report || 'drilldown'}-${data.rowLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40) || 'detail'}`,
      title: `${entry?.title ?? data.report} — ${data.rowLabel}`,
      subtitle: data.scope,
      columns: [
        { header: 'Date' },
        { header: 'Type' },
        { header: 'Num' },
        { header: 'Name' },
        { header: 'Details' },
        { header: 'Account' },
        { header: 'Amount', numeric: true },
      ],
      rows: visibleTxns.map((t) => [mdy(t.date), t.type, t.num, t.name, t.memo, t.account, t.amount]),
      totals: [
        [
          filteredTotal !== null
            ? `Filtered total (${visibleTxns.length.toLocaleString('en-US')} of ${data.count.toLocaleString('en-US')})`
            : `Total (${data.count.toLocaleString('en-US')} transaction${data.count === 1 ? '' : 's'})`,
          '',
          '',
          '',
          '',
          '',
          filteredTotal ?? data.total,
        ],
      ],
      notes: notes.length ? notes : undefined,
    };
  }, [data, entry, report, visibleTxns, filteredTotal]);

  const SortHeader = ({ field, label, numeric = false }: { field: SortField; label: string; numeric?: boolean }) => {
    const active = sortBy === field;
    const Icon = active ? (sortDir === 'asc' ? ArrowUp : ArrowDown) : ArrowUpDown;
    return (
      <th scope="col" className={`py-2 px-3 bg-white ${numeric ? 'text-right' : 'text-left'}`}>
        <button
          type="button"
          onClick={() => toggleSort(field)}
          className={`inline-flex items-center gap-1 text-xs font-bold uppercase tracking-wide hover:text-electric ${
            active ? 'text-electric' : 'text-navy/60'
          }`}
        >
          {label}
          <Icon className="h-3 w-3 print-hidden" aria-hidden="true" />
        </button>
      </th>
    );
  };

  return (
    <main ref={mainRef} className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      {/* Unified breadcrumb: Reports / <Report> / <Row Label> (ReturnBackBar is suppressed on /reports/drilldown) */}
      <nav aria-label="Drilldown breadcrumb" className="mb-2 flex flex-wrap items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <Link href={backHref} className="font-medium text-electric hover:underline">
          {entry?.title ?? data?.report ?? 'Report'}
        </Link>
        {data?.rowLabel && (
          <>
            <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
            <span className="font-semibold text-navy truncate">{data.rowLabel}</span>
          </>
        )}
      </nav>

      <PageHeader
        title="What's behind this number"
        icon={ListTree}
        action={
          <Button variant="secondary" size="sm" onClick={goBack} title="Return to the report (Esc)">
            <ArrowLeft className="h-4 w-4" />
            Back to {entry?.title ?? 'the report'}
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 print-hidden">
        <ReportToolbar table={exportTable} disabled={loading} reportKey={report || undefined} className="mb-0" />
        <div className="flex items-center gap-2" data-filter-form="">
          {data && data.transactions.length > 0 && (
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-navy/40 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
              <input
                ref={filterInputRef}
                type="search"
                aria-label="Filter transactions"
                placeholder="Filter list… (/)"
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                className="w-48 rounded-lg border border-slate-200 bg-white pl-8 pr-7 py-1.5 text-xs text-navy placeholder:text-navy/40 outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
              />
              {filterQuery && (
                <button
                  type="button"
                  aria-label="Clear filter"
                  onClick={() => setFilterQuery('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-navy/40 hover:text-navy"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          )}
          {nums.button}
        </div>
      </div>
      {nums.panel}

      {loading && (
        <div className="flex items-center justify-center gap-2 py-16 text-navy/50 text-sm" role="status">
          <Spinner className="text-electric" />
          Finding the transactions…
        </div>
      )}
      {!loading && error && (
        <Card className="p-0">
          <EmptyState
            icon={ListTree}
            title="Nothing to show"
            message={error}
            action={
              <Link href={backHref} className="text-electric hover:underline text-sm">
                Back to the report
              </Link>
            }
          />
        </Card>
      )}
      {!loading && !error && data && (
        <>
          <Card className="p-5 mb-4">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-xs font-semibold uppercase tracking-wide text-navy/50">{entry?.title ?? data.report}</p>
                <h2 className="text-xl font-bold text-navy">{data.rowLabel}</h2>
                <p className="text-sm text-navy/60">{data.scope}</p>
              </div>
              <div className="text-right">
                <p className="text-xs text-navy/50">{data.kind === 'formula' ? 'Calculated amount' : 'Amount on the report'}</p>
                <p className="text-2xl font-bold text-navy tabular-nums">
                  {data.cell === null ? '—' : data.kind === 'formula' && /%|pct/i.test(data.column) ? `${data.cell}%` : nums.money(data.cell)}
                </p>
                {data.incomplete ? (
                  <Badge tone="warning">Too many transactions to add up</Badge>
                ) : data.kind === 'transactions' ? (
                  data.ties ? (
                    <Badge tone="success">Adds up to the report</Badge>
                  ) : (
                    <Badge tone="warning">Adds up to {nums.money(data.total)} — run the report again</Badge>
                  )
                ) : (
                  <Badge tone="info">Calculated</Badge>
                )}
              </div>
            </div>
            <p className="mt-3 text-sm text-navy">{data.explanation}</p>
            {data.kind === 'formula' && (
              <p className="mt-1 text-xs text-navy/60">
                The list below shows the transactions the calculation is based on ({nums.money(data.total)} in total).
              </p>
            )}
            {data.basis && (
              <p className="mt-1 text-xs text-navy/50">
                {data.basis === 'cash'
                  ? 'Cash basis: income and expenses count when they are paid, so a payment can stand in for the invoice or bill it paid.'
                  : 'Accrual basis: income and expenses count on the date of the invoice or bill.'}
              </p>
            )}
          </Card>

          <Card className="p-0 overflow-hidden">
            {data.transactions.length === 0 ? (
              <EmptyState icon={ListTree} title="No transactions" message="Nothing was recorded behind this amount for these report settings." />
            ) : visibleTxns.length === 0 ? (
              <EmptyState
                icon={Search}
                title="No matching transactions"
                message={`No transactions match “${filterQuery.trim()}”.`}
                action={
                  <Button variant="secondary" size="sm" onClick={() => setFilterQuery('')}>
                    Clear filter
                  </Button>
                }
              />
            ) : (
              <div data-report-scroll="" className="max-h-[calc(100vh-16rem)] overflow-auto" {...listKeys}>
                <table className="w-full border-collapse text-sm">
                  <caption className="sr-only">
                    Transactions behind {data.rowLabel}, {data.columnLabel}
                  </caption>
                  <thead className="sticky top-0 z-10 bg-white shadow-[0_1px_0_rgba(15,23,42,0.16)]">
                    <tr className="border-b-2 border-navy/20 bg-white">
                      <SortHeader field="date" label="Date" />
                      <SortHeader field="type" label="Type" />
                      <SortHeader field="num" label="Num" />
                      <SortHeader field="name" label="Name" />
                      <SortHeader field="memo" label="Details" />
                      <SortHeader field="account" label="Account" />
                      <SortHeader field="amount" label="Amount" numeric />
                      <th scope="col" className="py-2 px-3 text-left bg-white print-hidden">
                        <span className="sr-only">Open</span>
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleTxns.map((t) => {
                      // Carry THIS drilldown URL as `?back=` so returning from editing lands back on this exact list & row!
                      const doc = sourceRefLink(t.sourceRef, t.entryId, currentHref);
                      return (
                        <tr
                          key={t.key}
                          data-row-id={t.key}
                          className={`border-b border-slate-100 hover:bg-electric/5 ${t.entryId ? 'cursor-pointer' : ''}`}
                          onDoubleClick={t.entryId ? () => setEntryId(t.entryId) : undefined}
                          data-journal-entry={t.entryId || undefined}
                        >
                          <td className="py-1.5 px-3 whitespace-nowrap">
                            {t.entryId ? (
                              <button
                                type="button"
                                onClick={() => setEntryId(t.entryId)}
                                className="text-left hover:text-electric hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-electric/60 rounded"
                                aria-label={`Open ${t.type || 'transaction'} ${t.num} from ${mdy(t.date)}`}
                              >
                                {mdy(t.date)}
                              </button>
                            ) : (
                              mdy(t.date)
                            )}
                          </td>
                          <td className="py-1.5 px-3">{t.type}</td>
                          <td className="py-1.5 px-3">{t.num}</td>
                          <td className="py-1.5 px-3">{t.name}</td>
                          <td className="py-1.5 px-3 text-navy/70">{t.memo}</td>
                          <td className="py-1.5 px-3 text-navy/70">{t.account}</td>
                          <td className={`py-1.5 px-3 text-right tabular-nums whitespace-nowrap ${t.amount.startsWith('-') ? 'text-red-600' : ''}`}>
                            {nums.money(t.amount)}
                          </td>
                          <td className="py-1.5 px-3 whitespace-nowrap print-hidden">
                            {doc && (
                              <Link
                                href={doc.href}
                                onClick={() => saveViewState(t.key, t.entryId)}
                                className="inline-flex items-center gap-1 text-xs text-electric hover:underline"
                              >
                                <ExternalLink className="h-3 w-3" aria-hidden="true" />
                                Open {doc.label}
                              </Link>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    {filteredTotal !== null && (
                      <tr className="font-semibold text-navy/80 border-t border-navy/20 bg-electric/[0.04]">
                        <td className="py-1.5 px-3" colSpan={6}>
                          Filtered ({visibleTxns.length.toLocaleString('en-US')} of {data.count.toLocaleString('en-US')})
                        </td>
                        <td className="py-1.5 px-3 text-right tabular-nums">{nums.money(filteredTotal)}</td>
                        <td className="print-hidden" />
                      </tr>
                    )}
                    <tr className="font-bold text-navy border-t-2 border-navy/30 bg-navy/5">
                      <td className="py-2 px-3" colSpan={6}>
                        Total of {data.count.toLocaleString('en-US')} transaction{data.count === 1 ? '' : 's'}
                      </td>
                      <td className="py-2 px-3 text-right tabular-nums">{nums.money(data.total)}</td>
                      <td className="print-hidden" />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </Card>
          <DrilldownListNotes data={data} />
          <p className="text-xs text-navy/40 mt-2 print-hidden">
            Tip: click a date (or double-click a row) to quick-peek lines &amp; history; click Open to edit the source document and return right back here. Press / to filter or Esc to return to {entry?.title ?? 'the report'}.
          </p>
        </>
      )}
      <EntryDetailModal
        entryId={entryId}
        back={currentHref}
        onMutated={() => setReloadTick((n) => n + 1)}
        onClose={() => setEntryId(null)}
      />
    </main>
  );
}
