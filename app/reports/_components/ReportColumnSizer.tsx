'use client';
/**
 * ReportColumnSizer: resize report columns by dragging (mounted once in app/reports/layout.tsx,
 * so every report table has it). Point at the right edge of a column heading: the cursor turns
 * into a resize arrow; drag to make the column wider or narrower (text that no longer fits ends
 * in "…"). Double-click the edge to go back to automatic widths. Widths are remembered per report
 * on this computer (lib/reportColumns.ts), and they print as shown.
 *
 * Only tables with a single heading row and no merged headings are sized. The widths live in one
 * <style> element; the report's own markup is untouched apart from a data-colsizer attribute.
 */
import * as React from 'react';
import { usePathname } from 'next/navigation';
import {
  EDGE_PX,
  loadWidths,
  resized,
  saveWidths,
  tableKey,
  tableToken,
  widthsCss,
  type ColumnWidths,
} from '@/lib/reportColumns';

const STYLE_ID = 'report-column-widths';

/** Dispatched by ReportToolbar ("Reset column widths") to clear remembered widths for this page. */
export const RESET_COLUMN_WIDTHS_EVENT = 'ironbooks:reset-report-columns';

/** The resize arrow on a heading's edge, subtle edge highlight on hover, and no text selection while dragging. */
const CURSOR_CSS = [
  'html[data-col-resize], html[data-col-resize] *{cursor:col-resize !important}',
  'html[data-col-resize="drag"] *{user-select:none !important}',
  'main table thead th{position:relative}',
  'main table thead th:hover{box-shadow:inset -2px 0 0 rgba(59,130,246,0.28)}',
  '',
].join('\n');

/** The report tables on the page, in order (not those inside a dialog). */
function reportTables(): HTMLTableElement[] {
  return Array.from(document.querySelectorAll<HTMLTableElement>('table')).filter((t) => !t.closest('[role="dialog"]'));
}

/** The headings of a table that can be sized (one heading row, no merged headings), else null. */
function headings(table: HTMLTableElement): HTMLTableCellElement[] | null {
  const head = table.tHead;
  if (!head || head.rows.length !== 1) return null;
  const cells = Array.from(head.rows[0].cells);
  if (!cells.length || cells.some((c) => c.colSpan > 1)) return null;
  return cells;
}

/** The heading whose right edge the pointer is on (and its table), or null. */
function edgeAt(target: EventTarget | null, x: number): { table: HTMLTableElement; th: HTMLTableCellElement; col: number } | null {
  if (!(target instanceof Element)) return null;
  const th = target.closest('th');
  const table = th?.closest('table');
  if (!th || !table || table.closest('[role="dialog"]')) return null;
  const cells = headings(table);
  if (!cells) return null;
  const col = cells.indexOf(th as HTMLTableCellElement);
  if (col < 0) return null;
  const r = th.getBoundingClientRect();
  if (x >= r.right - EDGE_PX && x <= r.right + 2) return { table, th: th as HTMLTableCellElement, col };
  // Just past the edge, on the next heading's left side: the previous column's edge.
  if (col > 0 && x <= r.left + 3) return { table, th: cells[col - 1], col: col - 1 };
  return null;
}

export function ReportColumnSizer() {
  const pathname = usePathname() ?? '';
  const widthsRef = React.useRef<ColumnWidths>({});

  /** Put the remembered widths on the tables that are on the page now. */
  const apply = React.useCallback(() => {
    const sized: Array<{ token: string; widths: number[] }> = [];
    reportTables().forEach((table, i) => {
      const key = tableKey(pathname, i);
      const widths = widthsRef.current[key];
      const cells = headings(table);
      const token = tableToken(key);
      if (widths && cells && cells.length === widths.length) {
        if (table.dataset.colsizer !== token) table.dataset.colsizer = token;
        sized.push({ token, widths });
      } else if (table.dataset.colsizer) {
        delete table.dataset.colsizer;
      }
    });
    let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null;
    if (!style) {
      style = document.createElement('style');
      style.id = STYLE_ID;
      document.head.appendChild(style);
    }
    const css = CURSOR_CSS + widthsCss(sized);
    if (style.textContent !== css) style.textContent = css;
  }, [pathname]);

  React.useEffect(() => {
    widthsRef.current = loadWidths();
    apply();
    // Reports load and re-render after the page appears: re-apply when tables come and go.
    let frame = 0;
    const observer = new MutationObserver(() => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        apply();
      });
    });
    observer.observe(document.body, { childList: true, subtree: true });

    let drag: { key: string; col: number; startX: number; startW: number; widths: number[] } | null = null;
    let swallowClick = false;
    const root = document.documentElement;

    function onMove(e: MouseEvent) {
      if (drag) {
        const next = resized(drag.widths, drag.col, drag.startW, e.clientX - drag.startX);
        widthsRef.current = { ...widthsRef.current, [drag.key]: next };
        apply();
        e.preventDefault();
        return;
      }
      if (edgeAt(e.target, e.clientX)) root.dataset.colResize = 'hover';
      else if (root.dataset.colResize === 'hover') delete root.dataset.colResize;
    }
    function onDown(e: MouseEvent) {
      if (e.button !== 0) return;
      const hit = edgeAt(e.target, e.clientX);
      if (!hit) return;
      const index = reportTables().indexOf(hit.table);
      const cells = headings(hit.table)!;
      const key = tableKey(pathname, index);
      const widths = widthsRef.current[key]?.length === cells.length
        ? widthsRef.current[key]
        : cells.map((c) => Math.round(c.getBoundingClientRect().width));
      drag = { key, col: hit.col, startX: e.clientX, startW: widths[hit.col], widths };
      root.dataset.colResize = 'drag';
      swallowClick = true; // a heading that sorts must not sort when its edge is dragged
      e.preventDefault();
      e.stopPropagation();
    }
    function onUp() {
      if (!drag) return;
      drag = null;
      delete root.dataset.colResize;
      saveWidths(widthsRef.current);
    }
    function onClick(e: MouseEvent) {
      if (!swallowClick) return;
      swallowClick = false;
      e.preventDefault();
      e.stopPropagation();
    }
    function onDoubleClick(e: MouseEvent) {
      const hit = edgeAt(e.target, e.clientX);
      if (!hit) return;
      const key = tableKey(pathname, reportTables().indexOf(hit.table));
      const rest = { ...widthsRef.current };
      delete rest[key];
      widthsRef.current = rest;
      saveWidths(rest);
      apply();
      e.preventDefault();
      e.stopPropagation();
    }
    function onResetAll() {
      const rest: ColumnWidths = {};
      const prefix = `${pathname}#`;
      for (const [k, v] of Object.entries(widthsRef.current)) {
        if (!k.startsWith(prefix)) rest[k] = v;
      }
      widthsRef.current = rest;
      saveWidths(rest);
      apply();
    }
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('mouseup', onUp, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('dblclick', onDoubleClick, true);
    window.addEventListener(RESET_COLUMN_WIDTHS_EVENT, onResetAll);
    return () => {
      observer.disconnect();
      if (frame) cancelAnimationFrame(frame);
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('mousedown', onDown, true);
      document.removeEventListener('mouseup', onUp, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('dblclick', onDoubleClick, true);
      window.removeEventListener(RESET_COLUMN_WIDTHS_EVENT, onResetAll);
      delete root.dataset.colResize;
      document.getElementById(STYLE_ID)?.remove();
    };
  }, [apply, pathname]);

  return null;
}
