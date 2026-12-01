/**
 * Report column widths (app/reports/_components/ReportColumnSizer.tsx): drag the right edge of a
 * column heading to resize it, as in QuickBooks; double-click the edge to go back to automatic
 * widths. Widths are remembered per report (its path, so a new date range keeps them) on this
 * computer. These are the pure parts.
 *
 * Widths are applied by a stylesheet rule on the table (table-layout: fixed, one width per
 * heading), never by changing the report's own markup, so every report table gets it.
 */

/** localStorage key of every remembered width: { "<path>#<table index>": [px, px, ...] }. */
export const REPORT_COLUMNS_KEY = 'ironbooks.reportColumns.v1';

/** Pixels from a heading's right edge where the resize cursor shows. */
export const EDGE_PX = 6;

/** Narrowest a column can be dragged. */
export const MIN_COLUMN_PX = 40;

export type ColumnWidths = Record<string, number[]>;

export function tableKey(pathname: string, index: number): string {
  return `${pathname}#${index}`;
}

/** The attribute value that names a sized table in the stylesheet (safe in a CSS string). */
export function tableToken(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) | 0;
  return `t${(h >>> 0).toString(36)}`;
}

/** The stylesheet that gives each sized table its widths. */
export function widthsCss(sized: Array<{ token: string; widths: number[] }>): string {
  return sized
    .map(({ token, widths }) => {
      const total = widths.reduce((s, w) => s + w, 0);
      const sel = `table[data-colsizer="${token}"]`;
      const cols = widths
        .map((w, i) => `${sel} > thead > tr > th:nth-child(${i + 1}){width:${w}px;min-width:${w}px;max-width:${w}px}`)
        .join('\n');
      return [
        `${sel}{table-layout:fixed;width:${total}px !important;min-width:0 !important}`,
        `${sel} > thead > tr > th, ${sel} > tbody > tr > td, ${sel} > tfoot > tr > td{overflow:hidden;text-overflow:ellipsis}`,
        cols,
      ].join('\n');
    })
    .join('\n');
}

/** New widths after dragging column `col` by `dx` pixels (never under MIN_COLUMN_PX). */
export function resized(widths: number[], col: number, start: number, dx: number): number[] {
  const out = widths.slice();
  out[col] = Math.max(MIN_COLUMN_PX, Math.round(start + dx));
  return out;
}

export function loadWidths(): ColumnWidths {
  try {
    const raw = window.localStorage.getItem(REPORT_COLUMNS_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : {};
    if (!parsed || typeof parsed !== 'object') return {};
    const out: ColumnWidths = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (Array.isArray(v) && v.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0)) out[k] = v as number[];
    }
    return out;
  } catch {
    return {};
  }
}

export function saveWidths(all: ColumnWidths): void {
  try {
    window.localStorage.setItem(REPORT_COLUMNS_KEY, JSON.stringify(all));
  } catch {
    // Private window or storage off: widths last until the page is left.
  }
}
