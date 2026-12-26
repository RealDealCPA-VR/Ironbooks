'use client';

/**
 * Renders a standard report (lib/reports/types.ts): indented rows, section / subtotal / grand
 * total styling, collapse & expand of sub-account roll-ups and grouped detail (QB "Collapse"),
 * sticky column headers + frozen first column on wide reports, instant client-side row filtering,
 * the user's number format (lib/reports/format.ts), and QuickZoom on every row:
 *  - a row / cell with an href opens that report or page (preserving `?back=` & view state),
 *  - a transaction row (entryId) opens its SOURCE FORM — the invoice, bill, check, deposit… it
 *    came from (QB QuickZoom on a detail line), through /reports/open (sourceFormHref); a subtle
 *    Quick-Peek (Eye) action also lets users inspect lines & history in EntryDetailModal without
 *    unmounting the report.
 * QB list keys move through the rows (useListKeys): Enter QuickZooms the highlighted row (preferring
 * the primary/selected explained amount cell on summary reports), Shift+Left/Right steps across
 * amount columns on multi-column summary reports, and Ctrl+Y / Ctrl+H show a transaction row's
 * journal / history (components/KeyboardCommands.tsx).
 * Commented Reports: `marks` puts the comment numbers next to the commented amounts, and in
 * comment mode (`onComment`) clicking an amount comments on it instead of QuickZooming.
 */
import { useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronDown, ChevronRight, Eye, MessageSquarePlus } from 'lucide-react';
import TransactionDrawer from '@/components/TransactionDrawer';
import { RowDropAttachTr } from '@/components/RowDropAttach';
import { sourceFormHref } from '@/lib/reports/drilldown';
import { withBackHref } from '@/lib/returnNav';
import { activeListRow, useListKeys } from '@/lib/shortcuts';
import type { CellValue, StdColumn, StdReport, StdRow } from '@/lib/reports/types';
import { FONT_CLASS, FONT_SIZE_CLASS, formatAmount, type NumberFormat } from '@/lib/reports/format';
import { drilldownApiUrl, drilldownHref, isDrilldownReport } from '@/lib/reports/drilldown';
import { formatCurrency } from '@/lib/money';
import AmountExplain from './AmountExplain';

const NUMERIC = new Set(['money', 'number', 'percent']);

/** True when a report column key represents a comparative variance ($ Change or % Change). */
export function isVarianceColumnKey(key: string): boolean {
  return key === 'chg' || key === 'pctchg' || /_(chg|pctchg)$/.test(key);
}

/** Explanations for the amounts (reportexplain). */
export interface ExplainContext {
  reportKey: string;
  /** The options the report ran with (they travel in the drill-down URL). */
  params: Record<string, string>;
  /** The report page to come back to. */
  backHref: string;
  /** Called before following a QuickZoom link (save scroll / collapse / clicked row state). */
  onNavigate?: (rowId?: string | null, entryId?: string | null) => void;
}

/** Tooltip for one transaction line on a report without server explanations. */
function singleText(r: StdRow): string {
  const c = r.cells;
  const amount = c.amount ?? c.open ?? c.debit ?? c.credit ?? null;
  const what = [c.type, c.num ? `#${String(c.num).replace(/^#/, '')}` : ''].filter(Boolean).join(' ') || 'transaction';
  const who = c.name ? ` with ${c.name}` : '';
  const when = typeof c.date === 'string' && c.date ? ` on ${fmtDate(c.date)}` : '';
  const amt = amount !== null && amount !== '' ? ` for ${formatCurrency(String(amount))}` : '';
  return `One transaction: ${what}${who}${when}${amt}.`;
}

function fmtDate(v: CellValue): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return v == null ? '' : String(v);
  return `${v.slice(5, 7)}/${v.slice(8, 10)}/${v.slice(0, 4)}`;
}

/** Match a row against a client-side quick-filter query (supports multi-word tokens). */
function rowMatchesQuery(r: StdRow, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const hay = Object.values(r.cells)
    .filter((v) => v !== null && v !== undefined && v !== '')
    .map((v) => String(v).toLowerCase())
    .join(' ');
  return tokens.every((t) => hay.includes(t));
}

/** Match a single report row against the same multi-word quick-filter used by StdReportTable. */
export function matchesReportRowFilter(r: StdRow, filterQuery?: string): boolean {
  const tokens = (filterQuery ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return rowMatchesQuery(r, tokens);
}

/**
 * Ordered unique journal entry IDs for rows currently visible in a report
 * (respecting client-side quick filter, optional rowPredicate, and collapsed groups).
 */
export function collectVisibleReportEntryIds(
  rows: readonly StdRow[],
  opts?: {
    filterQuery?: string;
    rowPredicate?: (row: StdRow) => boolean;
    collapsed?: ReadonlySet<string>;
  },
): string[] {
  const tokens = (opts?.filterQuery ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const pred = opts?.rowPredicate;
  const collapsed = opts?.collapsed;
  const bypassCollapse = tokens.length > 0 || Boolean(pred);
  const byId = collapsed && collapsed.size > 0 && !bypassCollapse ? new Map(rows.map((r) => [r.id, r])) : null;

  const isCollapsedHidden = (r: StdRow): boolean => {
    if (!byId || !collapsed || collapsed.size === 0) return false;
    if (r.totalOf && collapsed.has(r.totalOf)) return true;
    let p = r.parentId;
    const seenParents = new Set<string>();
    while (p && !seenParents.has(p)) {
      seenParents.add(p);
      if (collapsed.has(p)) return true;
      p = byId.get(p)?.parentId ?? null;
    }
    return false;
  };

  const seen = new Set<string>();
  const ids: string[] = [];
  for (const r of rows) {
    if (r.kind === 'spacer' || !r.entryId) continue;
    if (tokens.length > 0 && !rowMatchesQuery(r, tokens)) continue;
    if (pred && (r.kind !== 'data' || !pred(r))) continue;
    if (isCollapsedHidden(r)) continue;
    if (!seen.has(r.entryId)) {
      seen.add(r.entryId);
      ids.push(r.entryId);
    }
  }
  return ids;
}

export function useCollapse(report: StdReport | null) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const collapsible = useMemo(
    () => (report?.rows ?? []).filter((r) => r.collapsedCells && (r.collapseKind === 'account' || r.collapseKind === 'group')).map((r) => r.id),
    [report],
  );
  const allCollapsed = collapsible.length > 0 && collapsible.every((id) => collapsed.has(id));
  const collapseAll = () => setCollapsed(new Set(collapsible));
  const expandAll = () => setCollapsed(new Set());
  return { collapsed, setCollapsed, toggle, collapsible, allCollapsed, collapseAll, expandAll };
}

export default function StdReportTable({
  report,
  format,
  collapsed,
  onToggle,
  hiddenColumns,
  explain,
  backHref,
  onNavigate,
  onRefresh,
  marks,
  onComment,
  filterQuery,
  rowPredicate,
  onVarianceClick,
  stickyViewport = true,
  renderRowStart,
  renderHeaderStart,
  renderRowActions,
}: {
  report: StdReport;
  format: NumberFormat;
  collapsed: Set<string>;
  onToggle: (id: string) => void;
  hiddenColumns?: Set<string>;
  /** Explain every amount (hover / focus tooltip + drill-down). */
  explain?: ExplainContext;
  /** Optional top-level return URL for callers without `explain` (e.g. /find, /reports/pivot). */
  backHref?: string | null;
  /** Optional navigate callback when `explain` is omitted. */
  onNavigate?: (rowId?: string | null, entryId?: string | null) => void;
  /** Called after an in-place quick-peek mutation (e.g. Unapply inside EntryDetailModal). */
  onRefresh?: () => void;
  /** Commented Reports: "rowId|columnKey" → the comment numbers shown next to that amount. */
  marks?: Map<string, number[]>;
  /** Comment mode: clicking an amount comments on it (no QuickZoom). */
  onComment?: (row: StdRow, column: StdColumn) => void;
  /** Optional instant client-side filter query (keeps matching rows + their section/group headers). */
  filterQuery?: string;
  /** Optional extra row predicate (e.g. GL review tickmark filter: Unreviewed / Needs Client / Reviewed). */
  rowPredicate?: (row: StdRow) => boolean;
  /** Comparative variance handler: clicking a $ Change or % Change cell opens VarianceDiffModal. */
  onVarianceClick?: (row: StdRow, column: StdColumn) => void;
  /** Wrap in a bounded sticky-header scroll container (disable inside already-scrolled modals). */
  stickyViewport?: boolean;
  /** Extension slot before column 0 on each row (e.g. GL/TD/Find bulk-reclassify checkboxes). */
  renderRowStart?: (row: StdRow) => React.ReactNode;
  /** Extension slot before column 0 in thead (pairs with renderRowStart). */
  renderHeaderStart?: () => React.ReactNode;
  /** Optional inline `.print-hidden` row action buttons shown beside Quick-Peek in the last column. */
  renderRowActions?: (row: StdRow) => React.ReactNode;
}) {
  const router = useRouter();
  const listKeys = useListKeys<HTMLDivElement>();
  const [peekEntryId, setPeekEntryId] = useState<string | null>(null);
  // Active numeric column index for Shift+ArrowLeft/Right keyboard cell drilldown on multi-column reports.
  const [activeColKey, setActiveColKey] = useState<string | null>(null);

  const effectiveBackHref = explain?.backHref ?? backHref ?? null;
  const fireNavigate = (rowId?: string | null, entryId?: string | null) => {
    explain?.onNavigate?.(rowId, entryId);
    onNavigate?.(rowId, entryId);
  };

  const byId = useMemo(() => new Map(report.rows.map((r) => [r.id, r])), [report]);
  const columns = report.columns.filter((c, i) => i === 0 || !hiddenColumns?.has(c.key));
  const numericColKeys = useMemo(() => columns.filter((c) => c.type && NUMERIC.has(c.type)).map((c) => c.key), [columns]);
  const explainAll = !!explain && isDrilldownReport(explain.reportKey);
  const wide = columns.length > 4;

  // Client-side quick filter: keep matching data/subtotal/section rows plus ancestor headings & totals.
  const filterTokens = useMemo(
    () =>
      (filterQuery ?? '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean),
    [filterQuery],
  );
  const { visibleRows, matchCount } = useMemo(() => {
    const hasCustomPredicate = Boolean(rowPredicate);
    if (filterTokens.length === 0 && !hasCustomPredicate) {
      return { visibleRows: report.rows, matchCount: null as number | null };
    }
    const keep = new Set<string>();
    let hits = 0;
    for (const r of report.rows) {
      if (r.kind === 'spacer') continue;
      const matchesText = filterTokens.length === 0 || rowMatchesQuery(r, filterTokens);
      const matchesPred = !rowPredicate || (r.kind === 'data' && rowPredicate(r));
      if (matchesText && matchesPred) {
        keep.add(r.id);
        if (r.kind === 'data') hits++;
        // Keep ancestor group/section headings so hierarchy stays readable.
        let p = r.parentId;
        const seen = new Set<string>();
        while (p && !seen.has(p)) {
          seen.add(p);
          keep.add(p);
          p = byId.get(p)?.parentId ?? null;
        }
      }
    }
    return {
      visibleRows: report.rows.filter((r) => r.kind !== 'spacer' && keep.has(r.id)),
      matchCount: filterTokens.length > 0 ? hits : null,
    };
  }, [report.rows, filterTokens, rowPredicate, byId]);

  const visibleEntryIds = useMemo(
    () => collectVisibleReportEntryIds(report.rows, { filterQuery, rowPredicate, collapsed }),
    [report.rows, filterQuery, rowPredicate, collapsed],
  );

  const isHidden = (r: StdRow): boolean => {
    // While filtering rows, temporarily reveal matching rows even inside collapsed groups.
    if (filterTokens.length > 0 || rowPredicate) return false;
    if (r.totalOf && collapsed.has(r.totalOf)) return true;
    let p = r.parentId;
    const seen = new Set<string>();
    while (p && !seen.has(p)) {
      seen.add(p);
      if (collapsed.has(p)) return true;
      p = byId.get(p)?.parentId ?? null;
    }
    return false;
  };

  const renderValue = (c: StdColumn, v: CellValue) => {
    if (c.type && NUMERIC.has(c.type)) {
      const f = formatAmount(v, format, c.type);
      return <span className={f.negative && format.redNegatives ? 'text-red-600' : undefined}>{f.text}</span>;
    }
    if (c.type === 'date') return fmtDate(v);
    return v == null ? '' : String(v);
  };

  const rowClass = (r: StdRow) => {
    switch (r.kind) {
      case 'section':
        return 'font-semibold text-navy bg-white';
      case 'subtotal':
        return 'font-semibold text-navy/90 border-t border-navy/15 bg-white';
      case 'total':
        return 'font-bold text-navy border-t border-navy/25 bg-slate-50/90';
      case 'grand':
        return 'font-bold text-navy border-t-2 border-navy/40 bg-slate-100/80';
      default:
        return wide
          ? 'text-navy/90 bg-white even:bg-slate-50/45 hover:bg-electric/5'
          : 'text-navy/90 bg-white hover:bg-electric/5';
    }
  };

  const stickyBgClass = (r: StdRow) => {
    switch (r.kind) {
      case 'total':
        return 'bg-slate-50';
      case 'grand':
        return 'bg-slate-100';
      default:
        return 'bg-white group-hover:bg-slate-50';
    }
  };

  // Enhance list keyboard handling:
  // - Shift+ArrowLeft / Shift+ArrowRight moves the active numeric column on multi-column summary reports.
  // - Enter on an explainAll summary row activates the active (or primary/total) AmountExplain drilldown link
  //   instead of falling back to column 0's whole-account href.
  const handleKeyDown: React.KeyboardEventHandler<HTMLDivElement> = (e) => {
    if (e.target === e.currentTarget && !e.defaultPrevented) {
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && numericColKeys.length > 1) {
        e.preventDefault();
        const curIdx = activeColKey ? numericColKeys.indexOf(activeColKey) : numericColKeys.length - 1;
        const nextIdx =
          e.key === 'ArrowRight'
            ? Math.min(numericColKeys.length - 1, curIdx + 1)
            : Math.max(0, curIdx - 1);
        setActiveColKey(numericColKeys[nextIdx]);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && explainAll && !onComment) {
        const active = activeListRow(e.currentTarget);
        if (active && !active.getAttribute('data-journal-entry')) {
          const targetCell = activeColKey
            ? active.querySelector<HTMLElement>(`td[data-col-key="${activeColKey}"] a[href], td[data-col-key="${activeColKey}"] button`)
            : null;
          const explainLinks = Array.from(active.querySelectorAll<HTMLElement>('td[data-explain-cell] a[href]'));
          const chosen = targetCell ?? explainLinks[explainLinks.length - 1] ?? null;
          if (chosen) {
            e.preventDefault();
            chosen.click();
            return;
          }
        }
      }
    }
    listKeys.onKeyDown(e);
  };

  const hasPrefix = Boolean(renderRowStart || renderHeaderStart);
  const totalColSpan = columns.length + (hasPrefix ? 1 : 0);

  return (
    <>
      <div
        data-report-scroll={stickyViewport ? '' : undefined}
        className={stickyViewport ? 'max-h-[calc(100vh-14rem)] overflow-auto' : 'overflow-x-auto'}
        {...listKeys}
        onKeyDown={handleKeyDown}
      >
        {matchCount !== null && (
          <div className="sticky left-0 flex items-center justify-between border-b border-electric/20 bg-electric/5 px-3 py-1.5 text-xs text-navy/70 print-hidden">
            <span>
              Showing {matchCount} matching row{matchCount === 1 ? '' : 's'} for &ldquo;{filterQuery?.trim()}&rdquo;
            </span>
          </div>
        )}
        <table className={`w-full border-collapse ${FONT_CLASS[format.font]} ${FONT_SIZE_CLASS[format.fontSize]}`}>
          <thead className={stickyViewport ? 'sticky top-0 z-10 bg-white shadow-[0_1px_0_rgba(15,23,42,0.16)]' : undefined}>
            <tr className="border-b-2 border-navy/20 bg-white">
              {hasPrefix && (
                <th scope="col" data-filter-form="" className="w-9 py-2 px-2 text-left bg-white print-hidden">
                  {renderHeaderStart?.()}
                </th>
              )}
              {columns.map((c, i) => {
                const isSelectedCol = activeColKey === c.key && numericColKeys.length > 1;
                return (
                  <th
                    key={c.key}
                    scope="col"
                    className={`py-2 px-3 text-xs font-bold uppercase tracking-wide text-navy/60 whitespace-nowrap bg-white ${
                      c.type && NUMERIC.has(c.type) ? 'text-right' : 'text-left'
                    } ${i === 0 ? 'min-w-[14rem]' : ''} ${
                      i === 0 && wide ? 'sticky left-0 z-20 shadow-[2px_0_4px_-2px_rgba(15,23,42,0.12)]' : ''
                    } ${isSelectedCol ? 'text-electric underline decoration-2 underline-offset-4' : ''}`}
                  >
                    {c.header}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {visibleRows.length === 0 && (
              <tr>
                <td colSpan={totalColSpan} className="py-12 text-center text-navy/50">
                  {filterTokens.length > 0
                    ? `No rows match “${filterQuery?.trim()}”.`
                    : rowPredicate
                      ? 'No rows match the selected review filter.'
                      : 'Nothing to show for these settings.'}
                </td>
              </tr>
            )}
            {visibleRows.map((r) => {
              if (r.kind === 'spacer') return <tr key={r.id} aria-hidden="true"><td colSpan={totalColSpan} className="py-1" /></tr>;
              if (isHidden(r)) return null;
              const isCollapsed = collapsed.has(r.id);
              const cells = isCollapsed && r.collapsedCells ? r.collapsedCells : r.cells;
              const canToggle = !!r.collapsedCells;
              // QuickZoom on a transaction line opens its source form (Back returns to this report).
              const openEntry = r.entryId
                ? () => {
                    fireNavigate(r.id, r.entryId);
                    router.push(sourceFormHref(r.entryId!, effectiveBackHref));
                  }
                : undefined;
              const rowCells = (
                <>
                  {hasPrefix && (
                    <td
                      data-filter-form=""
                      className="w-9 py-1.5 px-2 align-top print-hidden"
                      onClick={(e) => e.stopPropagation()}
                      onDoubleClick={(e) => e.stopPropagation()}
                    >
                      {renderRowStart?.(r)}
                    </td>
                  )}
                  {columns.map((c, i) => {
                    const v = cells[c.key] ?? null;
                    const mark = marks?.get(`${r.id}|${c.key}`);
                    const content = mark ? (
                      <>
                        {renderValue(c, v)}
                        <sup className="ml-0.5 text-[0.65rem] font-semibold text-electric" aria-label={`Comment ${mark.join(', ')}`}>
                          [{mark.join(', ')}]
                        </sup>
                      </>
                    ) : (
                      renderValue(c, v)
                    );
                    const numeric = c.type && NUMERIC.has(c.type);
                    const rawCellHref = r.hrefs?.[c.key] ?? (i === 0 || (numeric && r.kind === 'data') ? r.href : null);
                    const cellHref = rawCellHref ? withBackHref(rawCellHref, effectiveBackHref) : null;
                    let inner: React.ReactNode = content;
                    const explainable = !onComment && !!explain && numeric && c.type !== 'number' && v !== null && v !== '';
                    const isVarianceCell = !onComment && !!onVarianceClick && numeric && isVarianceColumnKey(c.key) && v !== null && v !== '';
                    const isExplainCell = explainable && explainAll && !(!!openEntry && c.key !== 'balance') && !isVarianceCell;
                    if (onComment && numeric && v !== null && v !== '') {
                      inner = (
                        <button
                          type="button"
                          onClick={() => onComment(r, c)}
                          className="inline-flex items-center gap-1 rounded px-1 hover:bg-electric/10 hover:text-electric focus:outline-none focus:ring-2 focus:ring-electric/40"
                          title="Comment on this amount"
                          aria-label={`Comment on ${String(cells[columns[0].key] ?? '')} ${c.header}`.trim()}
                        >
                          <MessageSquarePlus className="h-3 w-3 print-hidden opacity-50" aria-hidden="true" />
                          {content}
                        </button>
                      );
                    } else if (isVarianceCell) {
                      const cellLabel = `${String(cells[columns[0].key] ?? '')}${c.header ? `, ${c.header}` : ''}`.trim();
                      inner = (
                        <AmountExplain
                          apiUrl={explainAll && explain ? drilldownApiUrl(explain.reportKey, explain.params, r.id, c.key, true) : undefined}
                          localText={explainAll ? undefined : 'Compare underlying vendors and transactions across both periods.'}
                          onActivate={() => onVarianceClick!(r, c)}
                          hint="Click to open Variance Diff (new vendors, missing recurring vendors & top deltas)."
                          actionLabel="Inspect variance breakdown"
                          label={cellLabel}
                        >
                          {content}
                        </AmountExplain>
                      );
                    } else if (explainable && explainAll) {
                      // reportexplain: every amount explains itself and drills to its transactions.
                      // Single-transaction cells (e.g. GL line debit/credit/amount) use localText so
                      // hovering down the GL never triggers an HTTP request per cell.
                      const cellLabel = `${String(cells[columns[0].key] ?? r.cells.type ?? '')}${c.header ? `, ${c.header}` : ''}`.trim();
                      const single = !!openEntry && c.key !== 'balance';
                      inner = (
                        <AmountExplain
                          apiUrl={single ? undefined : drilldownApiUrl(explain!.reportKey, explain!.params, r.id, c.key, true)}
                          localText={single ? singleText(r) : undefined}
                          href={single ? undefined : drilldownHref(explain!.reportKey, explain!.params, r.id, c.key, explain!.backHref)}
                          onActivate={single ? openEntry : undefined}
                          onNavigate={() => fireNavigate(r.id, r.entryId)}
                          label={cellLabel}
                        >
                          {content}
                        </AmountExplain>
                      );
                    } else if (explainable && openEntry) {
                      // Other reports: a transaction line is one transaction — explain it locally.
                      inner = (
                        <AmountExplain onActivate={openEntry} localText={singleText(r)} label={String(r.cells.type ?? 'Transaction')}>
                          {content}
                        </AmountExplain>
                      );
                    } else if (cellHref && !onComment && v !== null && v !== '') {
                      inner = (
                        <Link
                          href={cellHref}
                          onClick={() => fireNavigate(r.id, r.entryId)}
                          className="hover:text-electric hover:underline"
                          title="QuickZoom: open the detail behind this amount"
                        >
                          {content}
                        </Link>
                      );
                    } else if (openEntry && !onComment && v !== null && v !== '' && (i === 0 || numeric || c.key === 'num' || c.key === 'type')) {
                      inner = (
                        <button type="button" onClick={openEntry} className="text-left hover:text-electric hover:underline" title="Open the form this transaction came from">
                          {content}
                        </button>
                      );
                    }

                    const isLastCol = i === columns.length - 1;
                    const extraActions = isLastCol && !onComment && renderRowActions ? renderRowActions(r) : null;
                    const showQuickPeek = isLastCol && !!r.entryId && !onComment;
                    const showActionCluster = showQuickPeek || Boolean(extraActions);
                    const isSelectedCol = activeColKey === c.key && numericColKeys.length > 1;
                    return (
                      <td
                        key={c.key}
                        data-col-key={c.key}
                        data-explain-cell={isExplainCell ? '' : undefined}
                        className={`py-1.5 px-3 align-top ${numeric ? 'text-right tabular-nums whitespace-nowrap' : ''} ${
                          i === 0 && wide ? `sticky left-0 z-[5] shadow-[2px_0_4px_-2px_rgba(15,23,42,0.08)] ${stickyBgClass(r)}` : ''
                        } ${isSelectedCol ? 'bg-electric/[0.04]' : ''}`}
                        style={i === 0 ? { paddingLeft: `${12 + r.depth * 18}px` } : undefined}
                      >
                        {i === 0 && canToggle ? (
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => onToggle(r.id)}
                              className="print-hidden -ml-5 rounded p-0.5 text-navy/50 hover:text-electric"
                              aria-expanded={!isCollapsed}
                              aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${String(r.cells[c.key] ?? '')}`}
                            >
                              {isCollapsed ? <ChevronRight className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                            </button>
                            {inner}
                          </span>
                        ) : showActionCluster ? (
                          <span className="inline-flex items-center justify-end gap-1">
                            {numeric && !showQuickPeek && extraActions && (
                              <span
                                className="print-hidden inline-flex items-center gap-0.5"
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                              >
                                {extraActions}
                              </span>
                            )}
                            <span>{inner}</span>
                            {(!numeric || showQuickPeek) && extraActions && (
                              <span
                                className="print-hidden inline-flex items-center gap-0.5"
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                              >
                                {extraActions}
                              </span>
                            )}
                            {showQuickPeek && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setPeekEntryId(r.entryId!);
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                className="print-hidden opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-0.5 text-navy/45 hover:text-electric hover:bg-electric/10 transition-opacity"
                                title="Quick peek journal & history (Ctrl+Y)"
                                aria-label={`Quick peek ${String(r.cells.type ?? 'transaction')} ${String(r.cells.num ?? '')}`.trim()}
                              >
                                <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                              </button>
                            )}
                          </span>
                        ) : (
                          inner
                        )}
                      </td>
                    );
                  })}
                </>
              );
              if (r.entryId) {
                const attachLabel = [
                  r.cells.type ? String(r.cells.type) : 'Transaction',
                  r.cells.num ? `#${String(r.cells.num).replace(/^#/, '')}` : '',
                  r.cells.name ? String(r.cells.name) : '',
                ]
                  .filter(Boolean)
                  .join(' ');
                return (
                  <RowDropAttachTr
                    key={r.id}
                    entityType="journal_entry"
                    entityId={r.entryId}
                    attachLabel={attachLabel || 'Transaction'}
                    data-row-id={r.id}
                    className={`group border-b border-slate-100 ${rowClass(r)} ${openEntry ? 'cursor-pointer' : ''}`}
                    onDoubleClick={onComment ? undefined : openEntry}
                    data-journal-entry={r.entryId}
                  >
                    {rowCells}
                  </RowDropAttachTr>
                );
              }
              return (
                <tr
                  key={r.id}
                  data-row-id={r.id}
                  className={`group border-b border-slate-100 ${rowClass(r)}`}
                >
                  {rowCells}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <TransactionDrawer
        entryId={peekEntryId}
        entryIds={visibleEntryIds}
        onSelectEntry={(id) => setPeekEntryId(id)}
        back={effectiveBackHref}
        onMutated={onRefresh}
        onClose={() => setPeekEntryId(null)}
      />
    </>
  );
}
