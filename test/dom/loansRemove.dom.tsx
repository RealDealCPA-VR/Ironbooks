// Gap fix B031 (F48-03): the Loan Manager had no way to take a loan off its list (DELETE
// /api/loans/:id had no caller) and no way to see or restore a removed one. "Remove loan" on an
// open loan removes it after asking; "Show removed loans" lists removed loans with Restore.
import * as React from 'react';
import LoansPage from '@/app/loans/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const schedule = [{ number: 1, date: '2026-02-15T00:00:00.000Z', payment: '531.86', principal: '471.86', interest: '60.00', escrow: '0.00', total: '531.86', balance: '11528.14' }];
const loanRow = (id: string, name: string, isActive = true) => ({
  id,
  name,
  isActive,
  lenderName: null,
  liabilityAccountName: 'Truck Loan',
  originalAmount: '12000.00',
  annualRate: '6.0000',
  termMonths: 24,
  paymentsPerYear: 12,
  payment: '531.86',
  balance: '12000.00',
  paymentsMade: 0,
  numberOfPayments: 24,
  next: schedule[0],
  currency: null,
  exchangeRate: null,
  balanceSource: 'schedule',
  balanceReason: 'not_recorded',
});
const detail = (id: string, name: string, isActive = true) => ({
  ...loanRow(id, name, isActive),
  lenderVendorId: null,
  liabilityAccountId: 'acct-loan',
  interestAccountId: 'acct-int',
  escrowAccountId: null,
  paymentAccountId: 'acct-bank',
  originDate: '2026-01-15T00:00:00.000Z',
  firstPaymentDate: '2026-02-15T00:00:00.000Z',
  escrowAmount: '0.00',
  notes: null,
  principalPaid: '0.00',
  interestPaid: '0.00',
  schedule,
  payments: [],
  balloonAmount: null,
  compounding: 'monthly',
  dayCount: 365,
  paymentAmount: null,
  scheduleStartNumber: 1,
  scheduleStartDate: null,
  scheduleBalance: '12000.00',
  nextNumber: 1,
  remaining: { payments: 24, principal: '12000.00', interest: '764.64', total: '12764.64', payoffDate: '2028-01-15T00:00:00.000Z' },
});

const rows = () => $$('tr[data-loan-row]').map((r) => r.getAttribute('data-loan-row'));

domTest('Loan Manager: Remove loan, Show removed loans and Restore', async () => {
  let truckActive = true;
  const realConfirm = window.confirm;
  let asked = '';
  window.confirm = (msg?: string) => {
    asked = String(msg ?? '');
    return true;
  };
  try {
    const calls: FetchCall[] = stubFetch({
      'GET /api/accounts': [],
      'GET /api/vendors': [],
      'GET /api/loans': (c: FetchCall) => {
        const all = c.path.includes('includeInactive=true');
        const list = [loanRow('L1', 'Truck', truckActive), loanRow('L2', 'Van')];
        return { loans: all ? list : list.filter((l) => l.isActive) };
      },
      'GET /api/loans/L1': () => detail('L1', 'Truck', truckActive),
      'DELETE /api/loans/L1': () => {
        truckActive = false;
        return { id: 'L1', isActive: false };
      },
      'POST /api/loans/L1/restore': () => {
        truckActive = true;
        return { id: 'L1', isActive: true };
      },
    });
    await mount(
      <>
        <Toaster />
        <LoansPage />
      </>,
    );
    await until(() => rows().length === 2, 'both loans listed');

    // Open the truck loan and remove it.
    await click($('tr[data-loan-row="L1"] button'), 'Open on the truck loan');
    await click(await until(() => button('Remove loan'), 'Remove loan on the open loan'), 'Remove loan');
    check(asked.includes('Truck') && asked.includes('stay on the books'), `it asks first (got "${asked}")`);
    check(calls.some((c) => c.method === 'DELETE' && c.path === '/api/loans/L1'), 'DELETE /api/loans/L1 was sent');
    await until(() => rows().length === 1 && rows()[0] === 'L2', 'the removed loan is off the list');
    check(!button('Remove loan'), 'the removed loan is no longer open');

    // Show removed loans: it comes back, marked Removed, with Restore.
    await click($('input[type="checkbox"]'), 'Show removed loans');
    await until(() => rows().length === 2, 'removed loans are listed');
    const truck = $('tr[data-loan-row="L1"]');
    check(textOf(truck).includes('Removed'), 'the removed loan is marked Removed');
    check(!textOf($('tr[data-loan-row="L2"]')).includes('Removed'), 'the other loan is not');
    check(calls.some((c) => c.path === '/api/loans?includeInactive=true'), 'the list asked for removed loans');

    await click(button('Restore', truck!), 'Restore on the removed loan');
    check(calls.some((c) => c.method === 'POST' && c.path === '/api/loans/L1/restore'), 'the restore was sent');
    await until(() => !textOf($('tr[data-loan-row="L1"]')).includes('Removed'), 'the loan is active again');
    equal(rows().length, 2, 'both loans are listed');
    await settle();
  } finally {
    window.confirm = realConfirm;
  }
});

runDomTests();
