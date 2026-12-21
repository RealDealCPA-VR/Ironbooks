/**
 * Gap audit B041: the Accountant Center's report links.
 *
 *  - A memorized report linked to /reports/<type>?memorized=<id>. There is no such page for a
 *    Report Builder report or for most standard reports, and nothing reads ?memorized=, so the
 *    saved settings were never applied. The links are now the Memorized Report List's own
 *    (/reports/std/<key>?<saved settings>&mem=<id>, /reports/builder?mem=<id>).
 *  - The Adjusting Journal Entries report is in the Accountant reports list (PARITY I9).
 *
 * The page is rendered for real; only the request context, the summary and the router are stubbed.
 */
import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { CATALOG_BY_KEY } from '@/lib/reports/catalog';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock('@/lib/context', () => ({ getPageContext: vi.fn(async () => ({ db: {}, companyId: 'co-1', userId: 'u-1' })) }));
vi.mock('@/lib/services/accountant/accountantCenter', () => ({
  accountantCenterSummary: vi.fn(async () => ({
    reconciliationStatus: [],
    memorizedReports: [
      { id: 'mr-std', name: 'Monthly P&L', reportType: 'profit-loss', params: { dates: 'this_month', basis: 'cash' } },
      { id: 'mr-custom', name: 'Builder report', reportType: 'custom', params: {} },
      { id: 'mr-aje', name: 'Year-end AJEs', reportType: 'adjusting-journal-entries', params: { from: '2026-01-01', to: '2026-12-31' } },
    ],
    closingDate: null,
    salesTaxOwed: '0.00',
    unreviewedListChanges: 0,
    lastReview: null,
  })),
}));

const ROOT = process.cwd();

async function renderPage(): Promise<string> {
  const { default: AccountantCenterPage } = await import('@/app/accountant/page');
  return renderToStaticMarkup(await AccountantCenterPage());
}

/** Each link of the rendered page: its text and href (entities decoded). */
function linksOf(html: string): { text: string; href: string }[] {
  return [...html.matchAll(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map(([, href, inner]) => ({
    href: href.replace(/&amp;/g, '&'),
    text: inner.replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim(),
  }));
}

/** True when an in-app path opens a real page: a page.tsx folder, or a catalog standard report. */
function opensAPage(href: string): boolean {
  const base = href.split(/[?#]/)[0];
  const std = /^\/reports\/std\/([^/]+)$/.exec(base);
  if (std) return Boolean(CATALOG_BY_KEY[decodeURIComponent(std[1])]);
  return fs.existsSync(path.join(ROOT, 'app', ...base.split('/').filter(Boolean), 'page.tsx'));
}

describe('Accountant Center report links', () => {
  it('opens a memorized report with its saved settings, the same way the Memorized Report List does', async () => {
    const links = linksOf(await renderPage());
    const byText = (t: string) => links.find((l) => l.text === t)?.href;

    const pl = new URL(byText('Monthly P&L')!, 'http://x');
    expect(pl.pathname).toBe('/reports/std/profit-loss');
    expect(pl.searchParams.get('dates')).toBe('this_month');
    expect(pl.searchParams.get('basis')).toBe('cash');
    expect(pl.searchParams.get('mem')).toBe('mr-std');

    expect(byText('Builder report')).toBe('/reports/builder?mem=mr-custom');

    const aje = new URL(byText('Year-end AJEs')!, 'http://x');
    expect(aje.pathname).toBe('/reports/std/adjusting-journal-entries');
    expect(aje.searchParams.get('from')).toBe('2026-01-01');
    expect(aje.searchParams.get('mem')).toBe('mr-aje');

    // Nothing links to the old, unread parameter.
    expect(links.some((l) => l.href.includes('memorized='))).toBe(false);
  });

  it('lists the Adjusting Journal Entries report among the Accountant reports', async () => {
    const links = linksOf(await renderPage());
    expect(links.find((l) => l.text === 'Adjusting Journal Entries')?.href).toBe('/reports/std/adjusting-journal-entries');
  });

  it('links only to pages that exist', async () => {
    const links = linksOf(await renderPage());
    expect(links.length).toBeGreaterThan(15);
    const broken = links.filter((l) => !opensAPage(l.href)).map((l) => `${l.text} -> ${l.href}`);
    expect(broken).toEqual([]);
  });
});
