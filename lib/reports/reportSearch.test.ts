/**
 * Gap audit (B007): "Where is the report I need?" says "Know its name, or its QuickBooks name?
 * Press Ctrl+K and type it", but the command bar searched only the menu pages: Trial Balance,
 * General Ledger, Scheduled Reports and most of the catalog were not found, and "trial balance"
 * led to the Conversion Report Card. searchReports finds them by name.
 */
import { describe, expect, it } from 'vitest';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { canUseActivity } from '@/lib/permissions/pageAccess';
import { canOpenHref } from '@/lib/commands/actions';
import { REPORT_CATALOG, reportActivity, reportFeatureOff } from './catalog';
import { searchReports } from './reportSearch';

const cards = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);
const find = (q: string, opts: Parameters<typeof searchReports>[1] = {}) => searchReports(q, { cards, ...opts });

describe('searchReports', () => {
  it('finds Trial Balance by its name, as the whole name typed, on its own page', () => {
    const [top] = find('trial balance');
    expect(top).toMatchObject({ label: 'Trial Balance', href: '/reports/trial-balance', exact: true });
    // The same report is not offered twice (its card and its catalog entry).
    expect(find('Trial Balance').filter((r) => r.label === 'Trial Balance')).toHaveLength(1);
  });

  it.each([
    ['general ledger', 'General Ledger'],
    ['scheduled reports', 'Scheduled Reports'],
    ['1099 summary', '1099 Summary'],
    ['customer statements', 'Customer Statements'],
    ['profit & loss standard', 'Profit & Loss Standard'],
    ['transaction list by date', 'Transaction List by Date'],
    ['audit trail', 'Audit Trail'],
  ])('"%s" finds %s, named in full', (q, label) => {
    const [top] = find(q);
    expect(top?.label).toBe(label);
    expect(top?.exact).toBe(true);
  });

  it('every report of the catalog and every Report Center card is found by its own name', () => {
    // Found as itself, or as the Report Center card of the same name ("Balance Sheet — Prev Year
    // Comparison" opens the catalog's "Balance Sheet Prev Year Comparison").
    const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    for (const e of REPORT_CATALOG.filter((x) => !x.hidden)) {
      expect(find(e.title).some((r) => r.href === `/reports/std/${e.key}` || words(r.label) === words(e.title)), e.title).toBe(true);
    }
    for (const c of cards) expect(find(c.name).some((r) => r.href === c.href || r.label === c.name), c.name).toBe(true);
  });

  it('a start of a name or a word of it finds reports, not named in full', () => {
    const general = find('general led');
    expect(general[0]).toMatchObject({ label: 'General Ledger', exact: false });
    expect(find('ar aging').map((r) => r.label)).toContain('A/R Aging Summary');
    expect(find('aging').length).toBeGreaterThan(1);
    expect(find('p')).toEqual([]);
    expect(find('zzz nothing')).toEqual([]);
  });

  it('leaves out what the person may not open, as the Report Center does', () => {
    // No Accountant & Taxes reports: the catalog's Trial Balance is hidden; the card's page is
    // checked by the page rules the caller passes.
    const perms = { reports_financial: ['view'], 'reports_financial.company': ['view'] } as Record<string, readonly string[]>;
    const res = find('trial balance', {
      canOpen: (href) => canOpenHref(href, perms) && href !== '/reports/trial-balance',
      canView: (e) => canUseActivity(perms, reportActivity(e), 'view'),
    });
    expect(res.map((r) => r.label)).not.toContain('Trial Balance');
    expect(find('profit & loss standard', { canView: (e) => canUseActivity(perms, reportActivity(e), 'view') })[0]?.label).toBe(
      'Profit & Loss Standard',
    );
  });

  it('a report of a feature switched off is not offered', () => {
    const noPayroll = { payrollEnabled: false } as Parameters<typeof reportFeatureOff>[1];
    const off = (e: (typeof REPORT_CATALOG)[number]) => reportFeatureOff(e, noPayroll);
    expect(find('payroll detail').map((r) => r.label)).toContain('Payroll Detail');
    expect(find('payroll detail', { off }).map((r) => r.label)).not.toContain('Payroll Detail');
    // A card that opens a catalog report of that feature goes too.
    expect(find('employee earnings summary', { off }).map((r) => r.label)).not.toContain('Employee Earnings Summary');
  });
});
