/**
 * Gap audit F29-01 / F53-07 (batch B065). Help says the search box "finds any screen by its name"
 * and that search "reaches every screen" (lib/kb/articles.ts 'find-a-screen',
 * 'simple-advanced-menu'), but the page search knew only the menus: about 40 real screens (Trial
 * Balance, General Ledger, Cash Flow, the Accountant Center's tools, Statement Charges, Billing
 * Rate Levels, Units of Measure…) could not be found from the sidebar box, and the off-menu tools
 * not from Ctrl+K either. Eight Accountant Center tools had no menu entry or page help, and the
 * QuickBooks name "Client Data Review" pointed at Error Review although the real Client Data
 * Review exists.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { SEARCH_ONLY_DESTINATIONS, menuLabel, navGroups, searchPages } from './nav';
import { PAGE_HELP, pageHelpFor } from './pageHelp';
import { searchScreens } from './screenSearch';
import { KB_SCREENS } from '@/lib/kb';
import { DEFAULT_COMPANY_PREFERENCES, featureHiddenPaths } from '@/lib/preferences';
import { BUILTIN_ROLES, unionRoles, type PermissionSet } from '@/lib/permissions/model';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';

const APP = path.join(process.cwd(), 'app');
const CARDS = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);
const base = (href: string) => href.split('?')[0].split('#')[0];

/** Every page under app/ as an address, API routes left out. */
function pages(dir = APP, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (rel === '' && e.name === 'api') continue;
      out.push(...pages(path.join(dir, e.name), `${rel}/${e.name}`));
    } else if (e.name === 'page.tsx') out.push(rel || '/');
  }
  return out;
}

/**
 * Pages that are not screens to search for: redirects, sign-in and company-file gates, error
 * pages, the employee portal, and the two pages a report line opens (they need the line).
 */
const NOT_A_DESTINATION = new Set([
  '/', // sends to /dashboard or /login
  '/home', // the old name of /dashboard
  '/lists/todos', // the old To Do address
  '/login',
  '/damaged-file',
  '/forbidden',
  '/unlock',
  '/signup',
  '/reset-password',
  '/portal',
  '/portal/login',
  '/reports/open', // QuickZoom: a report line's source form
  '/reports/drilldown', // "What's behind this number": opened from a number on a report
]);

const ACCOUNTANT_TOOLS = [
  '/accountant/client-data-review',
  '/accountant/reclassify',
  '/accountant/working-trial-balance',
  '/accountant/batch-void',
  '/accountant/write-off',
  '/accountant/list-changes',
  '/accountant/fix-sales-tax',
  '/accountant/sales-tax-adjustment',
];

function perms(roleKey: string): PermissionSet {
  return unionRoles(BUILTIN_ROLES.filter((r) => r.key === roleKey)).permissions as PermissionSet;
}

describe('search reaches every screen (F29-01)', () => {
  it('the sidebar search box finds every screen under app/ by its own name', () => {
    const names = new Map<string, string>([
      ...KB_SCREENS.map((s) => [s.path, s.label] as [string, string]),
      ...SEARCH_ONLY_DESTINATIONS.map((d) => [d.path, d.label] as [string, string]),
    ]);
    const missed: string[] = [];
    for (const p of pages().filter((x) => !x.includes('[') && !NOT_A_DESTINATION.has(x))) {
      const name = names.get(p);
      if (!name) {
        missed.push(`${p} (no name)`);
        continue;
      }
      if (!searchScreens(name, { cards: CARDS }).some((r) => base(r.href) === p)) missed.push(`${p} ("${name}")`);
    }
    expect(missed).toEqual([]);
  });

  it('the exceptions are still pages (the list does not go stale)', () => {
    const all = new Set(pages());
    for (const p of NOT_A_DESTINATION) expect(all.has(p), p).toBe(true);
  });

  it("Ctrl+K's page search finds the screens no menu lists, by name, QuickBooks name and plain words", () => {
    const top = (q: string) => base(searchPages(q)[0]?.href ?? '');
    expect(top('reclassify')).toBe('/accountant/reclassify');
    expect(top('write off invoices')).toBe('/accountant/write-off');
    expect(top('units of measure')).toBe('/lists/uom');
    expect(top('retainage')).toBe('/invoices/retainage');
    expect(top('statement charges')).toBe('/invoices/statement-charges');
    expect(top('enter statement charges')).toBe('/invoices/statement-charges');
    expect(top('billing rate level list')).toBe('/lists/billing-rates');
    expect(top('change item prices')).toBe('/lists/item-prices');
    expect(top('send forms')).toBe('/invoices/send-forms');
    expect(top('what the ai posted')).toBe('/ai-posts');
    expect(top('client data review')).toBe('/accountant/client-data-review');
    // A menu page that answers to every word typed keeps the first place: "statement" is still
    // Reconcile's (the bank statement), with Statement Charges after it.
    const statement = searchPages('statement').map((r) => base(r.href));
    expect(statement[0]).toBe('/reconcile');
    expect(statement).toContain('/invoices/statement-charges');
    expect(base(searchPages('statement charge', { strict: true })[0]?.href ?? '')).toBe('/invoices/statement-charges');
    // Under the menu group of the page they are opened from.
    expect(searchPages('retainage')[0].group).toBe('Sales');
    expect(searchPages('units of measure')[0].group).toBe('Operations');
  });

  it('the sidebar search box finds reports by name, a report named in full first', () => {
    const top = (q: string) => base(searchScreens(q, { cards: CARDS })[0]?.href ?? '');
    expect(top('trial balance')).toBe('/reports/trial-balance');
    expect(top('general ledger')).toBe('/reports/general-ledger');
    expect(searchScreens('trial balance', { cards: CARDS })[0].group).toBe('Reports');
    expect(searchScreens('cash flow', { cards: CARDS }).some((r) => r.href === '/reports/cash-flow')).toBe(true);
    expect(searchScreens('voided', { cards: CARDS }).some((r) => r.href === '/reports/voided-deleted')).toBe(true);
    expect(searchScreens('a/p aging', { cards: CARDS }).some((r) => base(r.href).startsWith('/reports/') && /A\/P Aging/.test(r.label))).toBe(true);
    // Pages still come first when no report is named in full, and the list keeps its cap.
    expect(base(searchScreens('pay bills', { cards: CARDS })[0].href)).toBe('/pay-bills');
    expect(searchScreens('balance', { cards: CARDS }).length).toBeLessThanOrEqual(8);
    const seen = searchScreens('profit and loss', { cards: CARDS }).map((r) => base(r.href));
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('offers only what this person may open and what is switched on', () => {
    const sales = perms('sales');
    expect(searchScreens('trial balance', { cards: CARDS, permissions: sales }).some((r) => r.href.includes('trial-balance'))).toBe(false);
    expect(searchPages('reclassify', { permissions: sales }).some((r) => r.href.startsWith('/accountant/reclassify'))).toBe(false);
    const uomOff = featureHiddenPaths({ ...DEFAULT_COMPANY_PREFERENCES, unitsOfMeasureEnabled: false });
    expect(searchScreens('units of measure', { cards: CARDS, hiddenPaths: uomOff }).some((r) => r.href === '/lists/uom')).toBe(false);
    // A catalog report of a feature switched off (payroll) is not offered either.
    const payrollOff = { ...DEFAULT_COMPANY_PREFERENCES, payrollEnabled: false };
    const hidden = featureHiddenPaths(payrollOff);
    const isPayrollSummary = (r: { label: string }) => /^payroll summary/i.test(r.label);
    expect(searchScreens('payroll summary', { cards: CARDS, company: payrollOff, hiddenPaths: hidden }).some(isPayrollSummary)).toBe(false);
    expect(searchScreens('payroll summary', { cards: CARDS }).some(isPayrollSummary)).toBe(true);
  });

  it('each search-only screen is still linked from the page it is opened from', () => {
    for (const d of SEARCH_ONLY_DESTINATIONS) {
      expect(fs.existsSync(path.join(APP, ...d.path.split('/').filter(Boolean), 'page.tsx')), d.path).toBe(true);
      const src = fs.readFileSync(path.join(APP, ...d.via.split('/').filter(Boolean), 'page.tsx'), 'utf8');
      expect(src.includes(`'${d.path}'`) || src.includes(`"${d.path}"`), `${d.via} links to ${d.path}`).toBe(true);
      expect(navGroups.some((g) => g.links.some((l) => l.path === d.via)), `${d.via} is on the menu`).toBe(true);
    }
  });

  it('the sidebar search box uses it', () => {
    const shell = fs.readFileSync(path.join(process.cwd(), 'components', 'AppShell.tsx'), 'utf8');
    expect(shell).toMatch(/searchScreens\(q, \{[^}]*cards: REPORT_CARDS/);
  });
});

describe("the Accountant Center's tools on the menu (F53-07)", () => {
  const admin = navGroups.find((g) => g.heading === 'Admin')!.links;

  it('every tool on the Accountant Center is on the menu, with its own page help', () => {
    const center = fs.readFileSync(path.join(APP, 'accountant', 'page.tsx'), 'utf8');
    const tools = [...center.matchAll(/href: '(\/accountant\/[a-z-]+)'/g)].map((m) => m[1]);
    expect(tools.length).toBeGreaterThanOrEqual(11);
    const onMenu = new Set(navGroups.flatMap((g) => g.links.map((l) => l.path)));
    for (const t of tools) expect(onMenu.has(t), t).toBe(true);
    for (const t of ACCOUNTANT_TOOLS) {
      expect(admin.some((l) => l.path === t), t).toBe(true);
      const help = pageHelpFor(t);
      expect(help, t).not.toBeNull();
      // Its own help, not the help of another page.
      expect(help!.title.length, t).toBeGreaterThan(3);
    }
    // Short and plain, as every page help is (lib/nav.simple.test.ts).
    for (const t of ACCOUNTANT_TOOLS) {
      const h = PAGE_HELP[t];
      expect(h, t).toBeTruthy();
      expect(h.what.length, t).toBeLessThanOrEqual(200);
      expect(h.first.length, t).toBeLessThanOrEqual(130);
      expect((h.what.match(/[.!?](\s|$)/g) ?? []).length, t).toBeLessThanOrEqual(2);
    }
    expect(pageHelpFor('/accountant/reclassify')!.title).toBe('Reclassify Transactions');
    expect(pageHelpFor('/accountant/client-data-review')!.what).toMatch(/clean-up/);
  });

  it('"Client Data Review" names the real Client Data Review, not Error Review', () => {
    const all = navGroups.flatMap((g) => g.links);
    const errors = all.find((l) => l.path === '/errors')!;
    expect(errors.qb).not.toBe('Client Data Review');
    expect(menuLabel(errors, true)).toBe('Error Review');
    const named = all.filter((l) => l.qb === 'Client Data Review');
    expect(named.map((l) => l.path)).toEqual(['/accountant/client-data-review']);
    expect(menuLabel(named[0], true)).toBe('Client Data Review');
    // QuickBooks names on (the default): the menu shows QuickBooks' own words for the tools.
    expect(menuLabel(admin.find((l) => l.path === '/accountant/write-off')!, true)).toBe('Write Off Invoices');
    expect(menuLabel(admin.find((l) => l.path === '/accountant/reclassify')!, true)).toBe('Reclassify Transactions');
  });

  it('the menu tools follow the roles: a sales clerk does not see them', () => {
    const sales = perms('sales');
    for (const t of ['/accountant/reclassify', '/accountant/working-trial-balance', '/accountant/client-data-review']) {
      expect(searchPages(pageHelpFor(t)!.title, { permissions: sales }).some((r) => base(r.href) === t), t).toBe(false);
    }
  });
});
