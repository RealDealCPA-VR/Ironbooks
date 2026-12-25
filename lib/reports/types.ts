/**
 * Standard report shape shared by the report engine (lib/services/reportsStandard.ts and
 * friends), the report API (/api/reports/std/[report]) and the generic report viewer
 * (app/reports/_components/StdReportView.tsx).
 *
 * PURE module — no Node / DB imports — so the client can import the types and helpers.
 *
 * A report is a list of columns plus a flat list of rows. Rows carry a depth (indent) and an
 * optional parentId so the viewer can collapse / expand sub-account roll-ups and grouped detail
 * (QB "Collapse Rows"). Money cells are 2dp decimal strings (never floats); the viewer formats
 * them with the user's number-format preferences (lib/reports/format.ts).
 */
import { csvQuoted } from '@/lib/csv';
import { withNoteRows } from './exportNotes';
import { formatAmount, type NumberFormat } from './format';

export type CellValue = string | number | null;

export type ColumnType = 'money' | 'number' | 'percent' | 'text' | 'date';

export interface StdColumn {
  key: string;
  header: string;
  type?: ColumnType;
}

export type StdRowKind =
  /** A heading row (section title or a parent account / group header). */
  | 'section'
  /** An ordinary data row (one account, one transaction, one name …). */
  | 'data'
  /** "Total <Parent>" / group subtotal. */
  | 'subtotal'
  /** Section total ("Total Income", "TOTAL ASSETS" …). */
  | 'total'
  /** The bottom line (Net Income, grand totals). */
  | 'grand'
  /** Blank spacer row. */
  | 'spacer';

/** Inline / bulk reclassification metadata attached to GL & Transaction Detail lines. */
export interface ReclassifyRowMeta {
  lineId: string;
  accountId: string;
  accountLabel?: string;
  classId: string | null;
  canAccount: boolean;
  canClass: boolean;
  isControl?: boolean;
  isReconciled?: boolean;
  isClosingDateLocked?: boolean;
  debit?: string | null;
  credit?: string | null;
  blockReason?: string | null;
  classBlockReason?: string | null;
}

/** Non-control reclassifiable line summary attached to transaction-level Find rows. */
export interface ReclassifyLineSummary {
  lineId: string;
  accountId: string;
  accountName: string;
  classId: string | null;
  debit: string | null;
  credit: string | null;
}

export interface StdRow {
  /** Stable id (used for collapse state). */
  id: string;
  /** Id of the heading row this row is nested under (collapse hides it). */
  parentId?: string | null;
  depth: number;
  kind: StdRowKind;
  cells: Record<string, CellValue>;
  /**
   * For a heading row that has a matching "Total …" row: the totals to show ON the heading when
   * the group is collapsed (QB shows the parent with its rolled-up amount).
   */
  collapsedCells?: Record<string, CellValue>;
  /**
   * What a collapsible heading groups: 'account' (sub-account roll-up), 'group' (subtotal-by
   * group in a detail report) or 'section' (statement section). The toolbar's Collapse Rows
   * button folds 'account' and 'group' headings; sections fold only one at a time.
   */
  collapseKind?: 'account' | 'group' | 'section';
  /** For a subtotal row: the heading row id it totals (hidden while that heading is collapsed). */
  totalOf?: string;
  /** QuickZoom target for the whole row (a report or page URL). */
  href?: string | null;
  /** QuickZoom targets for individual cells (column key → URL). */
  hrefs?: Record<string, string>;
  /** Transaction rows: the journal entry to open in the QuickZoom transaction view. */
  entryId?: string | null;
  /** GL / Transaction Detail rows: inline & bulk reclassification eligibility metadata. */
  reclassify?: ReclassifyRowMeta;
  /** Find Transactions rows: non-control reclassifiable lines belonging to this transaction. */
  reclassifyLines?: ReclassifyLineSummary[];
}

export interface StdReport {
  key: string;
  title: string;
  subtitle?: string;
  columns: StdColumn[];
  rows: StdRow[];
  /** Balance-sheet / trial-balance style reports: did the ledger check pass? */
  balanced?: boolean;
  /** True when a row cap cut the report short. */
  truncated?: boolean;
  /** Plain-language notes shown under the report. */
  notes?: string[];
  /** Reports offered on both bases: the basis this run used (set by runStandardReport). */
  basis?: 'accrual' | 'cash';
  /**
   * The dates this run actually covered (set by runStandardReport after relative "Dates"
   * presets and defaults are resolved), as YYYY-MM-DD: `from`..`to` for period reports,
   * `asOf` for point-in-time reports. Used by "Why did this change?" to explain the same number.
   */
  range?: { from: string; to: string; asOf: string };
}

/** Flatten a report into an export table (labels indented with spaces by depth). */
export function reportToTable(report: StdReport): {
  columns: { header: string; numeric?: boolean }[];
  rows: CellValue[][];
} {
  const columns = report.columns.map((c) => ({
    header: c.header,
    numeric: c.type === 'money' || c.type === 'number' || c.type === 'percent',
  }));
  const rows = report.rows
    .filter((r) => r.kind !== 'spacer')
    .map((r) =>
      report.columns.map((c, i) => {
        const v = r.cells[c.key] ?? null;
        if (i === 0 && typeof v === 'string') return `${'  '.repeat(Math.max(0, r.depth))}${v}`;
        return v;
      }),
    );
  return { columns, rows };
}

/**
 * The headings "Collapse rows" folds: sub-account roll-ups and grouped detail that have rolled-up
 * amounts to show (sections fold only one at a time). The viewer's useCollapse picks the same.
 */
export function collapsibleRowIds(report: StdReport): string[] {
  return report.rows.filter((r) => r.collapsedCells && (r.collapseKind === 'account' || r.collapseKind === 'group')).map((r) => r.id);
}

/**
 * The report as it reads with these headings collapsed, as the viewer draws it (StdReportTable): a
 * collapsed heading shows its rolled-up amounts, and the rows nested under it and its "Total …"
 * row are left out. Exports use it so that a file of a collapsed report, from the report window
 * or from a schedule, is the report people saw and not the expanded one.
 */
export function collapseReportRows(report: StdReport, collapsed: ReadonlySet<string> | readonly string[]): StdReport {
  const folded = new Set(collapsed);
  if (folded.size === 0) return report;
  const byId = new Map(report.rows.map((r) => [r.id, r]));
  const hidden = (r: StdRow): boolean => {
    if (r.totalOf && folded.has(r.totalOf)) return true;
    const seen = new Set<string>();
    for (let p = r.parentId; p && !seen.has(p); p = byId.get(p)?.parentId) {
      seen.add(p);
      if (folded.has(p)) return true;
    }
    return false;
  };
  const rows: StdRow[] = [];
  for (const r of report.rows) {
    // Spacers stay, as on screen (the export table drops them anyway).
    if (r.kind !== 'spacer' && hidden(r)) continue;
    if (folded.has(r.id) && r.collapsedCells) {
      const { collapsedCells, ...rest } = r;
      rows.push({ ...rest, cells: collapsedCells });
    } else rows.push(r);
  }
  return { ...report, rows };
}

/**
 * The export table's rows with every amount written as the report shows it in a number format
 * (Fonts & Numbers: separators, negatives, cents, thousands, zeros, $ sign). A PDF is a printed
 * copy of the report, so it uses these; CSV and Excel keep the plain amounts of reportToTable,
 * which a spreadsheet can add up.
 */
export function formattedTableRows(report: StdReport, fmt: NumberFormat): CellValue[][] {
  return reportToTable(report).rows.map((row) =>
    row.map((v, i) => {
      const type = report.columns[i]?.type;
      return type === 'money' || type === 'number' || type === 'percent' ? formatAmount(v, fmt, type).text : v;
    }),
  );
}

/**
 * Build the CSV text for a report (title line, blank line, header, rows, then its notes after a
 * blank line: a scheduled file of a report that was cut short says so, as the screen does).
 */
export function reportToCsv(report: StdReport): string {
  const t = reportToTable(report);
  // Always quoted, formula-safe (lib/csv.ts).
  const esc = (v: CellValue) => csvQuoted(v);
  const title = report.subtitle ? `${report.title} — ${report.subtitle}` : report.title;
  return [
    esc(title),
    '',
    t.columns.map((c) => esc(c.header)).join(','),
    ...withNoteRows(t.rows, report.notes).map((r) => r.map(esc).join(',')),
  ].join('\r\n');
}
