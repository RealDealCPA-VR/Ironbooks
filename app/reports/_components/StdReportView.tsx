'use client';

/**
 * The standard report viewer: runs any report in lib/reports/catalog.ts through
 * GET /api/reports/std/[key], with
 *  - report settings & filters (ReportFilters) kept in the URL, so a report link is shareable
 *    and the browser Back button returns to the previous QuickZoom level,
 *  - Collapse / Expand rows, Fonts & Numbers (number formats), column show/hide,
 *  - Memorize (save with its settings, into a group; or replace an existing memorized report),
 *  - the shared export toolbar (CSV / Excel / PDF / Print / Email),
 *  - Comment on Report (QB): click amounts to comment on them, then save the report with its
 *    comments as a Commented Report (app/reports/commented; lib/services/commentedReports.ts).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { BarChart2, Bookmark, ChevronsDownUp, ChevronsUpDown, Filter, MessageSquare, Type } from 'lucide-react';
import { Button, Card, Input, Label, Modal, PageHeader, Select, Spinner, toast } from '@/components/ui';
import { MEMORIZE_SHORTCUT } from '@/lib/shortcuts';
import { api, ApiError } from '@/lib/client';
import { CATALOG_BY_KEY, REPORT_ACTIONS, relatedReports } from '@/lib/reports/catalog';
import { collapseReportRows, formattedTableRows, reportToTable, type StdReport } from '@/lib/reports/types';
import ReportToolbar, { type ExportTable, type ReportHeader } from './ReportToolbar';
import StdReportTable, { useCollapse } from './StdReportTable';
import ReportFilters, { DATE_CHOICES, hasAdvancedFilters, type Params } from './ReportFilters';
import { memorizeDatesNote } from '@/lib/reports/dates';
import NumberFormatPanel, { useNumberFormat } from './NumberFormatPanel';
import { ReportWhyChanged } from '@/components/WhyChanged';
import ReportSummaryBar from './ReportSummaryBar';
import { clearExplainCache } from './AmountExplain';
import { isSummaryReport } from '@/lib/reports/drilldown';
import { commentMarks, type ReportComment } from '@/lib/reports/comments';
import { CommentDialog, CommentList, commentLabel, useCommentEditing } from './ReportComments';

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

function paramsFromSearch(sp: URLSearchParams | null): Params {
  const out: Params = {};
  if (!sp) return out;
  for (const k of PARAM_KEYS) {
    const v = sp.get(k);
    if (v) out[k] = v;
  }
  return out;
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
  const memorizedId = search?.get('mem') ?? null;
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

  // QB Ctrl+M: Memorize the current report (with its settings and filters).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === MEMORIZE_SHORTCUT
      ) {
        if (!report || memoOpen || e.repeat) return;
        e.preventDefault();
        setMemoOpen(true);
      }
    }
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [report, memoOpen]);
  // Comment on Report: draft comments on the report on screen (saved as a Commented Report).
  const [commenting, setCommenting] = useState(false);
  const [comments, setComments] = useState<ReportComment[]>([]);
  const [saveCommentsOpen, setSaveCommentsOpen] = useState(false);
  const commentEdit = useCommentEditing(comments, setComments);
  const marks = useMemo(() => commentMarks(comments), [comments]);
  const { collapsed, setCollapsed, toggle, collapsible, allCollapsed, collapseAll, expandAll } = useCollapse(report);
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
  // The report's own options (the summary's "compare with" choice does not re-run the report).
  const optionsKey = (() => {
    const q = new URLSearchParams(searchKey);
    q.delete('summaryVs');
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
  const viewStateKey = `reportView:${backHref}`;
  const summaryVs = search?.get('summaryVs') === 'prior_year' ? 'prior_year' : 'prior_period';
  // Before a QuickZoom drill-down: remember where the reader was, so Back lands on the same row.
  const saveViewState = () => {
    try {
      sessionStorage.setItem(viewStateKey, JSON.stringify({ scrollY: window.scrollY, collapsed: [...collapsed] }));
    } catch {
      /* storage unavailable: Back still restores the report's options from the URL */
    }
  };
  // After coming Back: restore the scroll position and collapsed rows once the report is drawn.
  useEffect(() => {
    if (loading || !report) return;
    let saved: { scrollY?: number; collapsed?: string[] } | null = null;
    try {
      const raw = sessionStorage.getItem(viewStateKey);
      if (raw) {
        sessionStorage.removeItem(viewStateKey);
        saved = JSON.parse(raw);
      }
    } catch {
      saved = null;
    }
    if (!saved) return;
    if (Array.isArray(saved.collapsed)) setCollapsed(new Set(saved.collapsed.filter((x): x is string => typeof x === 'string')));
    const y = typeof saved.scrollY === 'number' ? saved.scrollY : 0;
    requestAnimationFrame(() => window.scrollTo({ top: y }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, report, viewStateKey]);

  const run = useCallback(async (p: Params) => {
    if (fixedBasis) p = { ...p, basis: fixedBasis };
    clearExplainCache();
    setLoading(true);
    setError(null);
    try {
      const qs = new URLSearchParams(p).toString();
      const r = await api.get<StdReport>(`/api/reports/std/${reportKey}${qs ? `?${qs}` : ''}`);
      setReport(r);
      setRunParams(p);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'The report could not be run.';
      setError(msg);
      setReport(null);
    } finally {
      setLoading(false);
    }
  }, [reportKey, fixedBasis]);

  useEffect(() => {
    // Comments point at amounts of the report on screen: other options = another report.
    setComments([]);
    setCommenting(false);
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
    const s = qs.toString();
    const target = `${pathname}${s ? `?${s}` : ''}`;
    if (target === `${pathname}${searchKey ? `?${searchKey}` : ''}`) run(p);
    else router.push(target);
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

  const title = memorized?.name ?? entry.title;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title={title}
        icon={BarChart2}
        action={report?.subtitle ? <span className="text-sm text-navy/60">{report.subtitle}</span> : undefined}
      />
      <p className="text-sm text-navy/60 -mt-4 mb-4 print-hidden">{entry.description}</p>
      {(relatedReports(reportKey).length > 0 || (REPORT_ACTIONS[reportKey] ?? []).length > 0) && (
        <nav aria-label="Related reports" className="-mt-2 mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm print-hidden">
          {relatedReports(reportKey).length > 0 && <span className="text-navy/50">Related:</span>}
          {relatedReports(reportKey).map((r) => (
            <Link key={r.key} href={`/reports/std/${r.key}`} className="text-electric hover:underline">
              {r.title}
            </Link>
          ))}
          {(REPORT_ACTIONS[reportKey] ?? []).length > 0 && <span className="text-navy/50 ml-2">Next steps:</span>}
          {(REPORT_ACTIONS[reportKey] ?? []).map((a) => (
            <Link key={a.href} href={a.href} className="text-electric hover:underline">
              {a.label}
            </Link>
          ))}
        </nav>
      )}

      <ReportToolbar
        table={table}
        disabled={loading}
        reportKey={reportKey}
        header={header}
        onHeaderChange={setHeader}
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
      />

      <Card className="p-4 mb-4 print-hidden">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            applyParams(params);
          }}
        >
          <ReportFilters controls={entry.controls} params={params} onChange={setParams} showAdvanced={panel === 'filters'} />
          <div className="flex items-center gap-2 flex-wrap mt-3">
            <Button type="submit" size="sm">
              Run Report
            </Button>
            {hasAdvancedFilters(entry.controls) && (
              <Button type="button" variant="secondary" size="sm" onClick={() => setPanel(panel === 'filters' ? 'none' : 'filters')} aria-expanded={panel === 'filters'}>
                <Filter className="h-4 w-4" />
                {panel === 'filters' ? 'Hide filters' : 'More filters'}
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
              onClick={() => setCommenting(!commenting)}
              disabled={!report}
              aria-pressed={commenting}
            >
              <MessageSquare className="h-4 w-4" />
              {commenting ? 'Done commenting' : 'Comment on report'}
            </Button>
            <Link href="/reports/memorized" className="text-sm text-electric hover:underline ml-1">
              Memorized reports
            </Link>
            <Link href="/reports/commented" className="text-sm text-electric hover:underline ml-1">
              Commented reports
            </Link>
          </div>
        </form>
        {panel === 'format' && (
          <div className="mt-3">
            <NumberFormatPanel format={format} onChange={setFormat} />
            <p className="mt-2 text-xs text-navy/50" data-number-format-exports>
              The printed page and PDF files show amounts this way. CSV and Excel files keep plain amounts, so a spreadsheet can add them up.
            </p>
          </div>
        )}
      </Card>

      {report && <ReportWhyChanged reportKey={reportKey} params={runParams} basis={report.basis} range={report.range} />}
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
              ? 'Click (or tab to and press Enter on) an amount to comment on it. Save the report with its comments to print, export or share it later exactly as it is now.'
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
            explain={{ reportKey, params: ranParams, backHref, onNavigate: saveViewState }}
            marks={marks}
            onComment={commenting ? commentEdit.startAdd : undefined}
          />
        )}
      </Card>
      {report && (
        <CommentList report={report} comments={comments} onEdit={commentEdit.startEdit} onDelete={commentEdit.remove} />
      )}
      {report?.notes?.map((n) => (
        <p key={n} className="text-xs text-navy/50 mt-2">
          {n}
        </p>
      ))}
      <p className="text-xs text-navy/40 mt-2 print-hidden">
        Tip: point at (or tab to) an amount to see what it is made of; click it or press Enter to see the transactions behind it (QuickZoom). Double-click a transaction row to open it.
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
        defaultName={title}
        params={entry.basis && !ranParams.basis && report?.basis ? { ...ranParams, basis: report.basis } : ranParams}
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
        defaultName={title}
        existing={memorized}
        config={{
          // The report on screen (ranParams), not the form's unapplied edits; memorized reports keep
          // the basis they ran on (QB saves it with the report), the columns shown and the custom
          // header (a scheduled or batch export prints it too: memorizedReports.ts runMemorizedRow).
          params: entry.basis && !ranParams.basis && report?.basis ? { ...ranParams, basis: report.basis } : ranParams,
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
    </main>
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
