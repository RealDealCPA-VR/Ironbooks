'use client';

/**
 * Find (QB Edit → Advanced Find): search every transaction by type, name, amount range,
 * number, account, date, memo, class and cleared status. Results list one line per
 * transaction; double-click (or click the type / amount) to open it.
 *
 * Filters are synced to URL query params so clicking into a transaction and returning via
 * "Back to Find" (or browser Back) restores the exact search and results automatically.
 */
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeftRight, Lock, Search, Trash2 } from 'lucide-react';
import { Button, Card, Input, Label, PageHeader, Select, Spinner, toast, toastError } from '@/components/ui';
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import EntryDetailModal from '@/components/EntryDetailModal';
import {
  ReclassifyBar,
  type ReclassifyBarAccount,
  type ReclassifyBarClass,
  type ReclassifyBarLine,
} from '@/components/ReclassifyBar';
import type { TypeaheadChoice } from '@/lib/typeahead';
import { api, ApiError } from '@/lib/client';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { useRangeSelection } from '@/lib/useRangeSelection';
import type { StdReport, StdRow } from '@/lib/reports/types';
import { reportToTable } from '@/lib/reports/types';
import ReportToolbar from '../reports/_components/ReportToolbar';
import StdReportTable, { matchesReportRowFilter, useCollapse } from '../reports/_components/StdReportTable';
import { useNumberFormat } from '../reports/_components/NumberFormatPanel';
import { TXN_TYPES, loadFilterOptions, type FilterOptions } from '../reports/_components/ReportFilters';

type Q = Record<string, string>;

const FIND_PARAM_KEYS = [
  'txnType',
  'customerId',
  'vendorId',
  'employeeId',
  'accountId',
  'classId',
  'from',
  'to',
  'amountMin',
  'amountMax',
  'number',
  'memo',
  'cleared',
] as const;

function readInitialQuery(sp: ReturnType<typeof useSearchParams>): Q {
  const out: Q = {};
  for (const k of FIND_PARAM_KEYS) {
    const v = sp.get(k);
    if (v) out[k] = v;
  }
  return out;
}

function FindPageInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const [q, setQ] = useState<Q>(() => readInitialQuery(searchParams));
  // A1: "Use class tracking" off hides the Class filter (QB Find has none then).
  const classOn = usePreferences().company.classTrackingEnabled;
  const [opts, setOpts] = useState<FilterOptions | null>(null);
  const [report, setReport] = useState<StdReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [rowFilter, setRowFilter] = useState('');
  const [format] = useNumberFormat();
  const { collapsed, toggle } = useCollapse(report);
  const autoRanRef = useRef(false);

  // Bulk reclassification directly from Find results (permission-gated).
  const { me } = useMe();
  const canReclassify = canDoActivity(me, 'accounting.accountant_tools', 'modify');
  const [bulkReclassify, setBulkReclassify] = useState(false);
  const [reclassAccounts, setReclassAccounts] = useState<ReclassifyBarAccount[]>([]);
  const [reclassControlIds, setReclassControlIds] = useState<string[]>([]);
  const [reclassClasses, setReclassClasses] = useState<ReclassifyBarClass[]>([]);
  const [reclassMetaLoaded, setReclassMetaLoaded] = useState(false);
  const [peekEntryId, setPeekEntryId] = useState<string | null>(null);

  const ensureReclassMeta = useCallback(async () => {
    if (reclassMetaLoaded) return;
    try {
      const [acctRes, clsRes] = await Promise.all([
        api.get<{ accounts: ReclassifyBarAccount[]; controlAccountIds: string[] }>('/api/accountant/reclassify?view=accounts'),
        api.get<ReclassifyBarClass[]>('/api/classes').catch(() => [] as ReclassifyBarClass[]),
      ]);
      setReclassAccounts(acctRes.accounts ?? []);
      setReclassControlIds(acctRes.controlAccountIds ?? []);
      setReclassClasses(Array.isArray(clsRes) ? clsRes : []);
      setReclassMetaLoaded(true);
    } catch (err) {
      toastError(err, 'Could not load reclassification accounts.');
    }
  }, [reclassMetaLoaded]);

  const findReclassIndex = useMemo(() => {
    const orderedRowIds: string[] = [];
    const disabledRowIds = new Set<string>();
    const indexByRowId = new Map<string, number>();
    const rowById = new Map<string, StdRow>();
    let reclassifiableRowCount = 0;

    if (report) {
      const filtering = rowFilter.trim().length > 0;
      for (const r of report.rows) {
        if (r.kind !== 'data') continue;
        rowById.set(r.id, r);
        const hasLines = (r.reclassifyLines?.length ?? 0) > 0;
        if (hasLines) reclassifiableRowCount += 1;
        if (filtering && !matchesReportRowFilter(r, rowFilter)) continue;
        indexByRowId.set(r.id, orderedRowIds.length);
        orderedRowIds.push(r.id);
        if (!hasLines) disabledRowIds.add(r.id);
      }
    }
    return { orderedRowIds, disabledRowIds, indexByRowId, rowById, reclassifiableRowCount };
  }, [report, rowFilter]);

  const findSelection = useRangeSelection(findReclassIndex.orderedRowIds, {
    disabledIds: findReclassIndex.disabledRowIds,
  });

  const selectAllRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = findSelection.someSelected;
  }, [findSelection.someSelected]);

  const { selectedLines, selectedHasClass, singleSourceAccountId, singleSourceAccountLabel } = useMemo(() => {
    const seen = new Set<string>();
    const lines: ReclassifyBarLine[] = [];
    const acctIds = new Set<string>();
    let acctLabel: string | null = null;
    let hasClass = false;
    for (const rowId of findSelection.selected) {
      const r = findReclassIndex.rowById.get(rowId);
      for (const l of r?.reclassifyLines ?? []) {
        if (seen.has(l.lineId)) continue;
        seen.add(l.lineId);
        acctIds.add(l.accountId);
        acctLabel = l.accountName;
        if (l.classId) hasClass = true;
        lines.push({
          lineId: l.lineId,
          accountId: l.accountId,
          debit: l.debit,
          credit: l.credit,
          canAccount: true,
          canClass: true,
        });
      }
    }
    const singleId = acctIds.size === 1 ? [...acctIds][0] : null;
    return {
      selectedLines: lines,
      selectedHasClass: hasClass,
      singleSourceAccountId: singleId,
      singleSourceAccountLabel: singleId ? acctLabel : null,
    };
  }, [findSelection.selected, findReclassIndex.rowById]);

  useEffect(() => {
    if (!bulkReclassify) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      e.stopPropagation();
      setBulkReclassify(false);
      findSelection.clear();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [bulkReclassify, findSelection]);

  useEffect(() => {
    loadFilterOptions()
      .then(setOpts)
      .catch(() => setOpts(null));
  }, []);

  const set = (k: string, v: string) => {
    const next = { ...q };
    if (v) next[k] = v;
    else delete next[k];
    setQ(next);
  };

  const runSearch = useCallback(
    async (query: Q, syncUrl = true) => {
      const qs = new URLSearchParams(query).toString();
      if (syncUrl) {
        router.replace(qs ? `/find?${qs}` : '/find', { scroll: false });
      }
      setLoading(true);
      try {
        findSelection.clear();
        setReport(await api.get<StdReport>(`/api/find?${qs}`));
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'Search failed.', 'danger');
      } finally {
        setLoading(false);
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [router],
  );

  // Cross-tab undo / reclassification refreshes Find results when a search is loaded.
  useEffect(() => {
    if (!report) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'bka:dataChangedAt') void runSearch(q, false);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [report, q, runSearch]);

  // Returning to /find?from=...&memo=... automatically runs the saved search so results return immediately.
  useEffect(() => {
    if (autoRanRef.current) return;
    autoRanRef.current = true;
    const initial = readInitialQuery(searchParams);
    if (Object.keys(initial).length > 0) {
      setQ(initial);
      void runSearch(initial, false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const nameChoices: TypeaheadChoice[] = useMemo(() => {
    if (!opts) return [];
    return [
      ...opts.customers.map((c) => ({ id: `c:${c.id}`, label: c.name, hint: 'Customer' })),
      ...opts.vendors.map((v) => ({ id: `v:${v.id}`, label: v.name, hint: 'Vendor' })),
      ...opts.employees.map((e) => ({ id: `e:${e.id}`, label: e.name, hint: 'Employee' })),
    ];
  }, [opts]);

  const accountChoices: TypeaheadChoice[] = useMemo(
    () => (opts?.accounts ?? []).map((a) => ({ id: a.id, label: a.name })),
    [opts],
  );

  const nameValue = q.customerId ? `c:${q.customerId}` : q.vendorId ? `v:${q.vendorId}` : q.employeeId ? `e:${q.employeeId}` : '';
  const currentFindHref = useMemo(() => {
    const qs = new URLSearchParams(q).toString();
    return qs ? `/find?${qs}` : '/find';
  }, [q]);
  const batchVoidHref = useMemo(() => {
    const qs = new URLSearchParams();
    if (q.from) qs.set('from', q.from);
    if (q.to) qs.set('to', q.to);
    const s = qs.toString();
    return s ? `/accountant/batch-void?${s}` : '/accountant/batch-void';
  }, [q.from, q.to]);
  const t = report ? reportToTable(report) : null;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Find Transactions" icon={Search} />
      <Card className="p-4 mb-4 print-hidden">
        <form
          data-filter-form=""
          className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"
          onSubmit={(e) => {
            e.preventDefault();
            void runSearch(q, true);
          }}
        >
          <div>
            <Label htmlFor="f-type">Transaction type</Label>
            <Select id="f-type" value={q.txnType ?? ''} onChange={(e) => set('txnType', e.target.value)}>
              <option value="">Any</option>
              {TXN_TYPES.map(([k, l]) => (
                <option key={k} value={k}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="f-name">Name</Label>
            <TypeaheadSelect
              id="f-name"
              placeholder="Anyone — type to filter…"
              value={nameValue}
              choices={nameChoices}
              onChange={(val) => {
                const next = { ...q };
                delete next.customerId;
                delete next.vendorId;
                delete next.employeeId;
                const [k, id] = val.split(':');
                if (id) next[k === 'c' ? 'customerId' : k === 'v' ? 'vendorId' : 'employeeId'] = id;
                setQ(next);
              }}
            />
          </div>
          <div>
            <Label htmlFor="f-acct">Account</Label>
            <TypeaheadSelect
              id="f-acct"
              placeholder="Any account — type to filter…"
              value={q.accountId ?? ''}
              choices={accountChoices}
              onChange={(val) => set('accountId', val)}
            />
          </div>
          {(classOn || !!q.classId) && (
            <div>
              <Label htmlFor="f-class">Class</Label>
              <Select id="f-class" value={q.classId ?? ''} onChange={(e) => set('classId', e.target.value)}>
                <option value="">Any</option>
                {opts?.classes.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </div>
          )}
          <div>
            <Label htmlFor="f-from">Date from</Label>
            <Input id="f-from" type="date" value={q.from ?? ''} onChange={(e) => set('from', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="f-to">Date to</Label>
            <Input id="f-to" type="date" value={q.to ?? ''} onChange={(e) => set('to', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="f-amin">Amount from</Label>
            <Input id="f-amin" inputMode="decimal" value={q.amountMin ?? ''} onChange={(e) => set('amountMin', e.target.value.trim())} />
          </div>
          <div>
            <Label htmlFor="f-amax">Amount to</Label>
            <Input id="f-amax" inputMode="decimal" value={q.amountMax ?? ''} onChange={(e) => set('amountMax', e.target.value.trim())} />
          </div>
          <div>
            <Label htmlFor="f-num">Number contains</Label>
            <Input id="f-num" type="search" value={q.number ?? ''} onChange={(e) => set('number', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="f-memo">Memo contains</Label>
            <Input id="f-memo" type="search" value={q.memo ?? ''} onChange={(e) => set('memo', e.target.value)} />
          </div>
          <div>
            <Label htmlFor="f-clr">Cleared</Label>
            <Select id="f-clr" value={q.cleared ?? ''} onChange={(e) => set('cleared', e.target.value)}>
              <option value="">Either</option>
              <option value="cleared">Cleared</option>
              <option value="uncleared">Not cleared</option>
            </Select>
          </div>
          <div className="flex items-end gap-2">
            <Button type="submit" size="sm" loading={loading}>
              Find
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => {
                setQ({});
                setReport(null);
                setRowFilter('');
                setBulkReclassify(false);
                findSelection.clear();
                router.replace('/find', { scroll: false });
              }}
            >
              Reset
            </Button>
          </div>
        </form>
        <p className="text-xs text-navy/50 mt-2">
          The amount range is matched against the transaction total. Click any result (or press Enter) to open it with a one-click return to these results.
        </p>
      </Card>
      <div className="flex flex-wrap items-center justify-between gap-3 print-hidden">
        <ReportToolbar table={report && t ? { filename: 'find', title: report.title, subtitle: report.subtitle, ...t } : null} disabled={loading} />
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {report && canReclassify && findReclassIndex.reclassifiableRowCount > 0 && (
            <Button
              type="button"
              variant={bulkReclassify ? 'primary' : 'secondary'}
              size="sm"
              aria-pressed={bulkReclassify}
              onClick={() => {
                const next = !bulkReclassify;
                setBulkReclassify(next);
                if (next) void ensureReclassMeta();
                else findSelection.clear();
              }}
              title="Select matching transactions below to bulk-reclassify their non-control lines"
            >
              <ArrowLeftRight className="h-4 w-4" />
              {bulkReclassify ? 'Done reclassifying' : 'Bulk Reclassify'}
            </Button>
          )}
          {report && canReclassify && (
            <Link href={batchVoidHref}>
              <Button variant="secondary" size="sm" title="Open Batch Delete / Void Transactions with these dates">
                <Trash2 className="h-4 w-4" /> Batch Void/Delete…
              </Button>
            </Link>
          )}
          {report && report.rows.length > 0 && (
            <div data-filter-form="" className="w-64">
              <Input
                type="search"
                aria-label="Filter results"
                placeholder="Filter visible results…"
                value={rowFilter}
                onChange={(e) => setRowFilter(e.target.value)}
              />
            </div>
          )}
        </div>
      </div>
      {bulkReclassify && report && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-electric/30 bg-electric/5 p-3 text-sm text-navy print-hidden"
        >
          <span className="flex-1 min-w-[16rem]">
            Bulk Reclassify: check transactions below (Shift+Click for ranges) to reclassify their non-control lines into a target account or class. Control lines (Bank, Card, A/R, A/P) stay intact. Press Esc when done.
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setBulkReclassify(false);
              findSelection.clear();
            }}
          >
            Done
          </Button>
        </div>
      )}
      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center gap-2 justify-center py-16 text-navy/50 text-sm">
            <Spinner className="text-electric" /> Searching…
          </div>
        ) : report ? (
          <StdReportTable
            report={report}
            format={format}
            collapsed={collapsed}
            onToggle={toggle}
            backHref={currentFindHref}
            onRefresh={() => void runSearch(q, false)}
            filterQuery={rowFilter}
            renderHeaderStart={
              bulkReclassify && canReclassify
                ? () => (
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      checked={findSelection.allSelected}
                      disabled={findReclassIndex.orderedRowIds.length === findReclassIndex.disabledRowIds.size}
                      onChange={findSelection.toggleAll}
                      aria-label="Select all reclassifiable search results"
                      className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle disabled:cursor-not-allowed disabled:opacity-40"
                    />
                  )
                : undefined
            }
            renderRowStart={
              bulkReclassify && canReclassify
                ? (r) => {
                    if (r.kind !== 'data') return null;
                    const count = r.reclassifyLines?.length ?? 0;
                    if (count === 0) {
                      return (
                        <span
                          className="inline-flex items-center justify-center text-navy/30"
                          title="Control-account only transaction — cannot bulk-reclassify"
                          aria-label="Cannot bulk-reclassify"
                        >
                          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>
                      );
                    }
                    const idx = findReclassIndex.indexByRowId.get(r.id) ?? -1;
                    return (
                      <input
                        type="checkbox"
                        checked={findSelection.has(r.id)}
                        onChange={() => undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (idx >= 0) findSelection.toggle(idx, r.id, e.shiftKey);
                        }}
                        aria-label={`Select ${String(r.cells.type ?? 'transaction')} ${String(r.cells.num ?? '')}`.trim()}
                        title={
                          count > 1
                            ? `Select ${count} non-control lines (Shift+Click for range)`
                            : 'Select transaction (Shift+Click for range)'
                        }
                        className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle"
                      />
                    );
                  }
                : undefined
            }
          />
        ) : (
          <p className="p-8 text-center text-sm text-navy/50">Set any filters and click Find.</p>
        )}
      </Card>
      {bulkReclassify && canReclassify && report && (
        <div data-filter-form="" className="print-hidden">
          <ReclassifyBar
            selectedLines={selectedLines}
            accounts={reclassAccounts}
            controlAccountIds={reclassControlIds}
            sourceAccountId={singleSourceAccountId}
            sourceAccountLabel={singleSourceAccountLabel}
            isControlSource={false}
            classes={reclassClasses}
            showClassOverride={selectedHasClass}
            onAccountCreated={(a) =>
              setReclassAccounts((prev) => [
                ...prev,
                { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
              ])
            }
            onSuccess={async () => {
              findSelection.clear();
              await runSearch(q, false);
            }}
            onClearSelection={findSelection.clear}
            onInspectEntry={setPeekEntryId}
          />
        </div>
      )}
      <EntryDetailModal
        entryId={peekEntryId}
        back={currentFindHref}
        onMutated={() => void runSearch(q, false)}
        onClose={() => setPeekEntryId(null)}
      />
      {report?.notes?.map((n) => (
        <p key={n} className="text-xs text-navy/50 mt-2">
          {n}
        </p>
      ))}
    </main>
  );
}

export default function FindPage() {
  return (
    <Suspense fallback={null}>
      <FindPageInner />
    </Suspense>
  );
}
