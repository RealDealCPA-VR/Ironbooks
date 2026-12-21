/**
 * Gap fix B054.
 *  - F41-11: Scheduled Reports (/reports/schedules) was reachable only from a Report Center card
 *    and a link on Saved reports. It had no menu entry, no help of its own on the menu and no
 *    how-to article. It is now on the Reports menu (sidebar and desktop), with its own page help
 *    and an article.
 *  - F16-08: the guide and three app messages sent people to "Company > System Accounts", but the
 *    screen is under Setup in the sidebar, and no Company menu lists it. They now say Setup, the
 *    heading the menu really uses (as the open-items import already did).
 *  - F29-03 (already fixed by B065): "Client Data Review" names the real Client Data Review in the
 *    sidebar and in the desktop Accountant menu alike.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { navGroups, menuLabel, searchPages } from './nav';
import { PAGE_HELP, SUB_PAGE_HELP, pageHelpFor } from './pageHelp';
import { KB_ARTICLES, linksOf, menuPath, searchArticles, searchKb } from '@/lib/kb';
import { BUILTIN_ROLES, unionRoles, type PermissionSet } from '@/lib/permissions/model';

const require = createRequire(import.meta.url);
const { MENU_SECTIONS } = require('../electron/menuRoutes.js');

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
/** Page source with the HTML entities JSX needs turned back into the characters people see. */
const pageText = (rel: string) => read(rel).replace(/&ldquo;|&rdquo;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

type MenuItem = { label?: string; route?: string };
const desktopMenu = (label: string): MenuItem[] => MENU_SECTIONS.find((s: { label: string }) => s.label === label).items;

function perms(roleKey: string): PermissionSet {
  return unionRoles(BUILTIN_ROLES.filter((r) => r.key === roleKey)).permissions as PermissionSet;
}

/** The sidebar heading a page sits under. */
function headingOf(p: string): string | undefined {
  return navGroups.find((g) => g.links.some((l) => l.path === p))?.heading;
}

describe('F41-11: Scheduled Reports has a menu entry, page help and a how-to', () => {
  const SCHEDULES = '/reports/schedules';
  const PAGE = 'app/reports/schedules/page.tsx';

  it('is on the Reports menu, in the sidebar and in the desktop app', () => {
    expect(headingOf(SCHEDULES)).toBe('Reports');
    expect(menuPath(SCHEDULES)).toBe('Reports › Report schedules');
    expect(desktopMenu('Reports').some((i) => i.route === SCHEDULES && i.label === 'Scheduled Reports')).toBe(true);
    // No QuickBooks name is claimed for it, so both menu styles show its own name.
    const link = navGroups.flatMap((g) => g.links).find((l) => l.path === SCHEDULES)!;
    expect(menuLabel(link, true)).toBe('Report schedules');
    expect(menuLabel(link, false)).toBe('Report schedules');
  });

  it('has its own page help (not the Report Center’s), listed once, quoting only what the page shows', () => {
    const h = pageHelpFor(SCHEDULES)!;
    expect(h).toBe(PAGE_HELP[SCHEDULES]);
    expect(h.title).toBe('Scheduled Reports');
    expect(h).not.toBe(pageHelpFor('/reports'));
    expect(Object.prototype.hasOwnProperty.call(SUB_PAGE_HELP, SCHEDULES)).toBe(false);
    const src = pageText(PAGE);
    for (const label of quoted(h.first)) expect(src.includes(label), label).toBe(true);
  });

  it('has a how-to article that opens it and quotes only labels the screens show', () => {
    const a = KB_ARTICLES.find((x) => x.id === 'schedule-reports')!;
    expect(a).toBeTruthy();
    expect(a.go?.href).toBe(SCHEDULES);
    expect(linksOf(a).map((l) => l.href)).toContain('/reports/memorized');
    const src = pageText(PAGE);
    let checked = 0;
    for (const t of [...a.steps.map((s) => s.text), ...(a.notes ?? [])]) {
      for (const label of quoted(t)) {
        expect(src.includes(label), `"${label}"`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(7);
    // The Memorize button it names is the one the report viewer shows.
    expect(read('app/reports/_components/StdReportView.tsx')).toContain("'Memorize'");
  });

  it('a question about it finds the article and the screen; other report questions keep theirs', () => {
    for (const q of ['how do I schedule a report', 'can I email a report automatically every month', 'run a report automatically']) {
      expect(searchArticles(q)[0]?.article.id, q).toBe('schedule-reports');
    }
    expect(searchKb('scheduled reports').screens[0]).toMatchObject({ href: SCHEDULES, menu: 'Reports › Report schedules' });
    expect(searchArticles('how do I memorize a report')[0]?.article.id).toBe('find-a-report');
    expect(searchArticles('memorized transactions')[0]?.article.id).not.toBe('schedule-reports');
  });

  it('is found by the page search, only by people who may open it', () => {
    expect(searchPages('scheduled reports')[0]?.href).toBe(SCHEDULES);
    expect(searchPages('report schedules')[0]?.href).toBe(SCHEDULES);
    expect(searchPages('scheduled reports', { permissions: perms('sales') }).some((r) => r.href === SCHEDULES)).toBe(false);
    // Words other pages own keep their page: "schedule" is still the Calendar (QuickBooks'
    // meaning, lib/nav.retest3.qa.test.ts), with the report schedules listed after it.
    expect(searchPages('schedule')[0]?.href).toBe('/calendar');
    expect(searchPages('schedule').some((r) => r.href === SCHEDULES)).toBe(true);
    expect(searchPages('memorized transactions')[0]?.href.split('?')[0]).toBe('/recurring');
  });
});

describe('F16-08: System Accounts is named where the menu has it', () => {
  // The guide, the architecture notes and every message the app shows that names the screen's
  // place. openItemsImport.ts already said Setup and is checked so it stays that way.
  const FILES = [
    'MIGRATION.md',
    'ARCHITECTURE.md',
    'lib/services/accounts.ts',
    'lib/services/prefAccounts.ts',
    'lib/services/qbStarterChart.ts',
    'lib/services/openItemsImport.ts',
  ];

  it('the screen is under Setup in the sidebar, and no Company menu lists it', () => {
    expect(headingOf('/system-accounts')).toBe('Setup');
    expect(desktopMenu('Company').some((i) => i.route === '/system-accounts')).toBe(false);
  });

  it('every "<menu> > System Accounts" in the guide and the app messages names that heading', () => {
    const heading = headingOf('/system-accounts');
    const wrong: string[] = [];
    let seen = 0;
    for (const f of FILES) {
      for (const m of read(f).matchAll(/(\w+)\s*(?:>|→|›)\s*System Accounts/g)) {
        seen++;
        if (m[1] !== heading) wrong.push(`${f}: "${m[0]}"`);
      }
    }
    expect(wrong).toEqual([]);
    expect(seen).toBeGreaterThanOrEqual(8);
  });
});

describe('F29-03: one page answers to "Client Data Review"', () => {
  it('the sidebar and the desktop Accountant menu open the same Client Data Review', () => {
    const named = navGroups.flatMap((g) => g.links).filter((l) => l.qb === 'Client Data Review' || l.label === 'Client Data Review');
    expect(named.map((l) => l.path)).toEqual(['/accountant/client-data-review']);
    const desktop = desktopMenu('Accountant').find((i) => i.label === 'Client Data Review');
    expect(desktop?.route).toBe('/accountant/client-data-review');
    expect(searchPages('client data review')[0]?.href.split('?')[0]).toBe('/accountant/client-data-review');
  });
});
