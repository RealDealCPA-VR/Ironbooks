import { describe, expect, it } from 'vitest';
import {
  registerReturnHref,
  returnLabelFor,
  returnTargetFromSearch,
  saveAndReturnLabelFor,
  withBackHref,
} from './returnNav';
import { sourceRefLink } from '@/components/EntryDetailModal';

describe('returnNav helpers', () => {
  it('builds a register return URL preserving dates, search, sortBy, and highlighted entry', () => {
    expect(registerReturnHref('acct-1')).toBe('/registers/acct-1');
    expect(
      registerReturnHref('acct-1', { from: '2026-01-01', to: '2026-03-31', entryId: 'je-9' }),
    ).toBe('/registers/acct-1?from=2026-01-01&to=2026-03-31&entry=je-9');
    expect(
      registerReturnHref('acct-1', { search: 'Acme', sortBy: 'amount', entryId: 'je-9' }),
    ).toBe('/registers/acct-1?entry=je-9&search=Acme&sortBy=amount');
  });

  it('appends a safe ?back= param without clobbering existing params or accepting unsafe URLs', () => {
    const back = '/registers/acct-1?entry=je-9';
    expect(withBackHref('/expenses?focus=123', back)).toBe(
      `/expenses?focus=123&back=${encodeURIComponent(back)}`,
    );
    expect(withBackHref('/deposits?open=456&back=%2Fexisting', back)).toBe(
      '/deposits?open=456&back=%2Fexisting',
    );
    expect(withBackHref('/expenses?focus=123', 'https://evil.example/phish')).toBe('/expenses?focus=123');
    expect(withBackHref('/expenses?focus=123', '//evil.example')).toBe('/expenses?focus=123');
  });

  it('produces plain-language labels for register, exact reports, and other caller screens', () => {
    expect(returnLabelFor('/registers/acct-1?entry=je-9')).toBe('Back to Register');
    expect(saveAndReturnLabelFor('/registers/acct-1?entry=je-9')).toBe('Save & Back to Register');
    expect(returnLabelFor('/reconcile')).toBe('Back to Reconcile');
    expect(saveAndReturnLabelFor('/reconcile')).toBe('Save & Back to Reconcile');
    expect(returnLabelFor('/bank-review?tab=matched')).toBe('Back to Bank Review');
    expect(returnLabelFor('/reports/std/profit-loss')).toBe('Back to Profit & Loss Standard');
    expect(returnLabelFor('/reports/profit-loss?from=2026-01-01')).toBe('Back to Profit & Loss');
    expect(returnLabelFor('/reports/drilldown?report=profit-loss&accountId=1')).toBe('Back to Profit & Loss Standard Drilldown');
    expect(returnLabelFor('/find?q=1042')).toBe('Back to Find');
    expect(returnLabelFor('/audit-trail')).toBe('Back to Audit Trail');
    expect(returnLabelFor('/transaction-log')).toBe('Back to Transaction Log');
    expect(returnLabelFor('/accounts')).toBe('Back to Chart of Accounts');
    expect(returnLabelFor('/accountant/reclassify')).toBe('Back to Reclassify Transactions');
    expect(returnLabelFor('/unknown-page')).toBe('Back');
    expect(saveAndReturnLabelFor('/unknown-page')).toBe('Save & Return');
  });

  it('parses ReturnTarget from search string and ignores self-pointing back links', () => {
    const back = '/registers/acct-1?entry=je-9';
    const target = returnTargetFromSearch(`?focus=123&back=${encodeURIComponent(back)}`, '/expenses');
    expect(target).toEqual({
      href: back,
      label: 'Back to Register',
      saveLabel: 'Save & Back to Register',
    });
    expect(returnTargetFromSearch(`?back=${encodeURIComponent('/expenses')}`, '/expenses')).toBeNull();
    expect(returnTargetFromSearch('?back=javascript:alert(1)', '/expenses')).toBeNull();
  });

  it('sourceRefLink preserves back on direct transaction links, manual JEs, and /reports/open', () => {
    const expId = '11111111-1111-4111-8111-111111111111';
    const jeId = '22222222-2222-4222-8222-222222222222';
    const back = `/registers/acct-1?entry=${jeId}`;
    const enc = encodeURIComponent(back);

    expect(sourceRefLink(`expense:${expId}`, jeId, back)).toEqual({
      href: `/expenses?focus=${expId}&back=${enc}`,
      label: 'Check / Expense',
    });
    expect(sourceRefLink(`deposit:${expId}`, jeId, back)).toEqual({
      href: `/deposits?open=${expId}&back=${enc}`,
      label: 'Deposit',
    });
    expect(sourceRefLink(`transfer:${expId}`, jeId, back)).toEqual({
      href: `/transfers?open=${expId}&back=${enc}`,
      label: 'Transfer',
    });
    expect(sourceRefLink('manual', jeId, back)).toEqual({
      href: `/journal?open=${jeId}&back=${enc}`,
      label: 'Journal Entry',
    });
    expect(sourceRefLink(`vendor:${expId}`, jeId, back)).toEqual({
      href: `/reports/open?entry=${jeId}&back=${enc}`,
      label: 'Bill Payment',
    });
  });
});
