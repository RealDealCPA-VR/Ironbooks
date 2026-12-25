/**
 * Phase 2A Reports UX verification tests:
 *  - P0-2 Print CSS keeps data-cell buttons visible while hiding chrome/icon buttons & resetting sticky scroll.
 *  - P0-4 Expanded REPORT_FAMILIES, REPORT_ACTIONS reclassify links, carryCompatibleParams, & alias searchReports.
 *  - P0-5 Active filter chips, advanced filter counts, and explicit default-override handling in reportRegistry.
 *  - P0-1 / P0-3 / P1-1 / P1-2 Structural wiring checks (DrilldownView 2-level back chain, StdReportTable backHref &
 *    GL single-row localText, ReportToolbar param-preserving basisNav, bespoke URL-state pages).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { CATALOG_BY_KEY, REPORT_ACTIONS, carryCompatibleParams, relatedReports } from '@/lib/reports/catalog';
import { searchReports } from '@/lib/reports/reportSearch';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { countActiveAdvancedFilters, describeActiveFilters } from '@/app/reports/_components/ReportFilters';

const ROOT = process.cwd();
const read = (...p: string[]) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const cards = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);

describe('P0-2: Print stylesheet preserves clickable transaction data cells', () => {
  it('keeps main table td/th buttons visible unless .print-hidden and disables sticky/scroll clipping', () => {
    const css = read('app', 'reports', 'print.css');
    expect(css).toContain('main table td button:not(.print-hidden)');
    expect(css).toContain('display: inline !important');
    expect(css).toContain('[data-report-scroll]');
    expect(css).toContain('max-height: none !important');
    expect(css).toContain('position: static !important');
  });
});

describe('P0-4: Report families, reclassify actions, compatible param carry-over, and alias search', () => {
  it('connects all core financial, accountant, A/R, and A/P families', () => {
    expect(relatedReports('profit-loss').map((r) => r.key)).toEqual(
      expect.arrayContaining(['profit-loss-detail', 'profit-loss-by-month', 'profit-loss-prev-year', 'pl-by-class']),
    );
    expect(relatedReports('balance-sheet').map((r) => r.key)).toEqual(
      expect.arrayContaining(['balance-sheet-summary', 'balance-sheet-detail', 'balance-sheet-prev-year', 'balance-sheet-by-period']),
    );
    expect(relatedReports('general-ledger').map((r) => r.key)).toEqual(
      expect.arrayContaining(['trial-balance', 'transaction-detail-by-account', 'journal']),
    );
    expect(relatedReports('ar-aging-summary').map((r) => r.key)).toEqual(
      expect.arrayContaining(['ar-aging-detail', 'open-invoices', 'collections-report']),
    );
    expect(relatedReports('ap-aging-summary').map((r) => r.key)).toEqual(
      expect.arrayContaining(['ap-aging-detail', 'unpaid-bills-detail']),
    );
  });

  it('adds Reclassify in Accountant Tool action on GL & detail reports', () => {
    for (const key of ['general-ledger', 'transaction-detail-by-account', 'profit-loss-detail', 'balance-sheet-detail']) {
      expect(REPORT_ACTIONS[key]?.some((a) => a.href === '/accountant/reclassify'), key).toBe(true);
    }
  });

  it('carries compatible dates, basis, and class across sibling reports and translates to -> asOf', () => {
    expect(
      carryCompatibleParams('profit-loss-by-month', {
        dates: 'last_quarter',
        basis: 'cash',
        classId: 'cls-1',
        sortBy: 'amount',
      }),
    ).toEqual({ dates: 'last_quarter', basis: 'cash', classId: 'cls-1' });

    // Range report -> asOf report carries `to` as `asOf`, drops incompatible `this_month_to_date` macro if needed
    expect(
      carryCompatibleParams('balance-sheet', {
        from: '2026-01-01',
        to: '2026-03-31',
        basis: 'cash',
      }),
    ).toEqual({ asOf: '2026-03-31', basis: 'cash' });

    // Basis is omitted if target report does not support basis switching
    expect(
      carryCompatibleParams('statement-of-cash-flows', {
        from: '2026-01-01',
        to: '2026-03-31',
        basis: 'cash',
      }),
    ).toEqual({ from: '2026-01-01', to: '2026-03-31' });
  });

  it('matches common accounting shorthand aliases in searchReports', () => {
    const find = (q: string) => searchReports(q, { cards, limit: 10 }).map((r) => r.label);
    expect(find('gl')).toContain('General Ledger');
    expect(find('pl')).toEqual(expect.arrayContaining(['Profit & Loss']));
    expect(find('pnl')).toEqual(expect.arrayContaining(['Profit & Loss']));
    expect(find('bs')).toEqual(expect.arrayContaining(['Balance Sheet']));
    expect(find('tb')).toContain('Trial Balance');
    expect(find('ar aging')).toContain('A/R Aging Summary');
    expect(find('ap aging')).toContain('A/P Aging Summary');
    expect(find('cf')).toEqual(expect.arrayContaining(['Statement of Cash Flows']));
    expect(searchReports('p', { cards })).toEqual([]);
  });
});

describe('P0-5: Active filter chip summaries & default-override handling', () => {
  it('counts hidden advanced filters and builds human-readable active filter chips', () => {
    const params = {
      dates: 'this_month',
      accountId: 'a1',
      txnType: 'check',
      cleared: 'uncleared',
      memo: 'rent',
      classId: 'c1',
    };
    expect(countActiveAdvancedFilters(params)).toBe(4);
    const chips = describeActiveFilters(params, {
      accounts: [{ id: 'a1', name: '6100 Rent', section: 'expense' }],
      customers: [],
      vendors: [],
      classes: [{ id: 'c1', name: 'West' }],
      items: [],
      employees: [],
      jobs: [],
      budgets: [],
      vehicles: [],
    });
    expect(chips).toEqual([
      { key: 'accountId', label: 'Account', value: '6100 Rent' },
      { key: 'classId', label: 'Class', value: 'West' },
      { key: 'txnType', label: 'Type', value: 'Check / Expense' },
      { key: 'cleared', label: 'Cleared', value: 'Not cleared' },
      { key: 'memo', label: 'Memo', value: '“rent”' },
    ]);
  });

  it('respects explicit columns=total and compare=none overrides in reportRegistry', () => {
    const src = read('lib', 'services', 'reportRegistry.ts');
    expect(src).toContain("compare: p.compare ?? 'prev_year'");
    expect(src).toContain("columns: p.columns ?? 'month'");
    expect(src).not.toContain("p.compare !== 'none' ? p.compare : 'prev_year'");
    expect(src).not.toContain("p.columns !== 'total' ? p.columns : 'month'");
  });
});

describe('P0-1 / P0-3 / P1 wiring invariants across report components & bespoke pages', () => {
  it('DrilldownView preserves 2-level backHref on source links & EntryDetailModal and uses deterministic push', () => {
    const src = read('app', 'reports', '_components', 'DrilldownView.tsx');
    expect(src).toContain('const currentHref = `/reports/drilldown');
    expect(src).toContain('sourceRefLink(t.sourceRef, t.entryId, currentHref)');
    expect(src).toContain('back={currentHref}');
    expect(src).not.toContain('router.back()');
    expect(src).toContain('<ReportToolbar');
  });

  it('StdReportTable supports top-level backHref, wraps cellHref with withBackHref, and avoids GL single-row API storm', () => {
    const src = read('app', 'reports', '_components', 'StdReportTable.tsx');
    expect(src).toContain('const effectiveBackHref = explain?.backHref ?? backHref ?? null');
    expect(src).toContain('withBackHref(rawCellHref, effectiveBackHref)');
    expect(src).toContain('apiUrl={single ? undefined : drilldownApiUrl(');
    expect(src).toContain('localText={single ? singleText(r) : undefined}');
    expect(src).toContain('data-row-id={r.id}');
    expect(src).toContain('<TransactionDrawer');
  });

  it('StdReportView passes backHref to ReportWhyChanged, marks filter form for LeaveGuard, and avoids double print title', () => {
    const src = read('app', 'reports', '_components', 'StdReportView.tsx');
    expect(src).toContain('suppressHeaderBanner');
    expect(src).toContain('data-filter-form=""');
    expect(src).toContain('backHref={backHref}');
    expect(src).toContain('useReportViewState');
    expect(src).toContain('useReportWindowTitle');
  });

  it('every catalog key referenced in REPORT_ACTIONS exists in CATALOG_BY_KEY', () => {
    for (const key of Object.keys(REPORT_ACTIONS)) {
      expect(CATALOG_BY_KEY[key], key).toBeDefined();
    }
  });
});
