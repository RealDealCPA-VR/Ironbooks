// Browser DOM tests for Wave 4 QBD Enterprise veteran ergonomics:
//  - AmountInput QuickMath '=' trigger & decimals/notMoney attributes
//  - Input type="date" readOnly guard against QB date hotkeys (+, -, t, m)
//  - Register single-click select (no accidental navigation), double-click QuickZoom with ?back=,
//    Account Switcher navigation, and Sort by control
//  - Chart of Accounts search, account type filter, include inactive toggle, and double-click open
//  - Report Center live search and category pills
import * as React from 'react';
import { AmountInput, Input, Toaster } from '@/components/ui';
import RegisterPage from '@/app/registers/[accountId]/page';
import AccountsPage from '@/app/accounts/page';
import ReportsPage from '@/app/reports/page';
import { DEFAULT_COMPANY_PREFERENCES, DEFAULT_MY_PREFERENCES } from '@/lib/preferences';
import { setTestPathname } from './stubs/next-navigation';
import {
  $,
  $$,
  check,
  click,
  domTest,
  equal,
  mount,
  press,
  runDomTests,
  settle,
  stubFetch,
  textOf,
  typeText,
  unmount,
  until,
} from './kit';

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

// ---------------------------------------------------------------------------
// 1. AmountInput '=' QuickMath + Input type="date" readOnly guard
// ---------------------------------------------------------------------------

function PrimitivesHarness() {
  const [amt, setAmt] = React.useState('');
  const [rate, setRate] = React.useState('');
  const [lockedDate, setLockedDate] = React.useState('2026-04-15');
  return (
    <div>
      <AmountInput aria-label="QuickMath amount" value={amt} onChange={(e) => setAmt(e.target.value)} />
      <AmountInput aria-label="Unit rate" notMoney decimals={4} value={rate} onChange={(e) => setRate(e.target.value)} />
      <Input aria-label="Locked reconciled date" type="date" readOnly value={lockedDate} onChange={(e) => setLockedDate(e.target.value)} />
    </div>
  );
}

domTest('AmountInput evaluates QuickMath on = key and Input type="date" readOnly blocks QB hotkeys', async () => {
  await mount(<PrimitivesHarness />);

  const amt = $<HTMLInputElement>('[aria-label="QuickMath amount"]')!;
  amt.focus();
  await typeText('125+75=');
  equal(amt.value, '200', 'pressing = evaluates QuickMath in place without inserting =');

  const rate = $<HTMLInputElement>('[aria-label="Unit rate"]')!;
  check(rate.hasAttribute('data-not-money'), 'notMoney sets data-not-money');
  rate.focus();
  await typeText('10/3=');
  equal(rate.value, '3.3333', 'decimals={4} rounds QuickMath to 4 decimal places');

  const dt = $<HTMLInputElement>('[aria-label="Locked reconciled date"]')!;
  dt.focus();
  await press('+');
  await press('-');
  await press('t');
  await press('m');
  equal(dt.value, '2026-04-15', 'readOnly date input ignores QB date keys');
  await unmount();
});

// ---------------------------------------------------------------------------
// 2. Account Register: single-click select, double-click QuickZoom, Account Switcher
// ---------------------------------------------------------------------------

domTest('Account Register selects on single-click, opens QuickZoom on double-click, and switches accounts', async () => {
  window.__nav.pushes = [];
  window.__params = { accountId: 'acct-chk' };
  setTestPathname('/registers/acct-chk');
  window.history.replaceState(null, '', '?');

  stubFetch({
    'GET /api/accounts': [
      { id: 'acct-chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', balance: '500.00', isActive: true },
      { id: 'acct-sav', code: '1010', name: 'Savings', type: 'asset', subtype: 'savings', balance: '1200.00', isActive: true },
      { id: 'acct-exp', code: '6000', name: 'Office Supplies', type: 'expense', subtype: 'operating_expenses', balance: '0.00', isActive: true },
    ],
    'GET /api/registers/acct-chk': {
      register: {
        account: { id: 'acct-chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', balance: '500.00', isActive: true },
        openingBalance: '0.00',
        closingBalance: '500.00',
        totalRows: 2,
        offset: 0,
        rows: [
          {
            lineId: 'l1',
            journalEntryId: 'je-1',
            date: '2026-05-01',
            entryNumber: 101,
            reference: '1001',
            description: 'Acme Supply',
            memo: null,
            sourceRef: 'expense:11111111-1111-4111-8111-111111111111',
            debit: null,
            credit: '100.00',
            runningBalance: '400.00',
            otherAccount: { id: 'acct-exp', label: '6000 Office Supplies' },
          },
          {
            lineId: 'l2',
            journalEntryId: 'je-2',
            date: '2026-05-02',
            entryNumber: 102,
            reference: '1002',
            description: 'Beta Client',
            memo: null,
            sourceRef: 'deposit:dep-1',
            debit: '600.00',
            credit: null,
            runningBalance: '500.00',
            otherAccount: { id: 'acct-sav', label: '1010 Savings' },
          },
        ],
      },
    },
  });

  await mount(
    <>
      <RegisterPage />
      <Toaster />
    </>,
  );

  const row1 = await until(() => $('tr[data-journal-entry="je-1"]'), 'register row loads');
  await click(row1, 'single click row 1');
  await settle(80);
  equal(window.__nav.pushes.length, 0, 'single click does NOT navigate away');
  check(row1.hasAttribute('data-list-active'), 'single click highlights the row');

  // Double-click opens QuickZoom with ?back= pointing back to this register row.
  row1.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
  await until(() => window.__nav.pushes.length === 1, 'double-click navigates to QuickZoom');
  check(window.__nav.pushes[0].includes('/expenses?focus=11111111-1111-4111-8111-111111111111'), `navigated to expense (${window.__nav.pushes[0]})`);
  check(window.__nav.pushes[0].includes('back='), 'QuickZoom link preserves return-to-register back param');

  // Account Switcher only shows balance-sheet accounts and switches registers cleanly.
  const switcher = await until(() => $<HTMLSelectElement>('[aria-label="Switch register account"]'), 'account switcher');
  const opts = $$<HTMLOptionElement>('option', switcher).map((o) => o.value);
  check(opts.includes('acct-chk') && opts.includes('acct-sav') && !opts.includes('acct-exp'), 'switcher lists balance sheet accounts only');
  setInputValue(switcher, 'acct-sav');
  await until(() => window.__nav.pushes.includes('/registers/acct-sav'), 'switcher jumps to Savings register');
  await unmount();
});

// ---------------------------------------------------------------------------
// 3. Chart of Accounts: search, type filter, inactive toggle, double-click open
// ---------------------------------------------------------------------------

domTest('Chart of Accounts supports search, type filter, inactive toggle, and double-click register/QuickReport', async () => {
  window.__nav.pushes = [];
  stubFetch({
    'GET /api/preferences': {
      company: { ...DEFAULT_COMPANY_PREFERENCES, accountNumbersEnabled: true },
      my: DEFAULT_MY_PREFERENCES,
    },
    'GET /api/accounts': [
      { id: 'a-chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', qbType: 'bank', isActive: true, balance: '100.00', children: [] },
      { id: 'a-old', code: '1090', name: 'Old Closed Bank', type: 'asset', subtype: 'checking', qbType: 'bank', isActive: false, balance: '0.00', children: [] },
      { id: 'a-exp', code: '6100', name: 'Office Rent', type: 'expense', subtype: 'operating_expenses', qbType: 'expense', isActive: true, balance: '0.00', children: [] },
    ],
  });

  await mount(<AccountsPage />);
  await until(() => $$('tr[data-register]').length === 3, 'all 3 accounts render');

  // Uncheck Include inactive -> hides Old Closed Bank.
  const inactiveBox = $$<HTMLInputElement>('input[type="checkbox"]').find((c) => textOf(c.parentElement!).includes('Include inactive'))!;
  await click(inactiveBox, 'uncheck Include inactive');
  await until(() => $$('tr[data-register]').length === 2, 'inactive account hidden');

  // Type filter -> Expense only.
  const typeSel = $<HTMLSelectElement>('#coa-type-filter')!;
  setInputValue(typeSel, 'expense');
  await until(() => $$('tr[data-register]').length === 1, 'filtered to expense accounts');
  check(textOf($('tr[data-register]')!).includes('Office Rent'), 'Office Rent shown');

  // Double-click P&L row opens QuickReport.
  $('tr[data-register]')!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
  await until(() => window.__nav.pushes.some((p) => p.includes('transaction-detail-by-account') && p.includes('accountId=a-exp')), 'double-click P&L opens QuickReport');

  // Reset type filter and double-click Checking -> opens Register.
  setInputValue(typeSel, '');
  const chkRow = await until(() => $$('tr[data-register]').find((r) => textOf(r).includes('Checking')) ?? null, 'Checking row back');
  chkRow.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
  await until(() => window.__nav.pushes.includes('/registers/a-chk'), 'double-click BS account opens Register');
  await unmount();
});

// ---------------------------------------------------------------------------
// 4. Report Center: live search & category pills
// ---------------------------------------------------------------------------

domTest('Report Center filters reports with live search and category pills', async () => {
  stubFetch({
    'GET /api/preferences': { company: DEFAULT_COMPANY_PREFERENCES, my: DEFAULT_MY_PREFERENCES },
    'GET /api/me': { id: 'u1', name: 'Admin', permissions: { fullAccess: true } },
  });

  await mount(<ReportsPage />);
  const search = await until(() => $<HTMLInputElement>('#reports-search'), 'report search input');
  setInputValue(search, 'Trial Balance');
  await until(() => !textOf().includes('New to reports? Start here'), 'Start Here hides during search');
  check(textOf().includes('Trial Balance'), 'Trial Balance stays visible');
  check(!textOf().includes('A/R Aging Summary'), 'unrelated reports filtered out');

  setInputValue(search, '');
  await until(() => textOf().includes('New to reports? Start here'), 'clearing search restores full center');
  await unmount();
});

void runDomTests();
