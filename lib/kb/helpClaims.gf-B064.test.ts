/**
 * Gap fix B064: what the how-to articles promise must be what the app does.
 *
 * F21-03: Help says search "reaches every screen" and that the menu search box "finds any screen"
 * by its name or its QuickBooks name, and that Ctrl+K finds a report by its name.
 * F21-07: articles quoted labels the screens do not show ("show tax due through", "Did checks
 * print OK?", "to be printed" on a check, "Bcc me") and a Ctrl+O that works only before a company
 * is open.
 * F21-12: the QuickBooks names article pointed at docs/guide/quickbooks-names.md, which the
 * installed app does not have; Help & Glossary now shows the list (components/QuickBooksNames.tsx).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { navGroups, searchPages } from '@/lib/nav';
import { PAGE_HELP } from '@/lib/pageHelp';
import { FIELD_META } from '@/lib/preferenceFields';
import { searchReports } from '@/lib/reports/reportSearch';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { KB_ARTICLES, quickBooksNameScreens } from './index';
import { renderQuickBooksNames } from './render';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
const article = (id: string) => {
  const a = KB_ARTICLES.find((x) => x.id === id);
  expect(a, id).toBeTruthy();
  return a!;
};
const text = (id: string) => JSON.stringify(article(id));
const base = (href: string) => href.split(/[?#]/)[0];
const menuBox = (q: string) => searchPages(q, { limit: 8 }).map((r) => base(r.href));
const cards = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards).map((c) => ({ href: c.href, name: c.name, description: c.description }));

// F21-03 is made true by the wiring of gap audit F29-01 (lib/screenSearch.ts for the sidebar box,
// SEARCH_ONLY_DESTINATIONS in lib/nav.ts for the screens no menu lists; lib/nav.searchReach.gap.test.ts
// checks every screen under app/). These two check the parts of the promise that test leaves out.
describe('F21-03: what search finds, as the help says', () => {
  it('page search finds every screen of the All menus by its name and by its QuickBooks name', () => {
    const missed: string[] = [];
    for (const g of navGroups) {
      for (const l of g.links) {
        if (!menuBox(l.label).includes(l.path)) missed.push(`${l.label} -> ${l.path}`);
        if (l.qb && !menuBox(l.qb).includes(l.path)) missed.push(`QuickBooks "${l.qb}" -> ${l.path}`);
      }
    }
    expect(missed).toEqual([]);
  });

  it('Ctrl+K finds a report that only the Report Center lists, by its name', () => {
    for (const [q, href] of [
      ['trial balance', '/reports/trial-balance'],
      ['general ledger', '/reports/general-ledger'],
      ['statement of cash flows', '/reports/cash-flow'],
      ['sales by customer summary', '/reports/sales-by-customer'],
    ] as const) {
      expect(searchReports(q, { cards })[0]?.href, q).toBe(href);
    }
    expect(text('find-a-report')).toContain('Press Ctrl+K and type it');
  });
});

describe('F21-07: the labels the articles quote are the ones on the screens', () => {
  it('Pay Sales Tax: "Show sales tax due through"', () => {
    expect(read('app/sales-tax/page.tsx')).toMatch(/>Show sales tax due through<\/Label>/);
    expect(text('sales-tax')).toContain('\\"Show sales tax due through\\"');
    expect(PAGE_HELP['/sales-tax'].first).toContain('"Show sales tax due through"');
  });

  it('Print Checks: "Did check(s) print OK?"', () => {
    expect(read('app/print-checks/page.tsx')).toContain('title="Did check(s) print OK?"');
    expect(text('print-checks')).toContain('\\"Did check(s) print OK?\\"');
    expect(PAGE_HELP['/print-checks'].first).toContain('"Did check(s) print OK?"');
  });

  it('Write Checks: "Print later", not "to be printed"', () => {
    expect(read('app/expenses/page.tsx')).toContain('Print later (number assigned when printed)');
    expect(text('write-check')).toContain('\\"Print later\\"');
    expect(text('write-check')).not.toMatch(/to be printed/i);
    expect(article('print-checks').summary).toContain('"Print later"');
  });

  it('My Preferences: the Bcc setting by its own name', () => {
    const label = FIELD_META.bccMe.label;
    expect(label).toBe('Send me a copy (Bcc) of every form I email');
    expect(article('email-print-forms').notes?.some((n) => n.includes(`"${label}"`))).toBe(true);
  });

  it('Ctrl+O opens a company only while none is open', () => {
    const main = read('electron/main.js');
    const start = main.indexOf('function buildStartMenu(');
    const end = main.indexOf('\nfunction ', start + 1);
    expect(start).toBeGreaterThan(0);
    // The only Open-company accelerator is in the menu shown while no company is open.
    const uses = [...main.matchAll(/accelerator: 'CmdOrCtrl\+O'/g)].map((m) => m.index!);
    expect(uses.length).toBe(1);
    expect(uses[0] > start && (end < 0 || uses[0] < end)).toBe(true);
    expect(text('company-file')).toContain('(Ctrl+O while no company is open)');
  });

  it('no article or page help quotes the old labels', () => {
    const all = JSON.stringify(KB_ARTICLES) + JSON.stringify(PAGE_HELP);
    for (const old of ['Did checks print OK?', 'show tax due through', 'Bcc me', '(Ctrl+O)']) expect(all, old).not.toContain(old);
  });
});

describe('F21-12: the QuickBooks names list is in the app', () => {
  it('no article sends people to the docs folder, which the installed app does not have', () => {
    for (const a of KB_ARTICLES) expect(JSON.stringify(a), a.id).not.toMatch(/docs\/guide\/|docs\/[\w-]+\.md/);
  });

  it('the article points to Help & Glossary, where the list is', () => {
    const a = article('quickbooks-names');
    expect(a.notes?.join(' ')).toMatch(/Help & Glossary lists every QuickBooks screen name/);
    expect(a.steps.some((s) => s.link?.href === '/help#qb-names')).toBe(true);
    const page = read('app/help/page.tsx');
    expect(page).toContain('id="qb-names"');
    expect(page).toContain('<QuickBooksNames />');
  });

  it('Help shows the same list as docs/guide/quickbooks-names.md', () => {
    const rows = quickBooksNameScreens();
    expect(rows.length).toBeGreaterThan(50);
    const md = renderQuickBooksNames()
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| In QuickBooks'));
    expect(md.length).toBe(rows.length);
    rows.forEach((s, i) => expect(md[i], s.path).toContain(`\`${s.path}\``));
    expect(rows.find((s) => s.qb === 'Write Checks')?.path).toBe('/expenses');
  });
});
