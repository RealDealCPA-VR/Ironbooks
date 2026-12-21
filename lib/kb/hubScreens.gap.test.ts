/**
 * Gap audit F21-02: about 35 screens (the Accountant Center's tools, Retainage, Statement Charges,
 * Billing Rate Levels, Trial Balance, General Ledger, Cash Flow and most of the Report Center) were
 * unknown to the knowledge base, so Ask AI dropped every link a model wrote to them
 * (aiAssistant.keepKnownLinks) and could not say where they are. They are reached from a menu page
 * (a hub), not from the menu: lib/kb now knows them (HUB_SCREENS, the Report Center's cards), with
 * where they are opened from.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { HUB_SCREENS, KB_ROUTES, KB_SCREENS, isKnownRoute, menuPath, searchKb } from './index';
import { keepKnownLinks } from '@/lib/services/aiAssistant';

const ROOT = process.cwd();
const APP = path.join(ROOT, 'app');

/** Every page under app/ as an address ('/reports/trial-balance'), API routes left out. */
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
 * Pages that are not screens to send anyone to: redirects to another screen, sign-in and
 * company-file gates, error pages, the employee portal, and QuickZoom from a report line.
 */
const NOT_A_SCREEN = new Set([
  '/', // sends to /dashboard or /login
  '/home', // the old name of /dashboard; redirects there
  '/lists/todos', // the old To Do address; redirects to /todos
  '/reports/open', // QuickZoom: opens a report line's source form
  '/damaged-file',
  '/forbidden',
  '/unlock',
  '/signup',
  '/reset-password',
  '/portal',
  '/portal/login',
]);

describe('every screen is known to the knowledge base', () => {
  it('each page under app/ is a known route, apart from redirects, gates and addresses with an id', () => {
    const unknown = pages()
      .filter((p) => !p.includes('[') && !NOT_A_SCREEN.has(p))
      .filter((p) => !KB_ROUTES.has(p));
    expect(unknown).toEqual([]);
  });

  it('the allowed exceptions are still pages (the list does not go stale)', () => {
    const all = new Set(pages());
    for (const p of NOT_A_SCREEN) expect(all.has(p), p).toBe(true);
  });

  it('each hub screen is still linked from its hub page', () => {
    for (const h of HUB_SCREENS) {
      const src = fs.readFileSync(path.join(APP, ...h.via.split('/').filter(Boolean), 'page.tsx'), 'utf8');
      expect(src.includes(`'${h.path}'`) || src.includes(`"${h.path}"`), `${h.via} links to ${h.path}`).toBe(true);
    }
  });

  it('hub screens and Report Center reports say what they are for and where they are opened', () => {
    const byPath = new Map(KB_SCREENS.map((s) => [s.path, s]));
    expect(byPath.get('/invoices/statement-charges')).toMatchObject({ label: 'Statement Charges', group: 'Other', via: '/invoices' });
    expect(byPath.get('/reports/trial-balance')?.what).toMatch(/debit and credit balances/);
    // The Accountant Center's tools are on the Admin menu now (gap audit F53-07), so they keep
    // that place rather than the hub's.
    expect(byPath.get('/accountant/reclassify')).toMatchObject({ label: 'Reclassify transactions', group: 'Admin' });
    expect(menuPath('/accountant/reclassify')).toBe('Admin › Reclassify transactions');
    expect(menuPath('/reports/trial-balance')).toBe('Reports › Report Center › Trial Balance');
    expect(menuPath('/lists/billing-rates')).toBe('Operations › Lists › Billing Rate Levels');
    expect(menuPath('/invoices/retainage')).toBe('Sales › Invoices › Retainage');
    // A catalog report's address is the one page for the whole catalog, not a screen of its own.
    expect(KB_SCREENS.some((s) => s.path.startsWith('/reports/std/'))).toBe(false);
    // Menu screens keep their own place.
    expect(menuPath('/invoices?new=1')).toBe('Sales › Invoices');
    expect(menuPath('/login')).toBeNull();
  });
});

describe('Ask AI can link to them', () => {
  it('keeps a link a model writes to a hub screen (it used to become plain text)', () => {
    const all = () => true;
    for (const p of ['/reports/trial-balance', '/reports/general-ledger', '/reports/cash-flow', '/accountant/reclassify', '/accountant/write-off', '/accountant/batch-void', '/accountant/working-trial-balance', '/reports/schedules', '/invoices/retainage', '/invoices/statement-charges', '/lists/billing-rates']) {
      expect(isKnownRoute(p), p).toBe(true);
      expect(keepKnownLinks(`Open [it](${p}).`, all), p).toBe(`Open [it](${p}).`);
    }
    // Still only for people who may open it.
    expect(keepKnownLinks('Open [Trial Balance](/reports/trial-balance).', (p) => p !== '/reports/trial-balance')).toBe('Open Trial Balance.');
  });

  it('the help lookup offers a hub screen named in the question, where it is, and only if it may be opened', () => {
    const tb = searchKb('how do I run a trial balance');
    expect(tb.screens[0]).toMatchObject({ href: '/reports/trial-balance', menu: 'Reports › Report Center › Trial Balance' });
    expect(tb.screens[0].what).toMatch(/debit and credit/);
    expect(searchKb('how do I reclassify transactions').screens[0]).toMatchObject({ href: '/accountant/reclassify' });
    expect(searchKb('where do I write off invoices').screens[0]).toMatchObject({ href: '/accountant/write-off' });
    expect(searchKb('show me the statement of cash flows').screens.some((s) => s.href === '/reports/cash-flow')).toBe(true);
    expect(searchKb('how do I run a trial balance', { canOpen: (p) => p !== '/reports/trial-balance' }).screens.some((s) => s.href === '/reports/trial-balance')).toBe(false);
    // A question that names no hub screen gets the menu pages as before.
    expect(searchKb('finance charges').screens[0]).toMatchObject({ href: '/finance-charges' });
  });
});
