/**
 * Gap audit batch B045, the pure report helpers (lib/reports/types.ts):
 *  - F41-04: a report's CSV (the one a schedule saves and emails) ends with its notes, so a file of
 *    a report that was cut short says so.
 *  - F56-11: a collapsed report exports collapsed (the rows the viewer draws), and a PDF prints the
 *    amounts in the Fonts & Numbers format while CSV and Excel keep plain amounts.
 */
import { describe, expect, it } from 'vitest';
import { collapseReportRows, collapsibleRowIds, formattedTableRows, reportToCsv, reportToTable, type StdReport } from './types';
import { DEFAULT_NUMBER_FORMAT } from './format';

/** A Trial Balance shaped like the engine's: Utilities with two sub-accounts, then Rent. */
const TB: StdReport = {
  key: 'trial-balance',
  title: 'Trial Balance',
  subtitle: 'As of January 31, 2026',
  columns: [
    { key: 'label', header: '' },
    { key: 'debit', header: 'Debit', type: 'money' },
    { key: 'credit', header: 'Credit', type: 'money' },
  ],
  rows: [
    { id: 'tb:a:util', depth: 0, kind: 'section', collapseKind: 'account', cells: { label: 'Utilities', debit: null, credit: null }, collapsedCells: { label: 'Utilities', debit: '1500.00', credit: null } },
    { id: 'tb:a:gas', parentId: 'tb:a:util', depth: 1, kind: 'data', cells: { label: 'Gas', debit: '1000.00', credit: null } },
    { id: 'tb:a:water', parentId: 'tb:a:util', depth: 1, kind: 'data', cells: { label: 'Water', debit: '500.00', credit: null } },
    { id: 'tb:a:util:total', depth: 0, kind: 'subtotal', totalOf: 'tb:a:util', cells: { label: 'Total Utilities', debit: '1500.00', credit: null } },
    { id: 'tb:a:rent', depth: 0, kind: 'data', cells: { label: 'Rent', debit: null, credit: '-1234567.8' } },
    { id: 'sp', depth: 0, kind: 'spacer', cells: {} },
    { id: 'tb:total', depth: 0, kind: 'grand', cells: { label: 'TOTAL', debit: '1500.00', credit: '0.00' } },
  ],
  notes: ['Only the first 50,000 lines were included.', 'Only the first 50,000 lines were included.', ' '],
};

describe('reportToCsv ends with the report notes (F41-04)', () => {
  it('a blank line, then one line per note, deduplicated', () => {
    const lines = reportToCsv(TB).split('\r\n');
    expect(lines.slice(-2)).toEqual(['', '"Only the first 50,000 lines were included."']);
    expect(lines.filter((l) => l.includes('50,000'))).toHaveLength(1);
  });

  it('a report without notes ends with its last row, as before', () => {
    const lines = reportToCsv({ ...TB, notes: undefined }).split('\r\n');
    expect(lines.at(-1)).toBe('"TOTAL","1500.00","0.00"');
  });

  it('a note that looks like a formula is made safe like every other cell', () => {
    const lines = reportToCsv({ ...TB, notes: ['=HYPERLINK("x")'] }).split('\r\n');
    expect(lines.at(-1)!.startsWith('"=')).toBe(false);
  });
});

describe('collapsed rows in exports (F56-11)', () => {
  it('Collapse rows folds the sub-account roll-ups the viewer folds', () => {
    expect(collapsibleRowIds(TB)).toEqual(['tb:a:util']);
  });

  it('a collapsed heading shows its rolled-up amounts; its sub-accounts and total are left out', () => {
    const folded = collapseReportRows(TB, collapsibleRowIds(TB));
    expect(reportToTable(folded).rows).toEqual([
      ['Utilities', '1500.00', null],
      ['Rent', null, '-1234567.8'],
      ['TOTAL', '1500.00', '0.00'],
    ]);
    // Already folded: nothing on it folds again.
    expect(folded.rows[0].collapsedCells).toBeUndefined();
    expect(collapsibleRowIds(folded)).toEqual([]);
    // The report itself is not changed.
    expect(TB.rows).toHaveLength(7);
  });

  it('nothing collapsed: the report as it is', () => {
    expect(collapseReportRows(TB, new Set())).toBe(TB);
    expect(reportToTable(collapseReportRows(TB, [])).rows).toHaveLength(6);
  });

  it('rows nested deeper under a collapsed heading are left out too', () => {
    const deep: StdReport = {
      ...TB,
      rows: [
        ...TB.rows.slice(0, 2),
        { id: 'tb:a:gas:meter', parentId: 'tb:a:gas', depth: 2, kind: 'data', cells: { label: 'Meter', debit: '1.00', credit: null } },
        ...TB.rows.slice(2),
      ],
    };
    expect(reportToTable(collapseReportRows(deep, ['tb:a:util'])).rows.map((r) => String(r[0]).trim())).toEqual(['Utilities', 'Rent', 'TOTAL']);
  });
});

describe('the PDF prints amounts in the number format; CSV and Excel keep plain amounts (F56-11)', () => {
  it('formats money cells only', () => {
    const fmt = { ...DEFAULT_NUMBER_FORMAT, negative: 'parens' as const, hideZero: true };
    expect(formattedTableRows(TB, fmt).slice(-2)).toEqual([
      ['Rent', '', '(1,234,567.80)'],
      ['TOTAL', '1,500.00', ''],
    ]);
    expect(formattedTableRows(TB, { ...DEFAULT_NUMBER_FORMAT, divideBy1000: true, withoutCents: true }).at(-2)).toEqual(['Rent', '', '-1,235']);
  });

  it('the plain table is unchanged', () => {
    expect(reportToTable(TB).rows.at(-2)).toEqual(['Rent', null, '-1234567.8']);
  });
});
