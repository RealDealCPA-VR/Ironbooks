/**
 * Gap fix B064, F48-12: seven menu screens had no how-to article (Mileage, Letters & Labels,
 * Attached documents, Leads, Calendar, To Do list, Reminders) and six had no "What is this page?"
 * help (Mileage, Letters & Labels, Attached documents, Fixed Assets, Error Review, Classes &
 * locations). Each now has both, and every label they quote is one the screen shows.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { PAGE_HELP, pageHelpFor } from '@/lib/pageHelp';
import { KB_ARTICLES, linksOf, searchArticles } from './index';

/** Page source with the HTML entities JSX needs turned back into the characters people see. */
const source = (rel: string) =>
  fs
    .readFileSync(path.join(process.cwd(), rel), 'utf8')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
const quoted = (s: string) => [...s.matchAll(/"([^"]+)"/g)].map((m) => m[1]);

/** Each screen and the files whose words its help may quote. */
const SCREEN_FILES: Record<string, string[]> = {
  '/mileage': ['app/mileage/page.tsx', 'app/invoices/page.tsx'],
  '/letters': ['app/letters/page.tsx'],
  '/attachments': ['app/attachments/page.tsx'],
  '/fixed-assets': ['app/fixed-assets/page.tsx'],
  '/errors': ['app/errors/page.tsx'],
  '/tracking': ['app/tracking/page.tsx'],
  '/leads': ['app/leads/page.tsx'],
  '/todos': ['app/todos/page.tsx'],
  '/calendar': ['app/calendar/page.tsx'],
  '/reminders': ['app/reminders/page.tsx', 'app/settings/PreferencePane.tsx'],
};
const onScreen = (route: string, label: string) => SCREEN_FILES[route].some((f) => source(f).includes(label));

describe('F48-12: "What is this page?" help', () => {
  const routes = ['/mileage', '/letters', '/attachments', '/fixed-assets', '/errors', '/tracking'];

  it('each screen has its own entry, short and plain like the others', () => {
    for (const r of routes) {
      const h = PAGE_HELP[r];
      expect(h, r).toBeTruthy();
      expect(pageHelpFor(r), r).toBe(h);
      expect(h.what.length, r).toBeLessThanOrEqual(200);
      expect(h.first.length, r).toBeLessThanOrEqual(130);
      expect((h.what.match(/[.!?](\s|$)/g) ?? []).length, r).toBeLessThanOrEqual(2);
    }
  });

  it('quotes only labels the screen shows', () => {
    let checked = 0;
    for (const r of routes) {
      for (const label of quoted(PAGE_HELP[r].first)) {
        expect(onScreen(r, label), `${r} quotes "${label}"`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(8);
  });
});

describe('F48-12: how-to articles', () => {
  const ARTICLE_FOR: Record<string, string> = {
    '/mileage': 'mileage',
    '/letters': 'letters-and-labels',
    '/attachments': 'attach-documents',
    '/leads': 'leads',
    '/todos': 'to-do-list',
    '/calendar': 'to-do-list',
    '/reminders': 'reminders',
  };

  it('every one of these screens has an article that opens it', () => {
    for (const [route, id] of Object.entries(ARTICLE_FOR)) {
      const a = KB_ARTICLES.find((x) => x.id === id);
      expect(a, id).toBeTruthy();
      expect(linksOf(a!).some((l) => l.href.split('?')[0] === route), `${id} links ${route}`).toBe(true);
    }
  });

  it('quotes only labels the screens show', () => {
    let checked = 0;
    for (const id of new Set(Object.values(ARTICLE_FOR))) {
      const a = KB_ARTICLES.find((x) => x.id === id)!;
      const routes = Object.entries(ARTICLE_FOR).filter(([, v]) => v === id).map(([r]) => r);
      for (const t of [...a.steps.map((s) => s.text), ...(a.notes ?? [])]) {
        for (const label of quoted(t)) {
          expect(routes.some((r) => onScreen(r, label)), `${id} quotes "${label}"`).toBe(true);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(20);
  });

  it('a question about the screen finds its article first', () => {
    const cases: [string, string][] = [
      ['How do I track my mileage?', 'mileage'],
      ['how do I print mailing labels', 'letters-and-labels'],
      ['how do I attach a document to an invoice', 'attach-documents'],
      ['how do I convert a lead to a customer', 'leads'],
      ['how do I add a to-do', 'to-do-list'],
      ['how do I turn off a reminder', 'reminders'],
    ];
    const wrong = cases.filter(([q, id]) => searchArticles(q)[0]?.article.id !== id).map(([q, id]) => `${q} -> ${searchArticles(q)[0]?.article.id} (wanted ${id})`);
    expect(wrong).toEqual([]);
  });
});
