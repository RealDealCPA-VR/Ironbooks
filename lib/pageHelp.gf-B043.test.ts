/**
 * Gap audit F36-09: Jobs and Estimate Follow-up, both on the Customers menu, had no "What is this
 * page?" help (pageHelpFor gave null). Each now has its own entry, short and plain like the
 * others, quoting only labels its screen shows. The rest of the finding was done earlier and is
 * checked here so it stays done: Print & Send Forms, Statement Charges and Retainage have their
 * own help (F21-04), not the Invoices help, and the page search finds them under their QuickBooks
 * names (F29-01).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, SUB_PAGE_HELP, pageHelpFor } from './pageHelp';
import { navGroups, searchPages } from './nav';
import { KB_SCREENS } from '@/lib/kb';

/** Page source with the HTML entities JSX needs turned back into the characters people see. */
const source = (rel: string) =>
  fs
    .readFileSync(path.join(process.cwd(), rel), 'utf8')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

const SCREENS: Record<string, string> = {
  '/jobs': 'app/jobs/page.tsx',
  '/estimates-followup': 'app/estimates-followup/page.tsx',
};

describe('F36-09: page help for Jobs and Estimate Follow-up', () => {
  it('each is a menu screen with its own entry, short and plain like the others', () => {
    const menu = navGroups.flatMap((g) => g.links.map((l) => l.path));
    for (const route of Object.keys(SCREENS)) {
      expect(menu, route).toContain(route);
      const h = PAGE_HELP[route];
      expect(h, route).toBeTruthy();
      expect(pageHelpFor(route), route).toBe(h);
      expect(h.what.length, route).toBeLessThanOrEqual(200);
      expect(h.first.length, route).toBeLessThanOrEqual(130);
      expect((h.what.match(/[.!?](\s|$)/g) ?? []).length, route).toBeLessThanOrEqual(2);
    }
  });

  it('quotes only labels the screen shows', () => {
    let checked = 0;
    for (const [route, file] of Object.entries(SCREENS)) {
      const text = source(file);
      for (const label of quoted(PAGE_HELP[route].first)) {
        expect(text.includes(label), `${route} quotes "${label}"`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(2);
    // Named without quotes, but still words the screens show.
    expect(source(SCREENS['/jobs'])).toContain('Job P&L');
    expect(source(SCREENS['/estimates-followup'])).toContain('Expiring Within 7 Days');
  });

  it('the help reaches the knowledge base screen list', () => {
    for (const route of Object.keys(SCREENS)) {
      const s = KB_SCREENS.find((x) => x.path === route);
      expect(s?.what, route).toBe(PAGE_HELP[route].what);
      expect(s?.first, route).toBe(PAGE_HELP[route].first);
    }
  });
});

describe('F36-09: the invoice sub-screens (done earlier, kept)', () => {
  const SUBS: Array<[string, string]> = [
    ['/invoices/send-forms', 'Print Forms'],
    ['/invoices/statement-charges', 'Enter Statement Charges'],
    ['/invoices/retainage', 'Retainage'],
  ];

  it('each has its own help, not the Invoices help', () => {
    for (const [route] of SUBS) {
      const h = pageHelpFor(route);
      expect(h, route).toBeTruthy();
      expect(h, route).not.toBe(PAGE_HELP['/invoices']);
      expect(h, route).toBe(PAGE_HELP[route] ?? SUB_PAGE_HELP[route]);
    }
  });

  it('the page search finds each by its QuickBooks name', () => {
    for (const [route, name] of SUBS) {
      expect(searchPages(name).map((r) => r.href.split('?')[0]), name).toContain(route);
    }
  });
});
