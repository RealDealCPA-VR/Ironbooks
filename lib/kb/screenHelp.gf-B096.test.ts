/**
 * Gap fix B096.
 *
 * F21-05: seventeen menu screens had no help of any kind: no "What is this page?" entry and no
 * how-to link, so their rows in docs/guide/screens.md were blank (Accountant Center, Companies,
 * Currencies, Document Numbers, FIFO, Inventory Sites, Transfer Inventory, Landed Cost, Lists,
 * Clean Up Lists, Payroll Item Reports, Payroll Tax, Transaction Log; Attached documents, Expense
 * Reports, Letters & Labels and Mileage got theirs from earlier batches). Each now has its own page
 * help, and the tools beside the Lists page have theirs, so none of them shows the Lists help.
 *
 * F57-07: nothing told people that a currency has one current rate (no rates by date) or what
 * Home Currency Adjustment does. The Currencies help and the new "multi-currency" article say so.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, SUB_PAGE_HELP, pageHelpFor } from '@/lib/pageHelp';
import { navGroups } from '@/lib/nav';
import { KB_ARTICLES, KB_SCREENS, linksOf, searchArticles } from './index';

/** Source with the HTML entities JSX needs turned back into the characters people see. */
const source = (rel: string) =>
  fs
    .readFileSync(path.join(process.cwd(), rel), 'utf8')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

/** Each screen and the files whose words its help may quote. */
const SCREEN_FILES: Record<string, string[]> = {
  '/accountant': ['app/accountant/page.tsx'],
  '/companies': ['app/companies/page.tsx'],
  '/currencies': ['app/currencies/page.tsx', 'app/currencies/HomeCurrencyAdjustment.tsx', 'app/settings/MultiCurrencyPreference.tsx'],
  '/doc-numbers': ['app/doc-numbers/page.tsx'],
  '/fifo': ['app/fifo/page.tsx'],
  '/inventory-sites': ['app/inventory-sites/page.tsx'],
  '/inventory-transfers': ['app/inventory-transfers/page.tsx'],
  '/landed-cost': ['app/landed-cost/page.tsx'],
  '/lists': ['app/lists/page.tsx', 'components/lists/SimpleListEditor.tsx'],
  '/lists/cleanup': ['app/lists/cleanup/page.tsx'],
  '/lists/multiple': ['app/lists/multiple/page.tsx'],
  '/lists/uom': ['app/lists/uom/page.tsx'],
  '/lists/item-prices': ['app/lists/item-prices/page.tsx'],
  '/payroll-forms/reports': ['app/payroll-forms/reports/page.tsx'],
  '/payroll-tax': ['app/payroll-tax/page.tsx'],
  '/transaction-log': ['app/transaction-log/page.tsx'],
};
const onScreen = (route: string, label: string) => SCREEN_FILES[route].some((f) => source(f).includes(label));

/** The seventeen menu screens the audit found with no help at all. */
const NO_HELP_BEFORE = [
  '/accountant', '/attachments', '/companies', '/currencies', '/doc-numbers', '/expense-reports', '/fifo',
  '/inventory-sites', '/inventory-transfers', '/landed-cost', '/letters', '/lists', '/lists/cleanup', '/mileage',
  '/payroll-forms/reports', '/payroll-tax', '/transaction-log',
];
const NEW_PAGE_HELP = Object.keys(SCREEN_FILES).filter((p) => p !== '/lists/uom' && p !== '/lists/item-prices');

describe('F21-05: every menu screen the audit listed explains itself', () => {
  const onMenu = new Set(navGroups.flatMap((g) => g.links.map((l) => l.path)));

  it('each is a menu screen with its own "What is this page?" help', () => {
    for (const p of NO_HELP_BEFORE) {
      expect(onMenu.has(p), p).toBe(true);
      const h = pageHelpFor(p);
      expect(h, p).not.toBeNull();
      expect(h, p).toBe(PAGE_HELP[p]);
    }
  });

  it('the generated screens list has what each is for and the first step (no blank cells)', () => {
    for (const p of NO_HELP_BEFORE) {
      const s = KB_SCREENS.find((x) => x.path === p);
      expect(s, p).toBeTruthy();
      expect(s!.what?.trim().length ?? 0, p).toBeGreaterThan(20);
      expect(s!.first?.trim().length ?? 0, p).toBeGreaterThan(10);
    }
  });

  it('the new help is short and plain like the rest', () => {
    for (const p of Object.keys(SCREEN_FILES)) {
      const h = PAGE_HELP[p] ?? SUB_PAGE_HELP[p];
      expect(h, p).toBeTruthy();
      expect(h.what.length, p).toBeLessThanOrEqual(200);
      expect(h.first.length, p).toBeLessThanOrEqual(130);
      expect((h.what.match(/[.!?](\s|$)/g) ?? []).length, p).toBeLessThanOrEqual(2);
    }
    for (const p of NEW_PAGE_HELP) expect(Object.prototype.hasOwnProperty.call(PAGE_HELP, p), p).toBe(true);
  });

  it('quotes only labels the screen shows', () => {
    let checked = 0;
    for (const p of Object.keys(SCREEN_FILES)) {
      const h = PAGE_HELP[p] ?? SUB_PAGE_HELP[p];
      for (const text of [h.what, h.first, ...(h.more ?? [])]) {
        for (const label of quoted(text)) {
          expect(onScreen(p, label), `${p} quotes "${label}"`).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(15);
  });

  it('no page under /lists shows the Lists help, now that /lists has some', () => {
    const lists = pageHelpFor('/lists')!;
    expect(lists.title).toBe('Lists');
    const dir = path.join(process.cwd(), 'app', 'lists');
    const subPages = fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, 'page.tsx')))
      .map((e) => `/lists/${e.name}`)
      // The old To Do address only redirects to /todos.
      .filter((p) => !/redirect\('\/todos'\)/.test(fs.readFileSync(path.join(dir, p.slice('/lists/'.length), 'page.tsx'), 'utf8')));
    expect(subPages).toEqual(expect.arrayContaining(['/lists/billing-rates', '/lists/cleanup', '/lists/item-prices', '/lists/multiple', '/lists/uom']));
    for (const p of subPages) expect(pageHelpFor(p), p).not.toBe(lists);
    expect(pageHelpFor('/lists/uom')!.title).toBe('Units of Measure');
    expect(pageHelpFor('/lists/item-prices')!.title).toBe('Change Item Prices');
  });

  it('the Inventory Sites help does not say the screen never changes the books', () => {
    // Its Adjust Quantity tab posts the change in inventory value to an adjustment account; only
    // moving stock between sites leaves the books alone.
    expect(source('app/inventory-sites/page.tsx')).toMatch(/inventory value goes to the adjustment account/);
    const h = PAGE_HELP['/inventory-sites'];
    expect(h.what).not.toMatch(/sites track quantities only|never change your books/);
    expect(h.what).toMatch(/moving stock between sites never changes your books/);
  });

  it('the Accountant Center help does not hide its tools’ own help', () => {
    expect(pageHelpFor('/accountant')!.title).toBe('Accountant Center');
    for (const p of ['/accountant/reclassify', '/accountant/batch-enter', '/accountant/period-copy']) {
      expect(pageHelpFor(p), p).not.toBe(PAGE_HELP['/accountant']);
    }
  });
});

describe('F57-07: what multi-currency does is written down', () => {
  it('the Currencies help says there is one current rate per currency and names Home Currency Adjustment', () => {
    const h = pageHelpFor('/currencies')!;
    expect(h.title).toBe('Currencies');
    expect(h.what).toMatch(/one current rate/);
    expect(h.what).toMatch(/no history of rates by date/);
    expect(h.first).toContain('"Home Currency Adjustment"');
    expect(h.more?.join(' ')).toMatch(/Exchange Gain\/Loss/);
    expect(h.more?.join(' ')).toMatch(/reverses the next day/);
  });

  const article = KB_ARTICLES.find((a) => a.id === 'multi-currency');

  it('has a how-to article that opens Currencies and Preferences', () => {
    expect(article).toBeTruthy();
    expect(article!.go?.href).toBe('/currencies');
    const hrefs = linksOf(article!).map((l) => l.href);
    expect(hrefs).toEqual(expect.arrayContaining(['/currencies', '/settings']));
    const text = [article!.summary, ...article!.steps.map((s) => s.text), ...(article!.notes ?? [])].join(' ');
    expect(text).toMatch(/one current rate/);
    expect(text).toMatch(/no history of rates by date/);
    expect(text).toMatch(/Home Currency Adjustment posts the unrealized gain or loss/);
    expect(text).toMatch(/reverses the next day/);
  });

  it('the article quotes only labels those screens show', () => {
    const files = SCREEN_FILES['/currencies'];
    let checked = 0;
    for (const t of [...article!.steps.map((s) => s.text), ...(article!.notes ?? [])]) {
      for (const label of quoted(t)) {
        expect(files.some((f) => source(f).includes(label)), `quotes "${label}"`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(5);
  });

  it('a question about currencies finds it first', () => {
    const cases = [
      'how do I use more than one currency',
      'what does home currency adjustment do',
      'how do I invoice a customer in euros',
      'where do I set the exchange rate',
      'foreign currency',
    ];
    const wrong = cases.filter((q) => searchArticles(q)[0]?.article.id !== 'multi-currency').map((q) => `${q} -> ${searchArticles(q)[0]?.article.id}`);
    expect(wrong).toEqual([]);
  });
});
