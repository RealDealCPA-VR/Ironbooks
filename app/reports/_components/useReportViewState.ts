'use client';

/**
 * Shared report view-state, return restoration, recent-reports history, and window-title sync.
 *
 * When a user QuickZooms out of a report (into a drilldown, a detail report, a register, or a
 * source transaction form) and returns, `saveReportViewState` + `useReportViewState` restore:
 *  - collapsed rows & hidden columns BEFORE scrolling,
 *  - the exact row that was opened (`[data-row-id]` or `[data-journal-entry]`), highlighted with
 *    `data-list-active` + a brief visual pulse and `[data-list]` focused so `↓` → `Enter` walks
 *    straight to the next transaction with zero mouse hunting,
 *  - exact scroll position fallback (both the inner `[data-report-scroll]` container and `window`).
 */
import { useCallback, useEffect, useRef } from 'react';
import { setActiveListRow } from '@/lib/shortcuts';

export interface SavedReportViewState {
  scrollY?: number;
  containerScrollTop?: number;
  collapsed?: string[];
  hiddenColumns?: string[];
  activeRowId?: string | null;
  activeEntryId?: string | null;
}

export interface RecentReportItem {
  key: string;
  title: string;
  href: string;
  visitedAt: number;
}

export const REPORT_VIEW_PREFIX = 'reportView:';
export const RECENT_REPORTS_KEY = 'ironbooks.recentReports.v1';
export const WINDOW_TITLE_EVENT = 'ironbooks:window-title';
const MAX_RECENT_REPORTS = 8;

/** Persist report view state in sessionStorage before navigating away on QuickZoom. */
export function saveReportViewState(viewKey: string, state: SavedReportViewState): void {
  if (typeof window === 'undefined') return;
  try {
    const scroller = document.querySelector<HTMLElement>('[data-report-scroll]');
    const payload: SavedReportViewState = {
      ...state,
      scrollY: state.scrollY ?? window.scrollY,
      containerScrollTop: state.containerScrollTop ?? (scroller ? scroller.scrollTop : undefined),
    };
    window.sessionStorage.setItem(`${REPORT_VIEW_PREFIX}${viewKey}`, JSON.stringify(payload));
  } catch {
    /* storage unavailable — URL still restores options */
  }
}

/** Read and remove saved view state for `viewKey` (one-shot restore on return). */
export function consumeReportViewState(viewKey: string): SavedReportViewState | null {
  if (typeof window === 'undefined') return null;
  try {
    const k = `${REPORT_VIEW_PREFIX}${viewKey}`;
    const raw = window.sessionStorage.getItem(k);
    if (!raw) return null;
    window.sessionStorage.removeItem(k);
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as SavedReportViewState) : null;
  } catch {
    return null;
  }
}

/** Escape a value for use inside a CSS attribute selector. */
function escapeAttr(v: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(v);
  return v.replace(/["\\]/g, '\\$&');
}

/**
 * Restore row highlight, focus, and scroll position inside `root` after the table has rendered
 * with its restored collapsed/hidden-column state.
 */
export function restoreReportPosition(root: HTMLElement | null, saved: SavedReportViewState): boolean {
  if (typeof window === 'undefined') return false;
  const scope = root ?? document;
  const list = scope.querySelector<HTMLElement>('[data-list]');
  let targetRow: HTMLElement | null = null;
  if (saved.activeRowId) {
    targetRow = scope.querySelector<HTMLElement>(`tr[data-row-id="${escapeAttr(saved.activeRowId)}"]`);
  }
  if (!targetRow && saved.activeEntryId) {
    targetRow = scope.querySelector<HTMLElement>(`tr[data-journal-entry="${escapeAttr(saved.activeEntryId)}"]`);
  }

  const scroller = scope.querySelector<HTMLElement>('[data-report-scroll]');
  if (scroller && typeof saved.containerScrollTop === 'number' && saved.containerScrollTop > 0) {
    scroller.scrollTop = saved.containerScrollTop;
  }
  if (typeof saved.scrollY === 'number' && saved.scrollY > 0) {
    window.scrollTo({ top: saved.scrollY });
  }

  if (targetRow) {
    if (list) {
      setActiveListRow(list, targetRow, false);
      list.focus({ preventScroll: true });
    }
    targetRow.scrollIntoView?.({ block: 'center', behavior: 'instant' as ScrollBehavior });
    // Brief return pulse so the eye lands immediately on the row just edited or inspected.
    targetRow.classList.add('bg-electric/15', 'ring-1', 'ring-inset', 'ring-electric/40', 'transition-colors');
    window.setTimeout(() => {
      targetRow?.classList.remove('bg-electric/15', 'ring-1', 'ring-inset', 'ring-electric/40');
    }, 1800);
    return true;
  }
  return false;
}

/**
 * Hook for report & drilldown pages:
 *  - `save(rowId?, entryId?)` saves scroll, collapsed rows, hidden columns, and the clicked row.
 *  - Automatically restores collapsed rows & hidden columns once `ready` becomes true, then
 *    restores row highlight / focus / scroll AFTER React commits the collapsed layout.
 */
export function useReportViewState(opts: {
  viewKey: string;
  ready: boolean;
  collapsed?: ReadonlySet<string>;
  setCollapsed?: (next: Set<string>) => void;
  hiddenColumns?: ReadonlySet<string>;
  setHiddenColumns?: (next: Set<string>) => void;
  rootRef?: React.RefObject<HTMLElement | null>;
}) {
  const { viewKey, ready, collapsed, setCollapsed, hiddenColumns, setHiddenColumns, rootRef } = opts;
  const pendingRef = useRef<SavedReportViewState | null>(null);
  const restoredKeyRef = useRef<string | null>(null);

  // Stage 1: once data finishes loading, consume saved state and apply collapsed/hidden columns.
  useEffect(() => {
    if (!ready) return;
    if (restoredKeyRef.current === viewKey) return;
    const saved = consumeReportViewState(viewKey);
    if (!saved) return;
    restoredKeyRef.current = viewKey;
    pendingRef.current = saved;
    if (setCollapsed && Array.isArray(saved.collapsed)) {
      setCollapsed(new Set(saved.collapsed.filter((x): x is string => typeof x === 'string')));
    }
    if (setHiddenColumns && Array.isArray(saved.hiddenColumns)) {
      setHiddenColumns(new Set(saved.hiddenColumns.filter((x): x is string => typeof x === 'string')));
    }
    // Schedule position restore after layout settles (two frames to clear collapse state updates).
    let f1 = 0;
    let f2 = 0;
    f1 = requestAnimationFrame(() => {
      f2 = requestAnimationFrame(() => {
        const p = pendingRef.current;
        if (!p) return;
        pendingRef.current = null;
        restoreReportPosition(rootRef?.current ?? null, p);
      });
    });
    return () => {
      if (f1) cancelAnimationFrame(f1);
      if (f2) cancelAnimationFrame(f2);
    };
  }, [ready, viewKey, setCollapsed, setHiddenColumns, rootRef]);

  const save = useCallback(
    (activeRowId?: string | null, activeEntryId?: string | null) => {
      restoredKeyRef.current = null;
      saveReportViewState(viewKey, {
        collapsed: collapsed ? [...collapsed] : undefined,
        hiddenColumns: hiddenColumns ? [...hiddenColumns] : undefined,
        activeRowId: activeRowId ?? null,
        activeEntryId: activeEntryId ?? null,
      });
    },
    [viewKey, collapsed, hiddenColumns],
  );

  return { save };
}

/** Update browser/Electron document.title and notify Open Windows (`WindowList`) of the real label. */
export function useReportWindowTitle(label: string | null | undefined): void {
  useEffect(() => {
    if (!label || typeof window === 'undefined') return;
    const parts = document.title.split(' — ');
    const company = parts.length >= 3 ? parts[parts.length - 1] : null;
    document.title = ['Ironbooks', label, company].filter(Boolean).join(' — ');
    window.dispatchEvent(new CustomEvent(WINDOW_TITLE_EVENT, { detail: { label } }));
  }, [label]);
}

/** Record a visited report in localStorage for Report Center & inline quick-switcher recents. */
export function recordRecentReport(item: Omit<RecentReportItem, 'visitedAt'>): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = readRecentReports().filter((r) => r.key !== item.key && r.href !== item.href);
    const next: RecentReportItem[] = [{ ...item, visitedAt: Date.now() }, ...existing].slice(0, MAX_RECENT_REPORTS);
    window.localStorage.setItem(RECENT_REPORTS_KEY, JSON.stringify(next));
  } catch {
    /* ignore */
  }
}

/** Read recently visited reports (most recent first). */
export function readRecentReports(): RecentReportItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(RECENT_REPORTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (x): x is RecentReportItem =>
          !!x &&
          typeof x === 'object' &&
          typeof (x as RecentReportItem).key === 'string' &&
          typeof (x as RecentReportItem).title === 'string' &&
          typeof (x as RecentReportItem).href === 'string' &&
          (x as RecentReportItem).href.startsWith('/'),
      )
      .slice(0, MAX_RECENT_REPORTS);
  } catch {
    return [];
  }
}
