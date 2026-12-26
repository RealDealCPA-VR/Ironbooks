'use client';

/**
 * The standard report viewer: runs any report in lib/reports/catalog.ts through
 * GET /api/reports/std/[key], with
 *  - report settings & filters (ReportFilters) kept in the URL, auto-applying discrete presets,
 *    with active filter chips, unapplied-change cue, and instant client-side row filtering (`/`),
 *  - breadcrumb + inline "Switch report…" quick-switcher + filter-preserving sibling family tabs,
 *  - Collapse / Expand rows, Fonts & Numbers (number formats), column show/hide,
 *  - Memorize (save with its settings, into a group; or replace an existing memorized report),
 *  - full view-state restoration (scroll, collapsed rows, hidden columns, highlighted row) on return,
 *  - layered Escape handling (panels / comment mode / row filter / `?back=` / row highlight),
 *  - the shared export toolbar (CSV / Excel / PDF / Print / Email),
 *  - Comment on Report (QB): click amounts to comment on them, then save as a Commented Report.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  ArrowLeftRight,
  BarChart2,
  Bookmark,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Filter,
  HelpCircle,
  Lock,
  MessageSquare,
  Pin,
  Search,
  Type,
  X,
} from 'lucide-react';
import { Button, Card, Input, Label, Modal, PageHeader, Select, Spinner, toast, toastError } from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import TransactionDrawer from '@/components/TransactionDrawer';
import {
  ReclassifyBar,
  type ReclassifyBarAccount,
  type ReclassifyBarClass,
  type ReclassifyBarLine,
} from '@/components/ReclassifyBar';
import TickmarkPopover from '@/components/TickmarkPopover';
import VarianceDiffModal, { type VarianceDiffRequest } from '@/components/VarianceDiffModal';
import {
  loadPinnedWatchers,
  makePinnedWatchId,
  pinReportWatcher,
  subscribeWatchSync,
  unpinReportWatcher,
} from '@/lib/pinnedWatch';
import { emitCrossWindowDataChange, subscribeCrossWindowDataChange } from '@/lib/crossWindowSync';
import type { ReviewTickmarkDTO, TickmarkEntityType } from '@/lib/types/uxSuite';
import { MEMORIZE_SHORTCUT, activeListRow, isEditableTarget, setActiveListRow } from '@/lib/shortcuts';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { useRangeSelection } from '@/lib/useRangeSelection';
import {
  CATALOG_BY_KEY,
  REPORT_ACTIONS,
  carryCompatibleParams,
  relatedReports,
  reportActivity,
  reportFeatureOff,
  stdReportHref,
} from '@/lib/reports/catalog';
import { collapseReportRows, formattedTableRows, reportToTable, type StdReport, type StdRow } from '@/lib/reports/types';
import { searchReports } from '@/lib/reports/reportSearch';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { featureHiddenPaths } from '@/lib/preferences';
import ReportToolbar, { type ExportTable, type ReportHeader } from './ReportToolbar';
import StdReportTable, { collectVisibleReportEntryIds, matchesReportRowFilter, useCollapse } from './StdReportTable';
import ReportFilters, {
  DATE_CHOICES,
  countActiveAdvancedFilters,
  describeActiveFilters,
  hasAdvancedFilters,
  loadFilterOptions,
  type FilterOptions,
  type Params,
} from './ReportFilters';
import { memorizeDatesNote } from '@/lib/reports/dates';
import NumberFormatPanel, { useNumberFormat } from './NumberFormatPanel';
import { ReportWhyChanged } from '@/components/WhyChanged';
import ReportSummaryBar from './ReportSummaryBar';
import { clearExplainCache } from './AmountExplain';
import { isSummaryReport, safeBackHref } from '@/lib/reports/drilldown';
import { commentMarks, type ReportComment } from '@/lib/reports/comments';
import { CommentDialog, CommentList, commentLabel, useCommentEditing } from './ReportComments';
import { REPORT_CENTER_SECTIONS } from './reportCenterSections';
import {
  readRecentReports,
  recordRecentReport,
  useReportViewState,
  useReportWindowTitle,
  type RecentReportItem,
} from './useReportViewState';

interface MemorizedRow {
  id: string;
  name: string;
  reportType: string;
  groupId: string | null;
  config: { params?: Params; display?: { numberFormat?: unknown; title?: string; subtitle?: string; collapsed?: boolean; hiddenColumns?: string[] } };
}

interface Group {
  id: string;
  name: string;
}

const PARAM_KEYS = [
  'from', 'to', 'asOf', 'priorAsOf', 'accountId', 'accountIds', 'section', 'nameId', 'customerId', 'vendorId', 'employeeId', 'itemId', 'jobId',
  // Profit & Loss by Job cell QuickZoom: that Customer:Job column's lines (named or job-costed).
  'customerJobId',
  'classId', 'budgetId', 'txnType', 'amountMin', 'amountMax', 'cleared', 'memo', 'number', 'sortBy', 'sortDir',
  'subtotalBy', 'columns', 'compare', 'basis', 'view', 'vehicle', 'dates', 'interval', 'through', 'agingFrom',
  'overDays',
  // Report gaps round: Sales by Rep, inventory sites, Cash Flow Forecast periods.
  'repId', 'siteId', 'period',
  // Review loop 6: the type filters the report form offers (dropped from the URL, so ignored).
  'customerTypeId', 'vendorTypeId', 'jobTypeId',
];

const NON_FILTER_KEYS = new Set(['dates', 'from', 'to', 'asOf', 'priorAsOf', 'basis', 'columns', 'compare', 'view', 'period', 'budgetId']);

const TICKMARK_REPORTS = new Set([
  'general-ledger',
  'transaction-detail-by-account',
  'profit-loss-detail',
  'balance-sheet-detail',
]);
const LINE_UUID_RE = /:l:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const ROW_ACCT_UUID_RE = /:a:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?::other|:total)?$/i;
const PURE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function tickmarkTargetForRow(row: StdRow): { entityType: TickmarkEntityType; entityKey: string } | null {
  if (row.kind !== 'data') return null;
  const reclassLineId = row.reclassify?.lineId;
  if (reclassLineId && PURE_UUID_RE.test(reclassLineId)) {
    return { entityType: 'journal_line', entityKey: reclassLineId };
  }
  const m = LINE_UUID_RE.exec(row.id);
  if (m) return { entityType: 'journal_line', entityKey: m[1] };
  if (row.entryId && PURE_UUID_RE.test(row.entryId)) {
    return { entityType: 'journal_entry', entityKey: row.entryId };
  }
  return null;
}

function primaryMoneyColumn(report: StdReport): string | null {
  const moneyCols = report.columns.filter((c) => c.type === 'money');
  if (moneyCols.length === 0) return null;
  const preferred = moneyCols.find((c) => c.key === 'total' || c.key === 'cur' || c.key === 'amount');
  return (preferred ?? moneyCols[moneyCols.length - 1]).key;
}

function paramsFromSearch(sp: URLSearchParams | null): Params {
  const out: Params = {};
  if (!sp) return out;
  for (const k of PARAM_KEYS) {
    const v = sp.get(k);
    if (v) out[k] = v;
  }
  return out;
}

/** True when unapplied form params differ from the last completed run's params. */
function paramsDiffer(a: Params, b: Params): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if ((a[k] ?? '') !== (b[k] ?? '')) return true;
  }
  return false;
}

/** Carry active dates/account/class filters into `/accountant/reclassify` links from GL/detail reports. */
function actionHrefWithParams(baseHref: string, ranParams: Params, range?: StdReport['range']): string {
  if (baseHref !== '/accountant/reclassify') return baseHref;
  const qs = new URLSearchParams();
  if (ranParams.accountId) qs.set('accountId', ranParams.accountId);
  if (ranParams.classId) qs.set('classId', ranParams.classId);
  const from = ranParams.from || range?.from;
  const to = ranParams.to || range?.to;
  if (from) qs.set('from', from);
  if (to) qs.set('to', to);
  const s = qs.toString();
  return s ? `${baseHref}?${s}` : baseHref;
}

export default function StdReportView({
  reportKey,
  basisNav,
  basis: fixedBasis,
}: {
  reportKey: string;
  /** Accrual / cash toggle for reports with a cash-basis sibling page. */
  basisNav?: { value: 'accrual' | 'cash'; accrualHref: string; cashHref: string };
  /** Always run on this basis (the cash-basis sibling pages). */
  basis?: 'cash';
}) {
  const baseEntry = CATALOG_BY_KEY[reportKey];
  const entry = baseEntry && fixedBasis ? { ...baseEntry, defaults: { ...(baseEntry.defaults ?? {}), basis: fixedBasis } } : baseEntry;
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const mainRef = useRef<HTMLElement | null>(null);
  const rowSearchRef = useRef<HTMLInputElement | null>(null);
  const memorizedId = search?.get('mem') ?? null;
  const returnBackHref = safeBackHref(search?.get('back'));
  const [params, setParams] = useState<Params>(() => ({ ...(entry?.defaults ?? {}), ...paramsFromSearch(search) }));
  const [report, setReport] = useState<StdReport | null>(null);
  // Parameters of the last completed run (the report on screen), not the unapplied form.
  const [runParams, setRunParams] = useState<Params>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [panel, setPanel] = useState<'none' | 'filters' | 'format'>('none');
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  // The toolbar's custom header (Customize), kept here so Memorize saves it with the report.
  const [header, setHeader] = useState<ReportHeader>({ title: '', subtitle: '' });
  const [memorized, setMemorized] = useState<MemorizedRow | null>(null);
  const [format, setFormat] = useNumberFormat(memorized?.config.display?.numberFormat);
  const [memoOpen, setMemoOpen] = useState(false);
  const [rowFilter, setRowFilter] = useState('');
  const [filterOpts, setFilterOpts] = useState<FilterOptions | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);

  // Comment on Report: draft comments on the report on screen (saved as a Commented Report).
  const [commenting, setCommenting] = useState(false);
  const [comments, setComments] = useState<ReportComment[]>([]);
  const [saveCommentsOpen, setSaveCommentsOpen] = useState(false);
  const commentEdit = useCommentEditing(comments, setComments);
  const marks = useMemo(() => commentMarks(comments), [comments]);
  const { collapsed, setCollapsed, toggle, collapsible, allCollapsed, collapseAll, expandAll } = useCollapse(report);

  // Direct inline & bulk GL / Transaction Detail reclassification (permission-gated).
  const { me } = useMe();
  const classOn = usePreferences().company.classTrackingEnabled;
  const supportsReclassify = reportKey === 'general-ledger' || reportKey === 'transaction-detail-by-account';
  const canReclassify = supportsReclassify && canDoActivity(me, 'accounting.accountant_tools', 'modify');
  const supportsTickmarks = TICKMARK_REPORTS.has(reportKey);
  const canViewTickmarks = supportsTickmarks && canDoActivity(me, 'accounting.accountant_tools', 'view');
  const canEditTickmarks = supportsTickmarks && canDoActivity(me, 'accounting.accountant_tools', 'modify');
  const [reclassifyMode, setReclassifyMode] = useState(false);
  const [reclassAccounts, setReclassAccounts] = useState<ReclassifyBarAccount[]>([]);
  const [reclassControlIds, setReclassControlIds] = useState<string[]>([]);
  const [reclassClasses, setReclassClasses] = useState<ReclassifyBarClass[]>([]);
  const [reclassMetaLoaded, setReclassMetaLoaded] = useState(false);
  const [quickRow, setQuickRow] = useState<StdRow | null>(null);
  const [peekEntryId, setPeekEntryId] = useState<string | null>(null);

  // Accountant Review Tickmarks (Pillar 2A)
  const [tickmarksByKey, setTickmarksByKey] = useState<Map<string, ReviewTickmarkDTO>>(new Map());
  const [tickmarkFilter, setTickmarkFilter] = useState<'all' | 'unreviewed' | 'needs_client' | 'reviewed'>('all');
  const [flagClientOpen, setFlagClientOpen] = useState(false);
  const [flagClientQuestion, setFlagClientQuestion] = useState('');
  const [flaggingClient, setFlaggingClient] = useState(false);

  // Comparative P&L Variance Diff Modal (Pillar 2B)
  const [varianceReq, setVarianceReq] = useState<VarianceDiffRequest | null>(null);

  // Pinned KPI Watch Strip state (Pillar 2C)
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    const syncPinned = () => setPinnedIds(new Set(loadPinnedWatchers(me?.companyId).map((w) => w.id)));
    syncPinned();
    return subscribeWatchSync(() => undefined, syncPinned);
  }, [me?.companyId]);

  // Soft optional fetch for review tickmarks on detail reports (.catch chained directly on api.get
  // so restricted roles never fail page load — guarded by lib/permissions/model.test.ts).
  const loadTickmarks = useCallback(async () => {
    if (!supportsTickmarks || !canViewTickmarks) {
      setTickmarksByKey(new Map());
      return;
    }
    const res = await api
      .get<{ tickmarks: ReviewTickmarkDTO[] }>('/api/accountant/tickmarks?limit=5000')
      .catch(() => null);
    if (!res?.tickmarks) return;
    const next = new Map<string, ReviewTickmarkDTO>();
    for (const tm of res.tickmarks) {
      next.set(`${tm.entityType}:${tm.entityKey}`, tm);
    }
    setTickmarksByKey(next);
  }, [supportsTickmarks, canViewTickmarks]);

  useEffect(() => {
    if (!report || !supportsTickmarks || !canViewTickmarks) return;
    void loadTickmarks();
  }, [report, supportsTickmarks, canViewTickmarks, loadTickmarks]);

  const tickmarkStats = useMemo(() => {
    if (!supportsTickmarks || !report) {
      return { total: 0, unreviewed: 0, needsClient: 0, reviewed: 0 };
    }
    let total = 0;
    let unreviewed = 0;
    let needsClient = 0;
    let reviewed = 0;
    for (const r of report.rows) {
      const t = tickmarkTargetForRow(r);
      if (!t) continue;
      total += 1;
      const tm = tickmarksByKey.get(`${t.entityType}:${t.entityKey}`);
      if (!tm) unreviewed += 1;
      else if (tm.status === 'needs_client') needsClient += 1;
      else reviewed += 1; // 'reviewed' or 'adjusted'
    }
    return { total, unreviewed, needsClient, reviewed };
  }, [supportsTickmarks, report, tickmarksByKey]);

  const tickmarkRowPredicate = useMemo(() => {
    if (!supportsTickmarks || !canViewTickmarks || tickmarkFilter === 'all') return undefined;
    return (r: StdRow) => {
      const t = tickmarkTargetForRow(r);
      if (!t) return false;
      const tm = tickmarksByKey.get(`${t.entityType}:${t.entityKey}`);
      if (tickmarkFilter === 'unreviewed') return !tm;
      if (tickmarkFilter === 'needs_client') return tm?.status === 'needs_client';
      return tm?.status === 'reviewed' || tm?.status === 'adjusted';
    };
  }, [supportsTickmarks, canViewTickmarks, tickmarkFilter, tickmarksByKey]);

  const handleBulkFlagForClient = async () => {
    const validIds = selectedReclassLines
      .map((l) => l.lineId)
      .filter((id) => PURE_UUID_RE.test(id));
    if (validIds.length === 0) {
      toast('Select at least one posted accrual line to flag for the client.', 'info');
      return;
    }
    setFlaggingClient(true);
    try {
      const res = await api.post<{ tickmarks: ReviewTickmarkDTO[]; updatedCount: number }>(
        '/api/accountant/tickmarks/bulk',
        {
          items: validIds.map((lineId) => ({
            entityType: 'journal_line',
            entityKey: lineId,
            status: 'needs_client',
            clientQuestion: flagClientQuestion.trim() || null,
          })),
        },
      );
      setTickmarksByKey((prev) => {
        const next = new Map(prev);
        for (const tm of res.tickmarks ?? []) next.set(`${tm.entityType}:${tm.entityKey}`, tm);
        return next;
      });
      setFlagClientOpen(false);
      setFlagClientQuestion('');
      reclassSelection.clear();
      toast(`Flagged ${res.updatedCount} line(s) for Client Questions.`, 'success');
    } catch (err) {
      toastError(err, 'Could not flag selected lines for the client.');
    } finally {
      setFlaggingClient(false);
    }
  };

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

  // Build visible selectable line list (respecting rowFilter & collapsed groups) + per-group line IDs.
  const reclassIndex = useMemo(() => {
    const empty = {
      orderedVisibleLineIds: [] as string[],
      disabledVisibleLineIds: new Set<string>(),
      visibleIndexByLineId: new Map<string, number>(),
      rowByLineId: new Map<string, StdRow>(),
      groupEligibleLineIds: new Map<string, string[]>(),
    };
    if (!supportsReclassify || !report) return empty;
    const byId = new Map(report.rows.map((r) => [r.id, r]));
    const filtering = rowFilter.trim().length > 0;
    const isCollapsedHidden = (r: StdRow): boolean => {
      if (filtering) return false;
      let p = r.parentId;
      const seen = new Set<string>();
      while (p && !seen.has(p)) {
        seen.add(p);
        if (collapsed.has(p)) return true;
        p = byId.get(p)?.parentId ?? null;
      }
      return false;
    };
    const orderedVisibleLineIds: string[] = [];
    const disabledVisibleLineIds = new Set<string>();
    const visibleIndexByLineId = new Map<string, number>();
    const rowByLineId = new Map<string, StdRow>();
    const groupEligibleLineIds = new Map<string, string[]>();

    for (const r of report.rows) {
      if (r.kind !== 'data' || !r.reclassify) continue;
      const meta = r.reclassify;
      rowByLineId.set(meta.lineId, r);
      const matchesFilter = !filtering || matchesReportRowFilter(r, rowFilter);
      if (!matchesFilter) continue;
      const eligible = meta.canAccount || meta.canClass;

      // Map eligible child lines to their ancestor section/group header(s) for "Select all in account".
      if (eligible) {
        let p = r.parentId;
        const seen = new Set<string>();
        while (p && !seen.has(p)) {
          seen.add(p);
          const list = groupEligibleLineIds.get(p) ?? [];
          list.push(meta.lineId);
          groupEligibleLineIds.set(p, list);
          p = byId.get(p)?.parentId ?? null;
        }
      }

      if (!isCollapsedHidden(r)) {
        visibleIndexByLineId.set(meta.lineId, orderedVisibleLineIds.length);
        orderedVisibleLineIds.push(meta.lineId);
        if (!eligible) disabledVisibleLineIds.add(meta.lineId);
      }
    }
    return {
      orderedVisibleLineIds,
      disabledVisibleLineIds,
      visibleIndexByLineId,
      rowByLineId,
      groupEligibleLineIds,
    };
  }, [supportsReclassify, report, rowFilter, collapsed]);

  const reclassSelection = useRangeSelection(reclassIndex.orderedVisibleLineIds, {
    disabledIds: reclassIndex.disabledVisibleLineIds,
  });

  // Ordered unique journal entry IDs currently visible in the report (for TransactionDrawer Prev/Next stepping).
  const visibleEntryIds = useMemo(
    () =>
      report
        ? collectVisibleReportEntryIds(report.rows, {
            filterQuery: rowFilter,
            rowPredicate: tickmarkRowPredicate,
            collapsed,
          })
        : [],
    [report, rowFilter, tickmarkRowPredicate, collapsed],
  );

  const selectedReclassLines = useMemo<ReclassifyBarLine[]>(() => {
    const out: ReclassifyBarLine[] = [];
    for (const lineId of reclassSelection.selected) {
      const r = reclassIndex.rowByLineId.get(lineId);
      const meta = r?.reclassify;
      if (!meta) continue;
      out.push({
        lineId: meta.lineId,
        accountId: meta.accountId,
        debit: meta.debit ?? null,
        credit: meta.credit ?? null,
        canAccount: meta.canAccount,
        canClass: meta.canClass,
      });
    }
    return out;
  }, [reclassSelection.selected, reclassIndex.rowByLineId]);

  const selectedSourceInfo = useMemo(() => {
    const acctIds = new Set<string>();
    let label: string | null = null;
    let allControl = selectedReclassLines.length > 0;
    let hasClass = false;
    for (const l of selectedReclassLines) {
      const meta = reclassIndex.rowByLineId.get(l.lineId)?.reclassify;
      if (l.accountId) acctIds.add(l.accountId);
      if (meta?.accountLabel) label = meta.accountLabel;
      if (!meta?.isControl) allControl = false;
      if (meta?.classId) hasClass = true;
    }
    const singleAccountId = acctIds.size === 1 ? [...acctIds][0] : null;
    return {
      sourceAccountId: singleAccountId,
      sourceAccountLabel: singleAccountId ? label : null,
      isControlSource: allControl,
      hasClass,
    };
  }, [selectedReclassLines, reclassIndex.rowByLineId]);

  // A memorized report opens as it was saved: its hidden columns, collapsed rows and custom header.
  const restoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!memorized || !report || restoredFor.current === memorized.id) return;
    restoredFor.current = memorized.id;
    const d = memorized.config.display;
    if (Array.isArray(d?.hiddenColumns)) setHidden(new Set(d.hiddenColumns.filter((x): x is string => typeof x === 'string')));
    if (d?.collapsed === true) collapseAll();
    setHeader({ title: typeof d?.title === 'string' ? d.title : '', subtitle: typeof d?.subtitle === 'string' ? d.subtitle : '' });
  }, [memorized, report, collapseAll]);

  // Re-read params when the URL changes (QuickZoom Back / Forward).
  const searchKey = search?.toString() ?? '';
  // The report's own options (the summary's "compare with" choice and ?back= do not re-run the report).
  const optionsKey = (() => {
    const q = new URLSearchParams(searchKey);
    q.delete('summaryVs');
    q.delete('back');
    return q.toString();
  })();
  useEffect(() => {
    setParams({ ...(entry?.defaults ?? {}), ...paramsFromSearch(search) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey, reportKey]);

  // reportexplain: the options the report runs with (drill-downs and the summary reuse them).
  const ranParams = useMemo(() => {
    const p: Params = { ...(entry?.defaults ?? {}), ...paramsFromSearch(search) };
    if (fixedBasis) p.basis = fixedBasis;
    return p;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey, reportKey, fixedBasis]);
  const backHref = `${pathname}${searchKey ? `?${searchKey}` : ''}`;
  const summaryVs = search?.get('summaryVs') === 'prior_year' ? 'prior_year' : 'prior_period';

  // Full view-state persistence: scroll, collapsed rows, hidden columns, AND the opened row.
  const { save: saveViewState } = useReportViewState({
    viewKey: backHref,
    ready: !loading && !!report,
    collapsed,
    setCollapsed,
    hiddenColumns: hidden,
    setHiddenColumns: setHidden,
    rootRef: mainRef,
  });

  // Load filter options lazily when active filter chips need human-readable entity/account labels.
  const hasEntityFilters = useMemo(
    () => Object.keys(ranParams).some((k) => !NON_FILTER_KEYS.has(k)),
    [ranParams],
  );
  useEffect(() => {
    if (!hasEntityFilters || filterOpts) return;
    loadFilterOptions()
      .then(setFilterOpts)
      .catch(() => undefined);
  }, [hasEntityFilters, filterOpts]);

  const activeChips = useMemo(() => describeActiveFilters(ranParams, filterOpts), [ranParams, filterOpts]);
  const activeAdvancedCount = useMemo(() => countActiveAdvancedFilters(params), [params]);
  const filtersDirty = useMemo(() => !loading && !!report && paramsDiffer(params, runParams), [loading, report, params, runParams]);

  // Real window title & Open Windows label + Recent Reports history.
  const baseTitle = memorized?.name ?? entry?.title ?? 'Report';
  const displayTitle = header.title.trim() || baseTitle;
  const displaySubtitle = header.subtitle.trim() || report?.subtitle;
  useReportWindowTitle(displayTitle);
  useEffect(() => {
    if (!entry || !pathname) return;
    recordRecentReport({ key: reportKey, title: memorized?.name ?? entry.title, href: pathname });
  }, [entry, reportKey, pathname, memorized?.name]);

  // Keyboard ergonomics:
  //  - Ctrl+M: Memorize the current report.
  //  - `/`: focus instant "Filter visible rows…" search box (when not typing in a field).
  //  - Layered Escape: open switcher -> open inline panel -> commenting mode -> row filter -> ?back= -> clear row highlight.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === MEMORIZE_SHORTCUT) {
        if (!report || memoOpen || e.repeat) return;
        e.preventDefault();
        setMemoOpen(true);
        return;
      }
      const target = e.target as HTMLElement | null;
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isEditableTarget(target) && !document.querySelector('[role="dialog"]')) {
        if (rowSearchRef.current) {
          e.preventDefault();
          rowSearchRef.current.focus();
          rowSearchRef.current.select();
        }
        return;
      }
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        if (memoOpen || saveCommentsOpen || commentEdit.adding || commentEdit.editing !== null || document.querySelector('[role="dialog"]')) return;
        if (switcherOpen) {
          e.preventDefault();
          e.stopPropagation();
          setSwitcherOpen(false);
          return;
        }
        if (panel !== 'none') {
          e.preventDefault();
          e.stopPropagation();
          setPanel('none');
          return;
        }
        if (commenting) {
          e.preventDefault();
          e.stopPropagation();
          setCommenting(false);
          return;
        }
        if (reclassifyMode) {
          e.preventDefault();
          e.stopPropagation();
          setReclassifyMode(false);
          reclassSelection.clear();
          return;
        }
        if (rowFilter) {
          e.preventDefault();
          e.stopPropagation();
          setRowFilter('');
          return;
        }
        if (isEditableTarget(target)) return;
        if (returnBackHref) {
          e.preventDefault();
          e.stopPropagation();
          router.push(returnBackHref);
          return;
        }
        const list = mainRef.current?.querySelector<HTMLElement>('[data-list]');
        if (list && activeListRow(list)) {
          e.preventDefault();
          e.stopPropagation();
          setActiveListRow(list, null, false);
        }
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [report, memoOpen, saveCommentsOpen, commentEdit.adding, commentEdit.editing, switcherOpen, panel, commenting, reclassifyMode, reclassSelection, rowFilter, returnBackHref, router]);

  const run = useCallback(async (p: Params, opts?: { silent?: boolean }) => {
    if (fixedBasis) p = { ...p, basis: fixedBasis };
    clearExplainCache();
    const silent = Boolean(opts?.silent);
    if (!silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const qs = new URLSearchParams(p).toString();
      const r = await api.get<StdReport>(`/api/reports/std/${reportKey}${qs ? `?${qs}` : ''}`);
      setReport(r);
      setRunParams(p);
      setError(null);
    } catch (err) {
      if (!silent) {
        const msg = err instanceof ApiError ? err.message : 'The report could not be run.';
        setError(msg);
        setReport(null);
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [reportKey, fixedBasis]);

  /** Refresh the report in place after reclassification / undo while keeping scroll position, collapsed groups, and docked TransactionDrawer mounted. */
  const refreshInPlace = useCallback(async () => {
    const scrollBox = mainRef.current?.querySelector<HTMLElement>('[data-report-scroll]') ?? null;
    const prevBoxTop = scrollBox?.scrollTop ?? 0;
    const prevWinY = typeof window !== 'undefined' ? window.scrollY : 0;
    await run(runParams, { silent: true });
    if (typeof window !== 'undefined') {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const box = mainRef.current?.querySelector<HTMLElement>('[data-report-scroll]');
          if (box) box.scrollTop = prevBoxTop;
          window.scrollTo(0, prevWinY);
        });
      });
    }
  }, [run, runParams]);

  // Cross-window live sync (BroadcastChannel + localStorage 'bka:dataChangedAt' fallback): mutations
  // in a docked drawer, torn-off window, or another tab refresh the active report in-place while preserving scroll.
  useEffect(() => {
    return subscribeCrossWindowDataChange(() => {
      void refreshInPlace();
    });
  }, [refreshInPlace]);

  useEffect(() => {
    // Comments point at amounts of the report on screen: other options = another report.
    setComments([]);
    setCommenting(false);
    setQuickRow(null);
    reclassSelection.clear();
    if (!supportsReclassify) setReclassifyMode(false);
    run({ ...(entry?.defaults ?? {}), ...paramsFromSearch(search) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [optionsKey, reportKey]);

  useEffect(() => {
    if (!memorizedId) return;
    api
      .get<{ reports: MemorizedRow[] }>('/api/memorized-reports?withGroups=1')
      .then((d) => setMemorized(d.reports.find((r) => r.id === memorizedId) ?? null))
      .catch(() => setMemorized(null));
  }, [memorizedId]);

  const applyParams = (p: Params) => {
    const qs = new URLSearchParams(p);
    if (memorizedId) qs.set('mem', memorizedId);
    if (search?.get('summaryVs')) qs.set('summaryVs', search.get('summaryVs')!);
    if (returnBackHref) qs.set('back', returnBackHref);
    const s = qs.toString();
    const target = `${pathname}${s ? `?${s}` : ''}`;
    if (target === `${pathname}${searchKey ? `?${searchKey}` : ''}`) run(p);
    else router.push(target);
  };

  const removeFilter = (key: string) => {
    const next = { ...ranParams };
    delete next[key];
    if (key === 'sortBy') delete next.sortDir;
    setParams(next);
    applyParams(next);
  };

  const clearAllFilters = () => {
    const next: Params = {};
    for (const k of NON_FILTER_KEYS) {
      if (ranParams[k]) next[k] = ranParams[k];
    }
    setParams(next);
    applyParams(next);
  };

  const table: ExportTable | null = useMemo(() => {
    if (!report) return null;
    // The report as it is on screen: its hidden columns left out and its collapsed rows folded.
    const shown = collapseReportRows({ ...report, columns: report.columns.filter((c, i) => i === 0 || !hidden.has(c.key)) }, collapsed);
    const t = reportToTable(shown);
    return {
      filename: reportKey,
      title: memorized?.config.display?.title || memorized?.name || report.title,
      subtitle: report.subtitle,
      columns: t.columns,
      rows: t.rows,
      // A PDF prints the amounts in the Fonts & Numbers format; CSV and Excel keep plain amounts.
      pdfRows: formattedTableRows(shown, format),
      notes: report.notes,
    };
  }, [report, hidden, collapsed, format, reportKey, memorized]);

  const effectiveParamsForCarry = useMemo(
    () => (entry?.basis && !ranParams.basis && report?.basis ? { ...ranParams, basis: report.basis } : ranParams),
    [entry?.basis, ranParams, report?.basis],
  );

  const isComparativePlReport = useMemo(() => {
    if (reportKey === 'profit-loss-prev-year' || reportKey === 'pl-comparative') return true;
    if (reportKey === 'profit-loss' || reportKey === 'profit-loss-by-month' || reportKey === 'profit-loss-percent') {
      return Boolean(ranParams.compare && ranParams.compare !== 'none');
    }
    return false;
  }, [reportKey, ranParams.compare]);

  const handleVarianceCellClick = useCallback(
    (row: StdRow, col: { key: string; header: string }) => {
      if (!report) return;
      const labelCol = report.columns[0]?.key ?? 'label';
      const rowLabel = String(row.cells[labelCol] ?? row.collapsedCells?.[labelCol] ?? '').trim() || 'Line';
      const acctMatch = ROW_ACCT_UUID_RE.exec(row.id);
      setVarianceReq({
        report: reportKey,
        rowId: row.id,
        accountId: acctMatch && row.kind === 'data' ? acctMatch[1] : undefined,
        rowLabel,
        column: col.key,
        columns: ranParams.columns,
        compare: ranParams.compare || (reportKey === 'profit-loss-prev-year' ? 'prev_year' : undefined),
        dates: ranParams.dates,
        from: ranParams.from || report.range?.from,
        to: ranParams.to || report.range?.to,
        basis: ranParams.basis || report.basis,
        classId: ranParams.classId,
      });
    },
    [report, reportKey, ranParams],
  );

  const togglePinRow = useCallback(
    (row: StdRow) => {
      if (!report) return;
      const colKey = primaryMoneyColumn(report);
      if (!colKey) return;
      const labelCol = report.columns[0]?.key ?? 'label';
      const rowLabel = String(row.cells[labelCol] ?? row.collapsedCells?.[labelCol] ?? '').trim() || report.title;
      const rawVal = row.cells[colKey] ?? row.collapsedCells?.[colKey];
      const valStr = rawVal !== null && rawVal !== undefined && rawVal !== '' ? String(rawVal) : null;
      const watchId = makePinnedWatchId({
        companyId: me?.companyId,
        reportKey,
        rowId: row.id,
        columnKey: colKey,
        params: effectiveParamsForCarry,
      });
      if (pinnedIds.has(watchId)) {
        const next = unpinReportWatcher(watchId, me?.companyId);
        setPinnedIds(new Set(next.map((w) => w.id)));
        toast(`Unpinned “${rowLabel}” from Watch Strip.`, 'info');
      } else {
        const res = pinReportWatcher({
          companyId: me?.companyId,
          label: rowLabel,
          reportKey,
          reportTitle: displayTitle,
          rowId: row.id,
          rowLabel,
          columnKey: colKey,
          params: effectiveParamsForCarry,
          lastValue: valStr,
          href: backHref,
        });
        setPinnedIds(new Set(res.items.map((w) => w.id)));
        toast(
          res.evicted
            ? `Pinned “${rowLabel}” (replaced oldest watcher “${res.evicted.label}”).`
            : `Pinned “${rowLabel}” to Watch Strip.`,
          'success',
        );
      }
    },
    [report, me?.companyId, reportKey, effectiveParamsForCarry, pinnedIds, displayTitle, backHref],
  );

  if (!entry) {
    return (
      <main className="min-h-screen p-8">
        <PageHeader title="Report not found" icon={BarChart2} />
        <Link href="/reports" className="text-electric hover:underline">
          Back to the Report Center
        </Link>
      </main>
    );
  }

  const siblings = relatedReports(reportKey);
  const actions = REPORT_ACTIONS[reportKey] ?? [];

  return (
    <main ref={mainRef} className="min-h-screen bg-offwhite p-8 font-sans">
      {/* Breadcrumb + inline Switch Report quick-jump */}
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs text-navy/55 print-hidden">
        <nav aria-label="Report breadcrumb" className="flex items-center gap-1 min-w-0">
          <Link href="/reports" className="font-medium text-electric hover:underline">
            Reports
          </Link>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-navy/35" aria-hidden="true" />
          <span className="truncate">{entry.group}</span>
        </nav>
        <ReportQuickSwitcher
          open={switcherOpen}
          onOpenChange={setSwitcherOpen}
          currentKey={reportKey}
          carryParams={effectiveParamsForCarry}
        />
      </div>

      <PageHeader
        title={displayTitle}
        icon={BarChart2}
        action={displaySubtitle ? <span className="text-sm text-navy/60">{displaySubtitle}</span> : undefined}
      />
      <p className="text-sm text-navy/60 -mt-4 mb-3 print-hidden">{entry.description}</p>

      {(siblings.length > 0 || actions.length > 0) && (
        <nav aria-label="Related reports" className="mb-4 flex flex-wrap items-center gap-1.5 text-xs print-hidden">
          {siblings.length > 0 && (
            <>
              <span className="text-navy/50 mr-1 font-medium">Switch view:</span>
              {siblings.map((r) => (
                <Link
                  key={r.key}
                  href={stdReportHref(r.key, carryCompatibleParams(r.key, effectiveParamsForCarry))}
                  className="rounded-full border border-slate-200 bg-white px-2.5 py-1 font-medium text-navy/80 hover:border-electric/40 hover:bg-electric/5 hover:text-electric transition-colors"
                >
                  {r.title}
                </Link>
              ))}
            </>
          )}
          {actions.length > 0 && (
            <>
              <span className="text-navy/50 ml-2 mr-1 font-medium">Next steps:</span>
              {actions.map((a) => (
                <Link
                  key={a.href}
                  href={actionHrefWithParams(a.href, ranParams, report?.range)}
                  className="rounded-full border border-electric/30 bg-electric/5 px-2.5 py-1 font-semibold text-electric hover:bg-electric/10 transition-colors"
                >
                  {a.label}
                </Link>
              ))}
            </>
          )}
        </nav>
      )}

      <ReportToolbar
        table={table}
        disabled={loading}
        reportKey={reportKey}
        header={header}
        onHeaderChange={setHeader}
        suppressHeaderBanner
        basisNav={basisNav}
        basis={
          !basisNav && !fixedBasis && entry.basis
            ? {
                // With no basis chosen the server uses the Reports preference; show what ran.
                value: (params.basis ?? report?.basis) === 'cash' ? 'cash' : 'accrual',
                onChange: (b) => {
                  // Always explicit, so a memorized report keeps the basis it was saved with.
                  const next: Params = { ...params, basis: b };
                  setParams(next);
                  applyParams(next);
                },
              }
            : undefined
        }
        columnPicker={report?.columns.slice(1).map((c) => ({ key: c.key, label: c.header || c.key, visible: !hidden.has(c.key) }))}
        onToggleColumn={(key) =>
          setHidden((prev) => {
            const next = new Set(prev);
            if (next.has(key)) next.delete(key);
            else next.add(key);
            return next;
          })
        }
        onShowAllColumns={() => setHidden(new Set())}
      />

      <Card className="p-4 mb-4 print-hidden">
        <form
          data-filter-form=""
          onSubmit={(e) => {
            e.preventDefault();
            applyParams(params);
          }}
        >
          <ReportFilters
            controls={entry.controls}
            params={params}
            defaults={entry.defaults}
            onChange={setParams}
            onApply={(next) => {
              setParams(next);
              applyParams(next);
            }}
            showAdvanced={panel === 'filters'}
          />
          <div className="flex items-center gap-2 flex-wrap mt-3">
            <Button type="submit" size="sm" className={filtersDirty ? 'ring-2 ring-amber-400/70' : undefined}>
              {filtersDirty && <span aria-hidden="true" className="h-2 w-2 rounded-full bg-amber-300 animate-pulse" />}
              Run Report
            </Button>
            {hasAdvancedFilters(entry.controls) && (
              <Button type="button" variant="secondary" size="sm" onClick={() => setPanel(panel === 'filters' ? 'none' : 'filters')} aria-expanded={panel === 'filters'}>
                <Filter className="h-4 w-4" />
                {panel === 'filters' ? 'Hide filters' : 'More filters'}
                {activeAdvancedCount > 0 && (
                  <span className="ml-0.5 rounded-full bg-electric/15 px-1.5 text-[11px] font-semibold text-electric tabular-nums">
                    {activeAdvancedCount}
                  </span>
                )}
              </Button>
            )}
            {collapsible.length > 0 && (
              <Button type="button" variant="secondary" size="sm" onClick={allCollapsed ? expandAll : collapseAll}>
                {allCollapsed ? <ChevronsUpDown className="h-4 w-4" /> : <ChevronsDownUp className="h-4 w-4" />}
                {allCollapsed ? 'Expand rows' : 'Collapse rows'}
              </Button>
            )}
            <Button type="button" variant="secondary" size="sm" onClick={() => setPanel(panel === 'format' ? 'none' : 'format')} aria-expanded={panel === 'format'}>
              <Type className="h-4 w-4" />
              Fonts &amp; numbers
            </Button>
            <Button type="button" variant="secondary" size="sm" onClick={() => setMemoOpen(true)} disabled={!report} title="Memorize this report (Ctrl+M)">
              <Bookmark className="h-4 w-4" />
              Memorize
            </Button>
            <Button
              type="button"
              variant={commenting ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => {
                const next = !commenting;
                setCommenting(next);
                if (next && reclassifyMode) {
                  setReclassifyMode(false);
                  reclassSelection.clear();
                }
              }}
              disabled={!report}
              aria-pressed={commenting}
            >
              <MessageSquare className="h-4 w-4" />
              {commenting ? 'Done commenting' : 'Comment on report'}
            </Button>
            {canReclassify && (
              <Button
                type="button"
                variant={reclassifyMode ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => {
                  const next = !reclassifyMode;
                  setReclassifyMode(next);
                  if (next) {
                    setCommenting(false);
                    void ensureReclassMeta();
                  } else {
                    reclassSelection.clear();
                  }
                }}
                disabled={!report}
                aria-pressed={reclassifyMode}
                title="Select lines directly in this report to bulk-reclassify accounts or classes"
              >
                <ArrowLeftRight className="h-4 w-4" />
                {reclassifyMode ? 'Done reclassifying' : 'Reclassify'}
              </Button>
            )}
            <Link href="/reports/memorized" className="text-sm text-electric hover:underline ml-1">
              Memorized reports
            </Link>
            <Link href="/reports/commented" className="text-sm text-electric hover:underline ml-1">
              Commented reports
            </Link>
            <div className="relative ml-auto min-w-[11rem] max-w-[16rem] flex-1 sm:flex-initial">
              <Search className="h-3.5 w-3.5 text-navy/40 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" aria-hidden="true" />
              <input
                ref={rowSearchRef}
                type="search"
                aria-label="Filter visible rows"
                placeholder="Filter rows… (/)"
                value={rowFilter}
                onChange={(e) => setRowFilter(e.target.value)}
                className="w-full rounded-lg border border-slate-200 bg-white pl-8 pr-7 py-1.5 text-xs text-navy placeholder:text-navy/40 outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
              />
              {rowFilter && (
                <button
                  type="button"
                  aria-label="Clear row filter"
                  onClick={() => setRowFilter('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-navy/40 hover:text-navy"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {/* Active filter chips with 1-click removal */}
          {activeChips.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2.5 text-xs" role="region" aria-label="Active filters">
              <span className="text-navy/50 font-medium">Filtered by:</span>
              {activeChips.map((chip) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 rounded-full bg-electric/10 px-2.5 py-0.5 font-medium text-navy"
                >
                  <span className="text-navy/60">{chip.label}:</span> {chip.value}
                  <button
                    type="button"
                    onClick={() => removeFilter(chip.key)}
                    aria-label={`Remove ${chip.label} filter`}
                    className="ml-0.5 rounded-full p-0.5 text-navy/50 hover:bg-electric/20 hover:text-navy"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
              <button
                type="button"
                onClick={clearAllFilters}
                className="ml-1 font-semibold text-electric hover:underline"
              >
                Clear filters
              </button>
            </div>
          )}
        </form>
        {panel === 'format' && (
          <div className="mt-3" data-filter-form="">
            <NumberFormatPanel format={format} onChange={setFormat} />
            <p className="mt-2 text-xs text-navy/50" data-number-format-exports>
              The printed page and PDF files show amounts this way. CSV and Excel files keep plain amounts, so a spreadsheet can add them up.
            </p>
          </div>
        )}
      </Card>

      {report && <ReportWhyChanged reportKey={reportKey} params={runParams} basis={report.basis} range={report.range} backHref={backHref} />}
      {isSummaryReport(reportKey) && !error && (
        <ReportSummaryBar
          reportKey={reportKey}
          params={ranParams}
          vs={summaryVs}
          onVsChange={(v) => {
            const qs = new URLSearchParams(search?.toString() ?? '');
            if (v === 'prior_year') qs.set('summaryVs', v);
            else qs.delete('summaryVs');
            const s = qs.toString();
            router.replace(`${pathname}${s ? `?${s}` : ''}`, { scroll: false });
          }}
        />
      )}

      {(commenting || comments.length > 0) && report && (
        <div role="status" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-electric/30 bg-electric/5 p-3 text-sm text-navy print-hidden">
          <span className="flex-1 min-w-[16rem]">
            {commenting
              ? 'Click (or tab to and press Enter on) an amount to comment on it. Press Esc when done. Save the report with its comments to print, export or share it later exactly as it is now.'
              : `${comments.length} comment${comments.length === 1 ? '' : 's'} not saved yet.`}
          </span>
          <Button size="sm" onClick={() => setSaveCommentsOpen(true)} disabled={!comments.length}>
            Save commented report
          </Button>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setComments([]);
              setCommenting(false);
            }}
          >
            Discard comments
          </Button>
        </div>
      )}

      {reclassifyMode && report && (
        (() => {
          const isCashBasis =
            (ranParams.basis ?? report.basis) === 'cash' ||
            report.rows.some((r) => r.reclassify?.lineId.startsWith('cash:'));
          return (
            <div
              role="status"
              className={`mb-4 flex flex-wrap items-center gap-3 rounded-lg border p-3 text-sm print-hidden ${
                isCashBasis
                  ? 'border-amber-300 bg-amber-50 text-amber-950'
                  : 'border-electric/30 bg-electric/5 text-navy'
              }`}
            >
              <span className="flex-1 min-w-[16rem]">
                {isCashBasis
                  ? 'Cash-basis lines are calculated from payment allocations and cannot be reclassified directly. Switch to Accrual basis to reclassify posted lines.'
                  : 'Check lines below (Shift+Click for ranges, or check an account header to select every eligible line in that account), then pick a destination account or class in the bar at the bottom. Press Esc when done.'}
              </span>
              {isCashBasis && !fixedBasis && (
                <Button
                  size="sm"
                  onClick={() => {
                    const next: Params = { ...params, basis: 'accrual' };
                    setParams(next);
                    applyParams(next);
                  }}
                >
                  Switch to Accrual basis
                </Button>
              )}
              {canEditTickmarks && !isCashBasis && selectedReclassLines.length > 0 && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => setFlagClientOpen(true)}
                  title="Flag all selected lines with Needs Client ? for your Client Questions packet"
                >
                  <HelpCircle className="h-3.5 w-3.5 text-amber-600" aria-hidden="true" />
                  Flag {selectedReclassLines.length} for Client ?
                </Button>
              )}
              <Link
                href={actionHrefWithParams('/accountant/reclassify', ranParams, report.range)}
                className="text-xs font-semibold text-electric hover:underline"
              >
                Open full Batch Reclassify…
              </Link>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setReclassifyMode(false);
                  reclassSelection.clear();
                }}
              >
                Done
              </Button>
            </div>
          );
        })()
      )}

      {supportsTickmarks && canViewTickmarks && report && tickmarkStats.total > 0 && (
        <div
          role="region"
          aria-label="Review tickmark filter"
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs print-hidden"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="font-semibold text-navy/60 mr-1">Review filter:</span>
            {(
              [
                ['all', `All (${tickmarkStats.total})`],
                ['unreviewed', `Unreviewed (${tickmarkStats.unreviewed})`],
                ['needs_client', `Needs Client ? (${tickmarkStats.needsClient})`],
                ['reviewed', `Reviewed (${tickmarkStats.reviewed})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setTickmarkFilter(k)}
                aria-pressed={tickmarkFilter === k}
                className={`rounded-full px-2.5 py-0.5 font-semibold transition-colors ${
                  tickmarkFilter === k
                    ? k === 'needs_client'
                      ? 'bg-amber-500 text-white'
                      : 'bg-electric text-white'
                    : 'bg-slate-100 text-navy/75 hover:bg-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <Link
            href="/accountant/client-questions"
            className="inline-flex items-center gap-1 font-semibold text-electric hover:underline"
          >
            <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
            Ask the Client{tickmarkStats.needsClient > 0 ? ` (${tickmarkStats.needsClient})` : ''}
          </Link>
        </div>
      )}

      {report?.balanced === false && (
        <div role="alert" className="mb-4 rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          This report is out of balance. Open Data Integrity to find the problem entry.
        </div>
      )}

      <Card className="p-0 overflow-hidden">
        {loading && (
          <div className="flex items-center justify-center gap-2 py-16 text-navy/50 text-sm">
            <Spinner className="text-electric" />
            Running report…
          </div>
        )}
        {!loading && error && (
          <div className="flex flex-col items-center justify-center py-16 gap-4">
            <p className="text-red-600 text-sm">{error}</p>
            <Button variant="secondary" size="sm" onClick={() => run(params)}>
              Try again
            </Button>
          </div>
        )}
        {!loading && !error && report && (
          <StdReportTable
            report={report}
            format={format}
            collapsed={collapsed}
            onToggle={toggle}
            hiddenColumns={hidden}
            filterQuery={rowFilter}
            rowPredicate={tickmarkRowPredicate}
            onVarianceClick={isComparativePlReport ? handleVarianceCellClick : undefined}
            explain={{ reportKey, params: ranParams, backHref, onNavigate: saveViewState }}
            onRefresh={() => void refreshInPlace()}
            marks={marks}
            onComment={commenting ? commentEdit.startAdd : undefined}
            renderHeaderStart={
              reclassifyMode && canReclassify
                ? () => (
                    <IndeterminateCheckbox
                      checked={reclassSelection.allSelected}
                      indeterminate={reclassSelection.someSelected}
                      disabled={
                        reclassIndex.orderedVisibleLineIds.length ===
                        reclassIndex.disabledVisibleLineIds.size
                      }
                      ariaLabel="Select all eligible visible lines"
                      onChange={() => reclassSelection.toggleAll()}
                    />
                  )
                : undefined
            }
            renderRowStart={
              reclassifyMode && canReclassify
                ? (r) => {
                    if (r.kind === 'section') {
                      const ids = reclassIndex.groupEligibleLineIds.get(r.id);
                      if (!ids || ids.length === 0) return null;
                      const selCount = ids.filter((id) => reclassSelection.has(id)).length;
                      const allInGroup = selCount === ids.length;
                      const someInGroup = selCount > 0 && !allInGroup;
                      return (
                        <IndeterminateCheckbox
                          checked={allInGroup}
                          indeterminate={someInGroup}
                          ariaLabel={`Select all eligible lines in ${String(r.cells[report.columns[0]?.key ?? 'label'] ?? 'account')}`}
                          title={`Select all ${ids.length} eligible line${ids.length === 1 ? '' : 's'} in this group`}
                          onChange={() => {
                            reclassSelection.setSelected((prev) => {
                              const next = new Set(prev);
                              if (allInGroup) {
                                for (const id of ids) next.delete(id);
                              } else {
                                for (const id of ids) next.add(id);
                              }
                              return next;
                            });
                          }}
                        />
                      );
                    }
                    if (r.kind !== 'data' || !r.reclassify) return null;
                    const meta = r.reclassify;
                    const eligible = meta.canAccount || meta.canClass;
                    if (!eligible) {
                      return (
                        <span
                          className="inline-flex items-center justify-center text-navy/30"
                          title={meta.blockReason || meta.classBlockReason || 'This line cannot be reclassified'}
                          aria-label={meta.blockReason || 'Cannot reclassify'}
                        >
                          <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                        </span>
                      );
                    }
                    const idx = reclassIndex.visibleIndexByLineId.get(meta.lineId) ?? -1;
                    return (
                      <input
                        type="checkbox"
                        checked={reclassSelection.has(meta.lineId)}
                        onChange={() => undefined}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (idx >= 0) reclassSelection.toggle(idx, meta.lineId, e.shiftKey);
                        }}
                        aria-label={`Select line ${String(r.cells.type ?? '')} ${String(r.cells.num ?? '')} ${String(r.cells.name ?? '')}`.trim()}
                        title={
                          !meta.canAccount && meta.blockReason
                            ? `${meta.blockReason} (class-only)`
                            : 'Select line (Shift+Click for range)'
                        }
                        className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle"
                      />
                    );
                  }
                : undefined
            }
            renderRowActions={
              !commenting
                ? (r) => {
                    const items: React.ReactNode[] = [];

                    // Pin summary / total / grand rows to the live KPI Watch Strip (Pillar 2C).
                    if (r.kind === 'total' || r.kind === 'grand' || r.kind === 'subtotal') {
                      const colKey = primaryMoneyColumn(report);
                      const rawVal = colKey ? (r.cells[colKey] ?? r.collapsedCells?.[colKey]) : null;
                      if (colKey && rawVal !== null && rawVal !== undefined && rawVal !== '') {
                        const labelCol = report.columns[0]?.key ?? 'label';
                        const rowLabel = String(r.cells[labelCol] ?? '').trim() || report.title;
                        const watchId = makePinnedWatchId({
                          companyId: me?.companyId,
                          reportKey,
                          rowId: r.id,
                          columnKey: colKey,
                          params: effectiveParamsForCarry,
                        });
                        const isPinned = pinnedIds.has(watchId);
                        items.push(
                          <button
                            key="pin"
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              togglePinRow(r);
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            title={isPinned ? `Unpin “${rowLabel}” from Watch Strip` : `Pin “${rowLabel}” to Watch Strip`}
                            aria-label={isPinned ? `Unpin ${rowLabel}` : `Pin ${rowLabel} to Watch Strip`}
                            className={`print-hidden rounded p-0.5 transition-opacity ${
                              isPinned
                                ? 'text-electric opacity-100 hover:bg-electric/10'
                                : 'text-navy/40 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-electric hover:bg-electric/10'
                            }`}
                          >
                            <Pin className={`h-3.5 w-3.5 ${isPinned ? 'fill-electric/20' : ''}`} aria-hidden="true" />
                          </button>,
                        );
                      }
                    }

                    // GL / detail report review tickmark badge & popover (Pillar 2A).
                    if (supportsTickmarks && canViewTickmarks && r.kind === 'data') {
                      const target = tickmarkTargetForRow(r);
                      if (target) {
                        const key = `${target.entityType}:${target.entityKey}`;
                        const tm = tickmarksByKey.get(key) ?? null;
                        const summary = [
                          r.cells.type ? String(r.cells.type) : '',
                          r.cells.num ? `#${String(r.cells.num).replace(/^#/, '')}` : '',
                          r.cells.name ? String(r.cells.name) : '',
                        ]
                          .filter(Boolean)
                          .join(' · ');
                        items.push(
                          <TickmarkPopover
                            key="tm"
                            entityType={target.entityType}
                            entityKey={target.entityKey}
                            tickmark={tm}
                            rowSummary={summary || undefined}
                            canEdit={canEditTickmarks}
                            onSaved={(saved) =>
                              setTickmarksByKey((prev) => {
                                const next = new Map(prev);
                                next.set(`${saved.entityType}:${saved.entityKey}`, saved);
                                return next;
                              })
                            }
                            onDeleted={(et, ek) =>
                              setTickmarksByKey((prev) => {
                                const next = new Map(prev);
                                next.delete(`${et}:${ek}`);
                                return next;
                              })
                            }
                          />,
                        );
                      }
                    }

                    // Quick inline reclassify button on GL / Transaction Detail rows.
                    if (canReclassify && r.kind === 'data' && r.reclassify) {
                      const meta = r.reclassify;
                      if (meta.canAccount || meta.canClass) {
                        items.push(
                          <button
                            key="reclass"
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void ensureReclassMeta();
                              setQuickRow(r);
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                            className={`print-hidden rounded p-0.5 text-navy/45 hover:text-electric hover:bg-electric/10 transition-opacity ${
                              reclassifyMode ? 'opacity-75 hover:opacity-100' : 'opacity-0 group-hover:opacity-100 focus:opacity-100'
                            }`}
                            title={
                              meta.canAccount
                                ? 'Quick reclassify this line'
                                : 'Quick reclassify class for this line'
                            }
                            aria-label={`Quick reclassify ${String(r.cells.type ?? 'line')} ${String(r.cells.num ?? '')}`.trim()}
                          >
                            <ArrowLeftRight className="h-3.5 w-3.5" aria-hidden="true" />
                          </button>,
                        );
                      }
                    }

                    return items.length > 0 ? <>{items}</> : null;
                  }
                : undefined
            }
          />
        )}
      </Card>
      {reclassifyMode && canReclassify && report && (
        <div data-filter-form="" className="print-hidden">
          <ReclassifyBar
            selectedLines={selectedReclassLines}
            accounts={reclassAccounts}
            controlAccountIds={reclassControlIds}
            sourceAccountId={selectedSourceInfo.sourceAccountId}
            sourceAccountLabel={selectedSourceInfo.sourceAccountLabel}
            isControlSource={selectedSourceInfo.isControlSource}
            classes={reclassClasses}
            showClassOverride={selectedSourceInfo.hasClass}
            onAccountCreated={(a) =>
              setReclassAccounts((prev) => [
                ...prev,
                { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
              ])
            }
            onSuccess={async () => {
              reclassSelection.clear();
              emitCrossWindowDataChange('report:reclassify');
              await refreshInPlace();
            }}
            onClearSelection={reclassSelection.clear}
            onInspectEntry={setPeekEntryId}
          />
        </div>
      )}
      {report && (
        <CommentList report={report} comments={comments} onEdit={commentEdit.startEdit} onDelete={commentEdit.remove} />
      )}
      {report?.notes?.map((n) => (
        <p key={n} className="text-xs text-navy/50 mt-2">
          {n}
        </p>
      ))}
      <p className="text-xs text-navy/40 mt-2 print-hidden">
        Tip: point at (or tab to) an amount to see what it is made of; click or press Enter to QuickZoom (Shift+Left/Right picks a column on multi-column reports). Press / to filter rows, Ctrl+Y to quick-peek a transaction, or Esc to close panels and step back.
      </p>

      {report && (
        <CommentDialog
          open={!!commentEdit.adding || commentEdit.editing !== null}
          target={
            commentEdit.adding
              ? commentLabel(report, { rowId: commentEdit.adding.row.id, columnKey: commentEdit.adding.column.key })
              : commentEdit.editing !== null && comments[commentEdit.editing]
                ? commentLabel(report, comments[commentEdit.editing])
                : ''
          }
          initialText={commentEdit.editing !== null ? comments[commentEdit.editing]?.text : ''}
          onClose={commentEdit.close}
          onSave={commentEdit.save}
        />
      )}
      <SaveCommentedDialog
        open={saveCommentsOpen}
        onClose={() => setSaveCommentsOpen(false)}
        reportKey={reportKey}
        defaultName={baseTitle}
        params={effectiveParamsForCarry}
        comments={comments}
        onSaved={(id) => {
          setComments([]);
          setCommenting(false);
          router.push(`/reports/commented?id=${id}`);
        }}
      />

      <MemorizeDialog
        open={memoOpen}
        onClose={() => setMemoOpen(false)}
        reportKey={reportKey}
        defaultName={baseTitle}
        existing={memorized}
        config={{
          // The report on screen (ranParams), not the form's unapplied edits; memorized reports keep
          // the basis they ran on (QB saves it with the report), the columns shown and the custom
          // header (a scheduled or batch export prints it too: memorizedReports.ts runMemorizedRow).
          params: effectiveParamsForCarry,
          display: {
            numberFormat: format,
            collapsed: allCollapsed,
            ...(hidden.size ? { hiddenColumns: [...hidden] } : {}),
            ...(header.title.trim() ? { title: header.title.trim().slice(0, 200) } : {}),
            ...(header.subtitle.trim() ? { subtitle: header.subtitle.trim().slice(0, 300) } : {}),
          },
        }}
        onSaved={(row) => {
          setMemorized(row);
          if (!memorizedId) router.replace(`${pathname}?${new URLSearchParams({ ...ranParams, mem: row.id }).toString()}`);
        }}
      />

      <QuickReclassifyLineModal
        row={quickRow}
        accounts={reclassAccounts}
        controlAccountIds={reclassControlIds}
        classes={reclassClasses}
        classOn={classOn}
        onAccountCreated={(a) =>
          setReclassAccounts((prev) => [
            ...prev,
            { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
          ])
        }
        onClose={() => setQuickRow(null)}
        onSaved={async () => {
          setQuickRow(null);
          emitCrossWindowDataChange('report:quick-reclassify');
          await refreshInPlace();
        }}
      />

      <Modal
        open={flagClientOpen}
        onClose={() => setFlagClientOpen(false)}
        title={`Flag ${selectedReclassLines.length} line${selectedReclassLines.length === 1 ? '' : 's'} for Client`}
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <>
            <Button variant="secondary" onClick={() => setFlagClientOpen(false)}>
              Cancel
            </Button>
            <Button loading={flaggingClient} onClick={() => void handleBulkFlagForClient()}>
              <HelpCircle className="h-4 w-4" aria-hidden="true" />
              Flag for Client ?
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-navy/65">
            Every selected line will be stamped <strong>Needs Client ?</strong> and added to your{' '}
            <Link href="/accountant/client-questions" className="text-electric underline">
              Ask the Client
            </Link>{' '}
            packet.
          </p>
          <div>
            <Label htmlFor="bulk-flag-client-question">Question for client (optional)</Label>
            <textarea
              id="bulk-flag-client-question"
              rows={3}
              maxLength={2000}
              value={flagClientQuestion}
              onChange={(e) => setFlagClientQuestion(e.target.value)}
              placeholder="e.g. Please confirm what these charges were for so we can categorize them accurately."
              className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
            />
          </div>
        </div>
      </Modal>

      <VarianceDiffModal
        request={varianceReq}
        backHref={backHref}
        onClose={() => setVarianceReq(null)}
      />

      <TransactionDrawer
        entryId={peekEntryId}
        entryIds={visibleEntryIds}
        onSelectEntry={(id) => setPeekEntryId(id)}
        back={backHref}
        onMutated={() => void refreshInPlace()}
        onClose={() => setPeekEntryId(null)}
      />
    </main>
  );
}

function IndeterminateCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  title,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  title?: string;
  onChange: () => void;
}) {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);
  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
      aria-label={ariaLabel}
      title={title}
      className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle disabled:cursor-not-allowed disabled:opacity-40"
    />
  );
}

/** Single-row inline quick-reclassify modal for GL & Transaction Detail lines. */
function QuickReclassifyLineModal({
  row,
  accounts,
  controlAccountIds,
  classes,
  classOn,
  onAccountCreated,
  onClose,
  onSaved,
}: {
  row: StdRow | null;
  accounts: ReclassifyBarAccount[];
  controlAccountIds: string[];
  classes: ReclassifyBarClass[];
  classOn: boolean;
  onAccountCreated: (a: { id: string; code: string; name: string; type: string; subtype: string; isActive: boolean }) => void;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const meta = row?.reclassify ?? null;
  const [newAccountId, setNewAccountId] = useState('');
  const [classMode, setClassMode] = useState<'keep' | 'clear' | string>('keep');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!row) return;
    setNewAccountId('');
    setClassMode('keep');
  }, [row]);

  const controlSet = useMemo(() => new Set(controlAccountIds), [controlAccountIds]);
  const targetAccounts = useMemo(
    () =>
      accounts.filter(
        (a) => a.isActive !== false && !controlSet.has(a.id) && (!meta?.accountId || a.id !== meta.accountId),
      ),
    [accounts, controlSet, meta?.accountId],
  );
  const accountChoices = useMemo(
    () =>
      targetAccounts.map((a) => ({
        id: a.id,
        label: a.code ? `${a.code} · ${a.name}` : a.name,
        terms: [a.code, a.name].filter(Boolean),
      })),
    [targetAccounts],
  );
  const activeClasses = useMemo(() => classes.filter((c) => c.isActive !== false), [classes]);
  const showClass = Boolean(meta?.canClass && (classOn || meta.classId));
  const canSubmit = Boolean(meta && ((meta.canAccount && newAccountId) || (showClass && classMode !== 'keep')));

  async function save() {
    if (!meta || !canSubmit) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = { lineIds: [meta.lineId], mode: 'all' };
      if (meta.canAccount && newAccountId) body.newAccountId = newAccountId;
      if (showClass && classMode !== 'keep') {
        body.newClassId = classMode === 'clear' ? null : classMode;
      }
      await api.post('/api/accountant/reclassify', body);
      toast('Line reclassified. Press Ctrl+Z to undo.', 'success');
      await onSaved();
    } catch (err) {
      toastError(err, 'Could not reclassify this line.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={Boolean(row && meta)}
      onClose={onClose}
      title="Quick reclassify line"
      confirmChanges={false}
      showReturnLink={false}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={saving} disabled={!canSubmit} onClick={() => void save()}>
            Save reclassification
          </Button>
        </>
      }
    >
      {row && meta && (
        <div className="space-y-4">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-navy/80 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-navy">
              <span>
                {[row.cells.type, row.cells.num ? `#${String(row.cells.num).replace(/^#/, '')}` : '']
                  .filter(Boolean)
                  .join(' ') || 'Transaction'}
                {row.cells.name ? ` · ${String(row.cells.name)}` : ''}
              </span>
              <span className="tabular-nums">
                {meta.debit ? `Dr ${formatCurrency(meta.debit)}` : meta.credit ? `Cr ${formatCurrency(meta.credit)}` : ''}
              </span>
            </div>
            {meta.accountLabel && (
              <div className="text-navy/60">
                Current account: <span className="font-medium text-navy">{meta.accountLabel}</span>
              </div>
            )}
            {row.cells.memo && <div className="text-navy/60 truncate">Memo: {String(row.cells.memo)}</div>}
          </div>

          <div>
            <Label htmlFor="quick-reclass-account">Move account to</Label>
            {meta.canAccount ? (
              <AccountSelect
                id="quick-reclass-account"
                aria-label="Move account to"
                placeholder="Search destination account…"
                value={newAccountId}
                onChange={setNewAccountId}
                choices={accountChoices}
                accounts={accounts}
                onAccountCreated={onAccountCreated}
              />
            ) : (
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-navy/60">
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                {meta.blockReason || 'This line cannot change account; you may still update its class below.'}
              </div>
            )}
          </div>

          {showClass && (
            <div>
              <Label htmlFor="quick-reclass-class">Change class to</Label>
              <Select id="quick-reclass-class" value={classMode} onChange={(e) => setClassMode(e.target.value)}>
                <option value="keep">Keep same class</option>
                <option value="clear">Clear class (No class)</option>
                {classOn &&
                  activeClasses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

/** Compact inline "Switch report…" combobox that carries compatible active dates/basis/class filters. */
function ReportQuickSwitcher({
  open,
  onOpenChange,
  currentKey,
  carryParams,
}: {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  currentKey: string;
  carryParams: Record<string, string>;
}) {
  const router = useRouter();
  const { me } = useMe();
  const prefs = usePreferences();
  const [query, setQuery] = useState('');
  const [keepDates, setKeepDates] = useState(true);
  const [recents, setRecents] = useState<RecentReportItem[]>([]);
  const [activeIdx, setActiveIdx] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const cards = useMemo(() => REPORT_CENTER_SECTIONS.flatMap((s) => s.cards), []);
  const hiddenPaths = useMemo(() => featureHiddenPaths(prefs.company), [prefs.company]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    setRecents(readRecentReports().filter((r) => r.key !== currentKey));
    requestAnimationFrame(() => inputRef.current?.focus());
    const onPointer = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onOpenChange(false);
    };
    document.addEventListener('mousedown', onPointer);
    return () => document.removeEventListener('mousedown', onPointer);
  }, [open, currentKey, onOpenChange]);

  const results = useMemo(() => {
    if (query.trim().length < 2) {
      return recents.map((r) => ({ label: r.title, href: r.href, description: 'Recently viewed', key: r.key }));
    }
    return searchReports(query, {
      cards,
      limit: 8,
      canOpen: (href) => !hiddenPaths.has(href),
      canView: (e) => canDoActivity(me, reportActivity(e), 'view'),
      off: (e) => reportFeatureOff(e, prefs.company),
    }).map((r) => {
      const std = /^\/reports\/std\/([a-z0-9-]+)/.exec(r.href);
      return { ...r, key: std?.[1] };
    });
  }, [query, recents, cards, hiddenPaths, me, prefs.company]);

  const jumpTo = (item: { href: string; key?: string }) => {
    onOpenChange(false);
    if (!keepDates) {
      router.push(item.href);
      return;
    }
    const targetKey = item.key ?? /^\/reports\/std\/([a-z0-9-]+)/.exec(item.href)?.[1];
    if (targetKey && CATALOG_BY_KEY[targetKey]) {
      const carried = carryCompatibleParams(targetKey, carryParams);
      const qs = new URLSearchParams(carried).toString();
      router.push(`${item.href.split('?')[0]}${qs ? `?${qs}` : ''}`);
      return;
    }
    router.push(item.href);
  };

  return (
    <div ref={rootRef} className="relative" data-filter-form="">
      <button
        type="button"
        onClick={() => onOpenChange(!open)}
        aria-expanded={open}
        aria-haspopup="listbox"
        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-semibold text-navy/80 shadow-xs hover:border-electric/40 hover:text-electric transition-colors"
      >
        <ArrowLeftRight className="h-3.5 w-3.5 text-electric" aria-hidden="true" />
        Switch report…
      </button>
      {open && (
        <div className="absolute right-0 mt-1.5 w-80 rounded-xl border border-slate-200 bg-white p-2.5 shadow-xl z-40">
          <div className="relative">
            <Search className="h-3.5 w-3.5 text-navy/40 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
            <input
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActiveIdx(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setActiveIdx((i) => Math.min(results.length - 1, i + 1));
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setActiveIdx((i) => Math.max(0, i - 1));
                } else if (e.key === 'Enter' && results[activeIdx]) {
                  e.preventDefault();
                  jumpTo(results[activeIdx]);
                }
              }}
              placeholder="Type a report name (e.g. GL, BS, Aging)…"
              aria-label="Switch report"
              className="w-full rounded-lg border border-slate-200 bg-white pl-8 pr-2.5 py-1.5 text-xs text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
            />
          </div>
          <label className="mt-2 flex items-center gap-1.5 text-[11px] text-navy/65 cursor-pointer select-none">
            <input type="checkbox" checked={keepDates} onChange={(e) => setKeepDates(e.target.checked)} className="accent-electric" />
            Keep current dates &amp; basis
          </label>
          <div className="mt-2 max-h-64 overflow-y-auto divide-y divide-slate-100" role="listbox" aria-label="Reports">
            {results.length === 0 ? (
              <p className="py-4 text-center text-xs text-navy/45">
                {query.trim().length < 2 ? 'Type at least 2 letters to search all reports.' : `No reports matching “${query.trim()}”.`}
              </p>
            ) : (
              results.map((r, i) => (
                <button
                  key={`${r.href}-${r.label}`}
                  type="button"
                  role="option"
                  aria-selected={i === activeIdx}
                  onMouseEnter={() => setActiveIdx(i)}
                  onClick={() => jumpTo(r)}
                  className={`w-full text-left px-2.5 py-2 rounded-lg transition-colors ${
                    i === activeIdx ? 'bg-electric/10 text-electric' : 'text-navy hover:bg-slate-50'
                  }`}
                >
                  <div className="text-xs font-semibold">{r.label}</div>
                  <div className="text-[11px] text-navy/50 truncate">{r.description}</div>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function MemorizeDialog({
  open,
  onClose,
  reportKey,
  defaultName,
  existing,
  config,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  reportKey: string;
  defaultName: string;
  existing: MemorizedRow | null;
  config: Record<string, unknown>;
  onSaved: (row: MemorizedRow) => void;
}) {
  const [name, setName] = useState(defaultName);
  const [groupId, setGroupId] = useState('');
  const [newGroup, setNewGroup] = useState('');
  const [groups, setGroups] = useState<Group[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setName(existing?.name ?? defaultName);
    setGroupId(existing?.groupId ?? '');
    api
      .get<Group[]>('/api/memorized-reports/groups')
      .then(setGroups)
      .catch(() => setGroups([]));
  }, [open, existing, defaultName]);

  const save = async (mode: 'new' | 'replace') => {
    setBusy(true);
    try {
      let gid: string | null = groupId || null;
      if (groupId === '__new') {
        if (!newGroup.trim()) throw new Error('Type a name for the new group.');
        const g = await api.post<Group>('/api/memorized-reports/groups', { name: newGroup.trim() });
        gid = g.id;
      }
      const row =
        mode === 'replace' && existing
          ? await api.patch<MemorizedRow>(`/api/memorized-reports/${existing.id}`, { name, config, groupId: gid })
          : await api.post<MemorizedRow>('/api/memorized-reports', { name, reportType: reportKey, config, groupId: gid });
      toast(mode === 'replace' ? 'Memorized report updated.' : 'Report memorized.', 'success');
      onSaved(row);
      onClose();
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not memorize the report.', 'danger');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Memorize report"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {existing && (
            <Button variant="secondary" loading={busy} onClick={() => save('replace')}>
              Replace “{existing.name}”
            </Button>
          )}
          <Button loading={busy} onClick={() => save('new')} disabled={!name.trim()}>
            {existing ? 'Save as new' : 'Memorize'}
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/60 mb-3">
        Saves this report with its dates, filters, number format and custom header so you can run it again from Memorized Reports.
        The CSV and Excel files a schedule or Process Multiple Reports makes keep its hidden columns and collapsed rows, with plain amounts a spreadsheet can add up.{' '}
        {memorizeDatesNote(((config as { params?: Params }).params ?? {}) as Params, DATE_CHOICES)}
      </p>
      <div className="space-y-3">
        <div>
          <Label htmlFor="mem-name">Name</Label>
          <Input id="mem-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </div>
        <div>
          <Label htmlFor="mem-group">Save in group</Label>
          <Select id="mem-group" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">(no group)</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
            <option value="__new">New group…</option>
          </Select>
        </div>
        {groupId === '__new' && (
          <div>
            <Label htmlFor="mem-newgroup">New group name</Label>
            <Input id="mem-newgroup" value={newGroup} onChange={(e) => setNewGroup(e.target.value)} />
          </div>
        )}
      </div>
    </Modal>
  );
}

/** Save the report on screen with its comments as a Commented Report. */
function SaveCommentedDialog({
  open,
  onClose,
  reportKey,
  defaultName,
  params,
  comments,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  reportKey: string;
  defaultName: string;
  params: Params;
  comments: ReportComment[];
  onSaved: (id: string) => void;
}) {
  const [name, setName] = useState(defaultName);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setName(defaultName);
  }, [open, defaultName]);
  const save = async () => {
    setBusy(true);
    try {
      const row = await api.post<{ id: string }>('/api/commented-reports', { name: name.trim(), reportType: reportKey, params, comments });
      toast('Commented report saved.', 'success');
      onClose();
      onSaved(row.id);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not save the commented report.', 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Save commented report"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={busy} onClick={save} disabled={!name.trim()}>
            Save
          </Button>
        </>
      }
    >
      <p className="text-sm text-navy/60 mb-3">
        Keeps this report exactly as it is now, with your {comments.length} comment{comments.length === 1 ? '' : 's'}. It will not change when
        the books do — run the report again for up-to-date numbers.
      </p>
      <Label htmlFor="commented-name">Name</Label>
      <Input id="commented-name" value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={255} />
    </Modal>
  );
}
