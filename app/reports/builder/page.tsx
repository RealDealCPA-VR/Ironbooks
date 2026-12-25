'use client';
/**
 * Custom Report Builder page.
 * - Configure date range (with relative presets), account type checkboxes, and groupBy dimension.
 * - Settings sync to the URL so Back from row QuickZoom restores the exact custom report.
 * - Every result row QuickZooms to Transaction Detail by Account (carrying `?back=`).
 * - "Save" creates or replaces a memorized report (optionally in a group); `?mem=<id>` loads & runs it.
 * - Uses shared ReportToolbar (CSV / Excel / PDF / Print / Email / Custom Header).
 */
import { Suspense, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { ChevronRight, Wrench } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Label,
  Modal,
  PageHeader,
  Select,
  Table,
  Th,
  Td,
  Tr,
  toast,
  useListKeys,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { useReportNumbers } from '@/app/reports/_components/NumberFormatPanel';
import ReportToolbar, { type ExportTable } from '@/app/reports/_components/ReportToolbar';
import { DATE_CHOICES } from '@/app/reports/_components/ReportFilters';
import { resolveClientDateMacro } from '@/lib/reports/dates';
import { usePreferences } from '@/lib/usePreferences';
import { stdReportHref } from '@/lib/reports/catalog';
import { withBackHref } from '@/lib/returnNav';
import type { ReportConfig, ReportResult } from '@/lib/services/reportBuilder';
import { memorizedIdFrom } from '../_components/memorizedHref';
import { recordRecentReport, useReportViewState, useReportWindowTitle } from '../_components/useReportViewState';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface MemorizedReport {
  id: string;
  name: string;
  reportType: string;
  groupId?: string | null;
  config: ReportConfig;
  createdAt: string;
}

interface Group {
  id: string;
  name: string;
}

const ACCOUNT_TYPES = ['asset', 'liability', 'equity', 'revenue', 'expense'] as const;
type AccountType = (typeof ACCOUNT_TYPES)[number];

/** Compute inclusive calendar month bounds for a `YYYY-MM` key. */
function monthBounds(ym: string): { from: string; to: string } | null {
  const m = /^(\d{4})-(\d{2})$/.exec(ym);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { from: `${m[1]}-${m[2]}-01`, to: `${m[1]}-${m[2]}-${String(lastDay).padStart(2, '0')}` };
}

/** Map a Report Builder account type to the corresponding section(s) in Transaction Detail. */
function builderRowDrillHref(
  groupBy: ReportConfig['groupBy'],
  rowKey: string,
  from: string,
  to: string,
  backHref: string,
): string | null {
  if (groupBy === 'account') {
    return withBackHref(stdReportHref('transaction-detail-by-account', { accountId: rowKey, from: from || undefined, to: to || undefined }), backHref);
  }
  if (groupBy === 'month') {
    const b = monthBounds(rowKey);
    if (!b) return null;
    const effFrom = from && from > b.from ? from : b.from;
    const effTo = to && to < b.to ? to : b.to;
    return withBackHref(stdReportHref('transaction-detail-by-account', { from: effFrom, to: effTo }), backHref);
  }
  if (groupBy === 'type') {
    const sectionMap: Record<string, string> = {
      revenue: 'income',
      expense: 'expense',
      asset: 'bank',
      liability: 'ap',
      equity: 'equity',
    };
    const section = sectionMap[rowKey];
    const params: Record<string, string | undefined> = { from: from || undefined, to: to || undefined };
    if (rowKey === 'revenue' || rowKey === 'expense') {
      return withBackHref(stdReportHref('profit-loss-detail', { ...params, section }), backHref);
    }
    return withBackHref(stdReportHref('balance-sheet-detail', { ...params, ...(section ? { section } : {}) }), backHref);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function ReportBuilderPage() {
  return (
    <Suspense fallback={null}>
      <ReportBuilderView />
    </Suspense>
  );
}

function ReportBuilderView() {
  const router = useRouter();
  const pathname = usePathname() || '/reports/builder';
  const search = useSearchParams();
  const prefs = usePreferences();
  const mainRef = useRef<HTMLElement | null>(null);
  const nums = useReportNumbers();
  const listKeys = useListKeys<HTMLDivElement>();

  // --- Config state (initialized from URL params if present) ---
  const [dates, setDates] = useState(() => search?.get('dates') ?? '');
  const [from, setFrom] = useState(() => search?.get('from') ?? '');
  const [to, setTo] = useState(() => search?.get('to') ?? '');
  const [selectedTypes, setSelectedTypes] = useState<Set<AccountType>>(() => {
    const raw = search?.get('types') ?? '';
    return new Set(raw.split(',').filter((t): t is AccountType => (ACCOUNT_TYPES as readonly string[]).includes(t)));
  });
  const [groupBy, setGroupBy] = useState<ReportConfig['groupBy']>(() => {
    const g = search?.get('groupBy');
    return g === 'account' || g === 'month' || g === 'type' ? g : 'type';
  });

  // --- Report result ---
  const [result, setResult] = useState<ReportResult | null>(null);
  const [running, setRunning] = useState(false);

  // --- Saved reports ---
  const [saved, setSaved] = useState<MemorizedReport[]>([]);
  const [activeSaved, setActiveSaved] = useState<MemorizedReport | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [savedOpen, setSavedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [saveGroupId, setSaveGroupId] = useState('');

  const searchKey = search?.toString() ?? '';
  const currentHref = `${pathname}${searchKey ? `?${searchKey}` : ''}`;

  const { save: saveViewState } = useReportViewState({
    viewKey: currentHref,
    ready: !running && !!result,
    rootRef: mainRef,
  });

  useReportWindowTitle(activeSaved ? activeSaved.name : 'Custom Report Builder');
  useEffect(() => {
    recordRecentReport({ key: 'builder', title: 'Report Builder', href: '/reports/builder' });
  }, []);

  const resolvedDates = dates ? resolveClientDateMacro(dates, prefs.today, prefs.company.fiscalYearEnd) : null;
  const effFrom = dates ? (resolvedDates?.from ?? '') : from;
  const effTo = dates ? (resolvedDates?.to ?? '') : to;

  // Load saved reports. A failed load is an error (the reason), not an empty list: a server that
  // is restarting must not make a memorized report look deleted.
  const loadSaved = useCallback(async (): Promise<{ rows: MemorizedReport[] } | { error: string }> => {
    try {
      const rows = (await api.get<MemorizedReport[]>('/api/memorized-reports')).filter((r) => r.reportType === 'custom');
      setSaved(rows);
      return { rows };
    } catch (e) {
      return { error: e instanceof ApiError ? e.message : 'The saved reports could not be loaded.' };
    }
  }, []);

  const runWithConfig = useCallback(
    async (cfg: ReportConfig, syncUrl = true, extra?: { dates?: string; memId?: string | null }) => {
      if (syncUrl) {
        const qs = new URLSearchParams({ groupBy: cfg.groupBy });
        if (extra?.dates) qs.set('dates', extra.dates);
        else {
          if (cfg.from) qs.set('from', cfg.from);
          if (cfg.to) qs.set('to', cfg.to);
        }
        if (cfg.accountTypes?.length) qs.set('types', cfg.accountTypes.join(','));
        if (extra?.memId) qs.set('mem', extra.memId);
        router.replace(`${pathname}?${qs.toString()}`, { scroll: false });
      }
      setRunning(true);
      setResult(null);
      try {
        const data = await api.post<ReportResult>('/api/report-builder', cfg);
        setResult(data);
      } catch (e) {
        toast(e instanceof ApiError ? e.message : 'Failed to run report.', 'danger');
      } finally {
        setRunning(false);
      }
    },
    [pathname, router],
  );

  // Load a memorized report config and re-run
  const handleLoadSaved = useCallback(
    async (item: MemorizedReport) => {
      const cfg = item.config;
      setActiveSaved(item);
      setDates('');
      setGroupBy(cfg.groupBy ?? 'type');
      setFrom(cfg.from ?? '');
      setTo(cfg.to ?? '');
      setSelectedTypes(new Set((cfg.accountTypes ?? []) as AccountType[]));
      setSavedOpen(false);
      await runWithConfig(cfg, true, { memId: item.id });
    },
    [runWithConfig],
  );

  useEffect(() => {
    void loadSaved().then((loaded) => {
      // Opened from the Memorized Report List (?mem=<id>): load and run that saved report.
      const memId = memorizedIdFrom(window.location.search);
      if (memId) {
        if ('error' in loaded) {
          toast(`That saved report could not be loaded (${loaded.error}). Open it again from the Memorized Report List.`, 'danger');
          return;
        }
        const hit = loaded.rows.find((r) => r.id === memId);
        if (hit) void handleLoadSaved(hit);
        else toast('That saved report could not be found. It may have been deleted.', 'danger');
        return;
      }
      // Opened with explicit builder URL params (e.g. Back from QuickZoom): restore & re-run immediately.
      if (search?.get('groupBy') || search?.get('from') || search?.get('to') || search?.get('dates') || search?.get('types')) {
        void runWithConfig(
          {
            groupBy,
            from: effFrom || undefined,
            to: effTo || undefined,
            accountTypes: selectedTypes.size > 0 ? [...selectedTypes] : undefined,
            status: 'posted',
          },
          false,
        );
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loadSaved, search?.get('mem')]);

  useEffect(() => {
    if (!saveOpen) return;
    setSaveName(activeSaved?.name ?? '');
    setSaveGroupId(activeSaved?.groupId ?? '');
    api
      .get<Group[]>('/api/memorized-reports/groups')
      .then(setGroups)
      .catch(() => setGroups([]));
  }, [saveOpen, activeSaved]);

  // Toggle account type checkbox
  function toggleType(t: AccountType) {
    setSelectedTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
  }

  // Build config object from UI state
  function buildConfig(overrides?: { from?: string; to?: string; groupBy?: ReportConfig['groupBy'] }): ReportConfig {
    const f = overrides?.from !== undefined ? overrides.from : effFrom;
    const t = overrides?.to !== undefined ? overrides.to : effTo;
    return {
      groupBy: overrides?.groupBy ?? groupBy,
      from: f || undefined,
      to: t || undefined,
      accountTypes: selectedTypes.size > 0 ? [...selectedTypes] : undefined,
      status: 'posted',
    };
  }

  // Run report
  async function handleRun() {
    await runWithConfig(buildConfig(), true, { dates, memId: activeSaved?.id ?? null });
  }

  // Save as memorized report (new or replace)
  async function handleSave(mode: 'new' | 'replace' = 'new') {
    const name = saveName.trim();
    if (!name) {
      toast('Please enter a name for the saved report.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const gid = saveGroupId || null;
      const savedRow =
        mode === 'replace' && activeSaved
          ? await api.patch<MemorizedReport>(`/api/memorized-reports/${activeSaved.id}`, {
              name,
              config: buildConfig(),
              groupId: gid,
            })
          : await api.post<MemorizedReport>('/api/memorized-reports', {
              name,
              reportType: 'custom',
              config: buildConfig(),
              groupId: gid,
            });
      setActiveSaved(savedRow);
      toast(mode === 'replace' ? `Report "${name}" updated.` : `Report "${name}" saved.`, 'success');
      setSaveOpen(false);
      await loadSaved();
    } catch (e) {
      toast(e instanceof ApiError ? e.message : 'Failed to save report.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  const exportTable: ExportTable | null = useMemo(() => {
    if (!result) return null;
    const dimLabel = groupBy === 'account' ? 'Account' : groupBy === 'type' ? 'Type' : 'Month';
    const subParts = [effFrom && effTo ? `${effFrom} – ${effTo}` : effFrom ? `From ${effFrom}` : effTo ? `Through ${effTo}` : 'All dates', `Grouped by ${dimLabel}`];
    return {
      filename: `custom-report-${groupBy}`,
      title: activeSaved?.name || 'Custom Report',
      subtitle: subParts.join(' · '),
      columns: [
        { header: dimLabel },
        { header: 'Debit', numeric: true },
        { header: 'Credit', numeric: true },
        { header: 'Net (Dr - Cr)', numeric: true },
      ],
      rows: result.rows.map((r) => [r.label, r.debit, r.credit, r.net]),
      totals: [['TOTALS', result.totals.debit, result.totals.credit, result.totals.net]],
    };
  }, [result, groupBy, effFrom, effTo, activeSaved?.name]);

  return (
    <main ref={mainRef} className={`min-h-screen bg-offwhite p-8 ${nums.tableClass}`}>
      <nav aria-label="Report breadcrumb" className="mb-2 flex items-center gap-1 text-xs text-navy/55 print-hidden">
        <Link href="/reports" className="font-medium text-electric hover:underline">
          Reports
        </Link>
        <ChevronRight className="h-3.5 w-3.5 text-navy/35" aria-hidden="true" />
        <span>Report tools</span>
      </nav>
      <PageHeader
        title={activeSaved ? activeSaved.name : 'Custom Report Builder'}
        icon={Wrench}
        action={
          <div className="flex gap-2 print-hidden">
            {saved.length > 0 && (
              <Button variant="secondary" size="sm" onClick={() => setSavedOpen((o) => !o)}>
                {savedOpen ? 'Hide Saved' : `Load Saved (${saved.length})`}
              </Button>
            )}
            <Button variant="secondary" size="sm" onClick={() => setSaveOpen(true)} disabled={!result}>
              {activeSaved ? 'Save / Update' : 'Save Report'}
            </Button>
          </div>
        }
      />

      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 print-hidden">
        <ReportToolbar
          table={exportTable}
          disabled={running}
          reportKey="/reports/builder"
          csvLabel="Download CSV"
          className="mb-0"
        />
        {nums.button}
      </div>
      {nums.panel}

      {/* Saved reports panel */}
      {savedOpen && saved.length > 0 && (
        <Card className="p-4 mb-4 print-hidden">
          <p className="text-sm font-semibold text-navy/70 mb-3">Saved Reports</p>
          <div className="flex flex-wrap gap-2">
            {saved.map((s) => (
              <button
                key={s.id}
                onClick={() => void handleLoadSaved(s)}
                className={`px-3 py-1.5 rounded-lg border text-sm transition-colors ${
                  activeSaved?.id === s.id
                    ? 'border-electric bg-electric/10 text-electric font-semibold'
                    : 'border-slate-200 bg-white hover:bg-electric/5 text-navy'
                }`}
              >
                {s.name}
                <span className="ml-2 text-navy/40 text-xs">
                  {new Date(s.createdAt).toLocaleDateString()}
                </span>
              </button>
            ))}
          </div>
        </Card>
      )}

      {/* Config card */}
      <Card className="p-5 mb-6 print-hidden">
        <form
          data-filter-form=""
          onSubmit={(e) => {
            e.preventDefault();
            void handleRun();
          }}
          className="flex flex-wrap gap-6 items-end"
        >
          {/* Date preset + range */}
          <div className="flex flex-wrap gap-3 items-end">
            <div>
              <Label htmlFor="rb-dates">Dates</Label>
              <Select
                id="rb-dates"
                value={dates}
                onChange={(e) => {
                  const nextDates = e.target.value;
                  setDates(nextDates);
                  if (nextDates) {
                    const resolved = resolveClientDateMacro(nextDates, prefs.today, prefs.company.fiscalYearEnd);
                    void runWithConfig(
                      buildConfig({ from: resolved?.from ?? '', to: resolved?.to ?? '' }),
                      true,
                      { dates: nextDates, memId: activeSaved?.id ?? null },
                    );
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
              <Label htmlFor="rb-from">From</Label>
              <Input
                id="rb-from"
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
              <Label htmlFor="rb-to">To</Label>
              <Input
                id="rb-to"
                type="date"
                value={dates ? (resolvedDates?.to ?? '') : to}
                onChange={(e) => {
                  setDates('');
                  setTo(e.target.value);
                  if (dates && resolvedDates?.from) setFrom(resolvedDates.from);
                }}
              />
            </div>
          </div>

          {/* Account types */}
          <div>
            <Label>Account Types</Label>
            <div className="flex flex-wrap gap-3 mt-1.5">
              {ACCOUNT_TYPES.map((t) => (
                <label
                  key={t}
                  className="flex items-center gap-1.5 cursor-pointer select-none text-sm text-navy"
                >
                  <input
                    type="checkbox"
                    checked={selectedTypes.has(t)}
                    onChange={() => toggleType(t)}
                    className="rounded border-slate-300 text-electric focus:ring-electric"
                  />
                  <span className="capitalize">{t}</span>
                </label>
              ))}
            </div>
            {selectedTypes.size === 0 && (
              <p className="text-xs text-navy/40 mt-1">All types included</p>
            )}
          </div>

          {/* Group by */}
          <div className="min-w-[160px]">
            <Label htmlFor="rb-groupby">Group By</Label>
            <Select
              id="rb-groupby"
              value={groupBy}
              onChange={(e) => {
                const nextGroup = e.target.value as ReportConfig['groupBy'];
                setGroupBy(nextGroup);
                if (result) {
                  void runWithConfig(buildConfig({ groupBy: nextGroup }), true, { dates, memId: activeSaved?.id ?? null });
                }
              }}
            >
              <option value="type">Account Type</option>
              <option value="account">Account</option>
              <option value="month">Month</option>
            </Select>
          </div>

          <Button type="submit" disabled={running}>
            {running ? 'Running…' : 'Run Report'}
          </Button>
        </form>
      </Card>

      {/* Results */}
      <Card className="p-0 overflow-hidden">
        {running && (
          <div className="py-16 text-center text-navy/40">Running report…</div>
        )}

        {!running && !result && (
          <div className="py-16 text-center text-navy/40">
            Configure your filters above and click Run Report.
          </div>
        )}

        {!running && result && result.rows.length === 0 && (
          <div className="py-16 text-center text-navy/40">
            No posted transactions match the selected filters.
          </div>
        )}

        {!running && result && result.rows.length > 0 && (
          <>
            <div className="px-5 py-3 border-b border-slate-100 flex items-center justify-between">
              <span className="text-sm text-navy/50">
                {result.rows.length} group{result.rows.length !== 1 ? 's' : ''} — generated{' '}
                {new Date(result.generatedAt).toLocaleString()}
              </span>
              <span className="text-xs text-navy/40 print-hidden">Click any row to drill into its transactions</span>
            </div>
            <div data-report-scroll="" className="max-h-[calc(100vh-16rem)] overflow-auto" {...listKeys}>
              <Table>
                <thead>
                  <tr>
                    <Th>{groupBy === 'account' ? 'Account' : groupBy === 'type' ? 'Type' : 'Month'}</Th>
                    <Th className="text-right">Debit</Th>
                    <Th className="text-right">Credit</Th>
                    <Th className="text-right">Net (Dr - Cr)</Th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row) => {
                    const net = Number(row.net);
                    const drillHref = builderRowDrillHref(groupBy, row.key, effFrom, effTo, currentHref);
                    return (
                      <Tr key={row.key} data-row-id={row.key}>
                        <Td>
                          {drillHref ? (
                            <Link
                              href={drillHref}
                              onClick={() => saveViewState(row.key, null)}
                              className="font-medium text-electric hover:underline"
                              title="QuickZoom: open transactions behind this group"
                            >
                              {row.label}
                            </Link>
                          ) : (
                            <span className="font-medium text-navy">{row.label}</span>
                          )}
                          {groupBy !== 'month' && (
                            <span className="ml-2 text-navy/40 text-xs">{row.key}</span>
                          )}
                        </Td>
                        <Td className="text-right tabular-nums">
                          {Number(row.debit) !== 0 ? nums.money(row.debit) : '—'}
                        </Td>
                        <Td className="text-right tabular-nums">
                          {Number(row.credit) !== 0 ? nums.money(row.credit) : '—'}
                        </Td>
                        <Td
                          className={`text-right tabular-nums font-semibold ${
                            net < 0 ? 'text-red-600' : net > 0 ? 'text-navy' : 'text-navy/40'
                          }`}
                        >
                          {drillHref ? (
                            <Link href={drillHref} onClick={() => saveViewState(row.key, null)} className="hover:underline">
                              {nums.money(row.net)}
                            </Link>
                          ) : (
                            nums.money(row.net)
                          )}
                        </Td>
                      </Tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-navy/20 bg-slate-50">
                    <td className="py-3 px-4 font-bold text-navy">Totals</td>
                    <td className="py-3 px-4 text-right tabular-nums font-bold text-navy">
                      {nums.money(result.totals.debit)}
                    </td>
                    <td className="py-3 px-4 text-right tabular-nums font-bold text-navy">
                      {nums.money(result.totals.credit)}
                    </td>
                    <td
                      className={`py-3 px-4 text-right tabular-nums font-bold text-lg ${
                        Number(result.totals.net) < 0 ? 'text-red-600' : 'text-emerald'
                      }`}
                    >
                      {nums.money(result.totals.net)}
                    </td>
                  </tr>
                </tfoot>
              </Table>
            </div>
          </>
        )}
      </Card>

      {/* Save Report modal */}
      <Modal
        open={saveOpen}
        onClose={() => setSaveOpen(false)}
        title="Save Report"
        footer={
          <>
            <Button variant="secondary" onClick={() => setSaveOpen(false)} disabled={saving}>
              Cancel
            </Button>
            {activeSaved && (
              <Button variant="secondary" loading={saving} onClick={() => void handleSave('replace')} disabled={!saveName.trim()}>
                Replace “{activeSaved.name}”
              </Button>
            )}
            <Button loading={saving} onClick={() => void handleSave('new')} disabled={!saveName.trim()}>
              {activeSaved ? 'Save as new' : 'Save'}
            </Button>
          </>
        }
      >
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void handleSave(activeSaved ? 'replace' : 'new');
          }}
        >
          <div>
            <Label htmlFor="save-report-name">Report Name</Label>
            <Input
              id="save-report-name"
              autoFocus
              placeholder="e.g. Monthly expense breakdown"
              value={saveName}
              onChange={(e) => setSaveName(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="save-report-group">Group (optional)</Label>
            <Select id="save-report-group" value={saveGroupId} onChange={(e) => setSaveGroupId(e.target.value)}>
              <option value="">(no group)</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </Select>
          </div>
        </form>
      </Modal>
    </main>
  );
}
