/**
 * Gap audit F29-06: Preferences > Desktop View "Show Statements and Statement Charges on the Home
 * page" promised a Statement Charges Home icon that did not exist, and its help said statements
 * "stay in the menus" though Statement Charges is in no menu. The icon now sits beside Statements
 * in the Customers section, the switch shows and hides the two together, and the help names the
 * places each page stays reachable (checked here against those places).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { HOME_WORKFLOW, allWorkflowHrefs, filterWorkflow } from './homeWorkflow';
import { homeIconHiddenHrefs, resolveCompanyPreferences } from './preferences';
import { FIELD_META } from './preferenceFields';
import { SEARCH_ONLY_DESTINATIONS, searchPages } from './nav';
import { searchReports } from './reports/reportSearch';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';

const ROOT = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/** The Customers extras a company sees, filtered as app/dashboard/page.tsx allowedWorkflowHrefs does. */
function customerExtras(settings: Record<string, unknown>): string[] {
  const off = homeIconHiddenHrefs(resolveCompanyPreferences(settings));
  const allowed = new Set(allWorkflowHrefs().filter((h) => !off.has(h.split('?')[0])));
  const customers = filterWorkflow(HOME_WORKFLOW, (h) => allowed.has(h)).find((s) => s.id === 'customers');
  return (customers?.extras ?? []).map((s) => s.label);
}

describe('Statement Charges on the Home page (F29-06)', () => {
  it('the Customers section has a Statement Charges icon right before Statements', () => {
    const extras = HOME_WORKFLOW.find((s) => s.id === 'customers')!.extras!;
    const i = extras.findIndex((s) => s.label === 'Statement Charges');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(extras[i]).toMatchObject({ href: '/invoices/statement-charges', icon: 'statement-charges' });
    expect(extras[i].hint).toBeTruthy();
    expect(extras[i + 1]?.label).toBe('Statements');
  });

  it('the icon has its own picture in the diagram', () => {
    expect(read('components/HomeWorkflow.tsx')).toMatch(/'statement-charges':\s*ScrollText/);
  });

  it('the Desktop View switch shows and hides both icons together, and nothing else', () => {
    expect(customerExtras({})).toEqual(['Sales Receipts', 'Statement Charges', 'Statements', 'Refunds & Credits']);
    expect(customerExtras({ homeShowStatements: false })).toEqual(['Sales Receipts', 'Refunds & Credits']);
    // The other two switches leave both icons alone.
    expect(customerExtras({ homeShowSalesReceipts: false, homeShowBills: false })).toEqual([
      'Statement Charges',
      'Statements',
      'Refunds & Credits',
    ]);
  });

  it('the help names where each page stays, and those places do lead to it', () => {
    const help = FIELD_META.homeShowStatements.help ?? '';
    expect(help).not.toMatch(/stay in the menus/);
    expect(help).toMatch(/Statements stay in the Report Center and the Customers menu/);
    expect(help).toMatch(/Statement Charges on the Invoices page/);
    expect(help).toMatch(/search finds both/);

    // Statements: a Report Center card, the desktop Customers menu, and the command bar's report search.
    const cards = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);
    expect(cards.some((c) => c.href === '/reports/statements')).toBe(true);
    expect(read('electron/menuRoutes.js')).toMatch(/label: 'Create Statements', route: '\/reports\/statements'/);
    expect(searchReports('customer statements', { cards })[0]?.href).toBe('/reports/statements');

    // Statement Charges: the link on the invoice list, and the page search.
    expect(read('app/invoices/page.tsx')).toContain('href="/invoices/statement-charges"');
    expect(SEARCH_ONLY_DESTINATIONS.some((d) => d.path === '/invoices/statement-charges')).toBe(true);
    expect(searchPages('statement charges')[0]?.href.split('?')[0]).toBe('/invoices/statement-charges');
  });
});
