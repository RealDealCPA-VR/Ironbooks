/**
 * Targeted unit tests for Phase 2A Shell, Navigation, Command Palette, ReturnNav,
 * WindowList, Search widening, and Electron context-menu improvements.
 */
import { describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import {
  ONE_SHOT_PARAMS,
  WINDOW_TITLE_EVENT,
  reopenHref,
  setWindowTitle,
  visitWindow,
} from '@/lib/windowList';
import { registerReturnHref, reportTitleForPath, returnLabelFor } from '@/lib/returnNav';
import { parseCommand } from '@/lib/commands/grammar';
import { parseAmountQuery } from '@/app/api/search/queries';
import { buildResults } from '@/app/api/search/results';

const require = createRequire(import.meta.url);
const { contextMenuTemplate } = require('../electron/spelling.js');

describe('WindowList & dynamic window title contract', () => {
  it('strips one-shot params (new, prefill, mem) while preserving date/filter query params', () => {
    expect(ONE_SHOT_PARAMS).toContain('mem');
    expect(ONE_SHOT_PARAMS).toContain('new');
    expect(ONE_SHOT_PARAMS).toContain('prefill');
    expect(reopenHref('/reports/std/profit-loss?mem=abc123&new=1&prefill=x&from=2026-01-01')).toBe(
      '/reports/std/profit-loss?from=2026-01-01',
    );
  });

  it('tracks custom report titles and date params across window visits', () => {
    const first = visitWindow([], '/reports/std/profit-loss?from=2026-01-01', 'Q1 Board P&L');
    expect(first[0].href).toBe('/reports/std/profit-loss?from=2026-01-01');
    const second = visitWindow(first, '/reports/std/profit-loss?from=2026-04-01', 'Q2 Board P&L');
    expect(second).toHaveLength(1);
    expect(second[0].href).toBe('/reports/std/profit-loss?from=2026-04-01');
    expect(second[0].label).toBe('Q2 Board P&L');
  });

  it('setWindowTitle dispatches WINDOW_TITLE_EVENT and preserves company suffix on document.title', () => {
    const dispatched: Array<{ label: string }> = [];
    const origWin = globalThis.window;
    const origDoc = globalThis.document;
    const target = new EventTarget();
    target.addEventListener(WINDOW_TITLE_EVENT, (e) => {
      dispatched.push((e as CustomEvent<{ label: string }>).detail);
    });
    const fakeDoc = { title: 'Ironbooks — Old Page — Acme Corp' };
    Object.defineProperty(globalThis, 'window', { value: target, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'document', { value: fakeDoc, configurable: true, writable: true });
    try {
      setWindowTitle('1000 · Checking Register');
      expect(dispatched).toEqual([{ label: '1000 · Checking Register' }]);
      expect(fakeDoc.title).toBe('Ironbooks — 1000 · Checking Register — Acme Corp');
    } finally {
      Object.defineProperty(globalThis, 'window', { value: origWin, configurable: true, writable: true });
      Object.defineProperty(globalThis, 'document', { value: origDoc, configurable: true, writable: true });
    }
  });
});

describe('returnNav report titles & register context preservation', () => {
  it('resolves exact titles for standard catalog reports, slug routes, and drilldowns', () => {
    expect(reportTitleForPath('/reports/std/profit-loss')).toBe('Profit & Loss Standard');
    expect(reportTitleForPath('/reports/std/ar-aging-detail')).toBe('A/R Aging Detail');
    expect(reportTitleForPath('/reports/profit-loss')).toBe('Profit & Loss');
    expect(reportTitleForPath('/reports/general-ledger')).toBe('General Ledger');
    expect(reportTitleForPath('/reports/drilldown', '?report=balance-sheet&accountId=1')).toBe('Balance Sheet Standard Drilldown');
    expect(reportTitleForPath('/reports/drilldown', '')).toBe('Report Drilldown');
    expect(reportTitleForPath('/invoices')).toBeNull();
  });

  it('produces exact Back labels for reports, Find, Audit Trail, and Accountant screens', () => {
    expect(returnLabelFor('/reports/std/general-ledger?from=2026-01-01')).toBe('Back to General Ledger');
    expect(returnLabelFor('/reports/drilldown?report=trial-balance')).toBe('Back to Trial Balance Drilldown');
    expect(returnLabelFor('/find?amount=250')).toBe('Back to Find');
    expect(returnLabelFor('/audit-trail')).toBe('Back to Audit Trail');
    expect(returnLabelFor('/transaction-log')).toBe('Back to Transaction Log');
    expect(returnLabelFor('/accountant/working-trial-balance')).toBe('Back to Working Trial Balance');
  });

  it('preserves search and sortBy in registerReturnHref', () => {
    expect(
      registerReturnHref('acct-9', { from: '2026-01-01', to: '2026-12-31', search: 'rent', sortBy: 'date', entryId: 'e-1' }),
    ).toBe('/registers/acct-9?from=2026-01-01&to=2026-12-31&entry=e-1&search=rent&sortBy=date');
  });
});

describe('Command bar register jump grammar', () => {
  it.each([
    ['register checking', 'register checking'],
    ['use register 1000', 'register 1000'],
    ['open register business savings', 'register business savings'],
    ['checking register', 'register checking'],
    ['go to checking register', 'register checking'],
    ['open 1010 checking register', 'register 1010 checking'],
  ])('parses "%s" as navigate to register target "%s"', (input: string, target: string) => {
    const res = parseCommand(input);
    expect(res).toEqual({ kind: 'navigate', target });
  });
});

describe('Global search widening (queries & results)', () => {
  it('parses negative and accounting-parenthesized amount queries', () => {
    expect(parseAmountQuery('-45.20')).toBe('45.20');
    expect(parseAmountQuery('-$1,234.50')).toBe('1234.50');
    expect(parseAmountQuery('(45.20)')).toBe('45.20');
    expect(parseAmountQuery('($1,234.50)')).toBe('1234.50');
    expect(parseAmountQuery('$(99.99)')).toBe('99.99');
  });

  it('builds Expense, Deposit, Transfer, Bill Payment, Vendor Credit hits with descriptions and Account registerHref', () => {
    const items = buildResults({
      acct: [{ id: 'a-1', code: '1000', name: 'Checking', type: 'asset' }],
      exp: [{ id: 'e-1', reference: '1044', payee: 'Staples', total: '84.50', date: '2026-03-01', memo: 'Printer paper' }],
      dep: [{ id: 'd-1', total: '1500.00', date: '2026-03-02', memo: 'Stripe payout' }],
      trf: [{ id: 't-1', amount: '500.00', date: '2026-03-03', memo: 'Reserve transfer' }],
      bp: [{ id: 'bp-1', reference: '2001', party: 'Globex', amount: '320.00', date: '2026-03-04' }],
      vc: [{ id: 'vc-1', ref: 'VC-9', party: 'Globex', total: '75.00', date: '2026-03-05', memo: 'Damaged box' }],
    });

    const acct = items.find((r) => r.type === 'Account');
    expect(acct?.href).toBe('/accounts?focus=a-1');
    expect(acct?.registerHref).toBe('/registers/a-1');
    expect(acct?.description).toBe('Asset');

    const exp = items.find((r) => r.type === 'Expense');
    expect(exp?.href).toBe('/expenses?focus=e-1');
    expect(exp?.label).toContain('1044');
    expect(exp?.description).toContain('2026-03-01');
    expect(exp?.description).toContain('Printer paper');

    const dep = items.find((r) => r.type === 'Deposit');
    expect(dep?.href).toBe('/deposits?focus=d-1');
    expect(dep?.description).toContain('Stripe payout');

    const trf = items.find((r) => r.type === 'Transfer');
    expect(trf?.href).toBe('/transfers?open=t-1');

    const bp = items.find((r) => r.type === 'Bill Payment');
    expect(bp?.href).toBe('/pay-bills?open=bp-1');
    expect(bp?.description).toContain('Globex');

    const vc = items.find((r) => r.type === 'Vendor Credit');
    expect(vc?.href).toBe('/vendor-credits?focus=vc-1');
  });
});

describe('Electron context menu navigation & Open Link in New Window', () => {
  it('appends Back, Forward, Refresh, and Open Link in New Window only when callbacks are provided', () => {
    const replace = vi.fn();
    const addToDictionary = vi.fn();
    const openInNewWindow = vi.fn();
    const back = vi.fn();
    const forward = vi.fn();
    const refresh = vi.fn();

    const tpl = contextMenuTemplate(
      { linkURL: 'http://localhost:47831/reports/profit-loss', isEditable: false },
      { replace, addToDictionary, openInNewWindow, back, forward, refresh, canGoBack: true, canGoForward: false },
    );

    const openItem = tpl.find((i: { label?: string }) => i.label === 'Open Link in New Window');
    const backItem = tpl.find((i: { label?: string }) => i.label === 'Back');
    const fwdItem = tpl.find((i: { label?: string }) => i.label === 'Forward');
    const refItem = tpl.find((i: { label?: string }) => i.label === 'Refresh');

    expect(openItem).toBeDefined();
    expect(backItem?.enabled).toBe(true);
    expect(fwdItem?.enabled).toBe(false);
    expect(refItem).toBeDefined();

    openItem.click();
    expect(openInNewWindow).toHaveBeenCalledWith('http://localhost:47831/reports/profit-loss');
    backItem.click();
    expect(back).toHaveBeenCalled();
    refItem.click();
    expect(refresh).toHaveBeenCalled();
  });

  it('omits navigation items inside editable inputs', () => {
    const tpl = contextMenuTemplate(
      { isEditable: true },
      { replace: vi.fn(), addToDictionary: vi.fn(), back: vi.fn(), forward: vi.fn(), refresh: vi.fn() },
    );
    expect(tpl.some((i: { label?: string }) => i.label === 'Back')).toBe(false);
    expect(tpl.some((i: { role?: string }) => i.role === 'paste')).toBe(true);
  });
});
