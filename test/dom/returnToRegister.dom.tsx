// Browser DOM tests verifying that users who open a transaction from an Account Register to
// modify its account or split it can return directly to the register from the modification screen
// (both via "Back to Register" and "Save & Back to Register", plus "View Register" without ?back=).
import * as React from 'react';
import ExpensesPage from '@/app/expenses/page';
import DepositsPage from '@/app/deposits/page';
import TransfersPage from '@/app/transfers/page';
import { Toaster } from '@/components/ui';
import { todayISO } from '@/lib/dates';
import { setTestPathname } from './stubs/next-navigation';
import {
  $,
  $$,
  button,
  check,
  click,
  domTest,
  equal,
  mount,
  runDomTests,
  settle,
  stubFetch,
  textOf,
  until,
  type FetchAnswer,
} from './kit';

const BANK = '11111111-1111-4111-8111-111111111111';
const SAVINGS = '22222222-2222-4222-8222-222222222222';
const FUEL = '33333333-3333-4333-8333-333333333333';
const SUPPLIES = '44444444-4444-4444-8444-444444444444';
const INCOME = '55555555-5555-4555-8555-555555555555';
const VENDOR = '66666666-6666-4666-8666-666666666666';
const EXP_ID = '77777777-7777-4777-8777-777777777777';
const DEP_ID = '88888888-8888-4888-8888-888888888888';
const TR_ID = '99999999-9999-4999-8999-999999999999';
const JE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const TODAY = `${todayISO()}T00:00:00.000Z`;
const BACK_HREF = `/registers/${BANK}?entry=${JE_ID}`;

const ACCOUNTS = [
  { id: BANK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
  { id: SAVINGS, code: '1010', name: 'Savings', type: 'asset', subtype: 'savings', isActive: true },
  { id: FUEL, code: '6200', name: 'Fuel', type: 'expense', subtype: 'operating_expenses', isActive: true },
  { id: SUPPLIES, code: '6300', name: 'Office Supplies', type: 'expense', subtype: 'operating_expenses', isActive: true },
  { id: INCOME, code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'sales', isActive: true },
];

function expenseRoutes(): Record<string, FetchAnswer> {
  const row = {
    id: EXP_ID,
    vendorId: VENDOR,
    vendorName: 'Shell Oil',
    otherNameId: null,
    otherName: null,
    payeeName: null,
    date: TODAY,
    method: 'check',
    reference: '1050',
    paymentAccountId: BANK,
    paymentAccountName: 'Checking',
    total: '100.00',
    memo: 'Fuel stop',
    toPrint: false,
    voidedAt: null,
    currency: null,
    exchangeRate: null,
  };
  return {
    'GET /api/expenses': { expenses: [row] },
    [`GET /api/expenses/${EXP_ID}`]: {
      ...row,
      reconciled: {
        isReconciled: true,
        reconciliationId: 'rec-1',
        statementDate: TODAY,
        bankAccountId: 'ba-1',
        glAccountId: BANK,
        glAccountName: 'Checking',
        reconciledAmount: '100.00',
      },
      lines: [
        {
          accountId: FUEL,
          itemId: null,
          quantity: null,
          unitCost: null,
          description: 'Fuel',
          amount: '100.00',
          classId: null,
          customerId: null,
          jobId: null,
        },
      ],
    },
    'GET /api/vendors': [{ id: VENDOR, displayName: 'Shell Oil', isActive: true }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/customers': [],
    'GET /api/items': { items: [] },
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/smart-defaults/expenses': { nextCheckNumber: '1051', recallEnabled: false, source: null },
    [`PATCH /api/expenses/${EXP_ID}`]: { id: EXP_ID },
  };
}

domTest('Write Checks opened from register shows Back to Register and Save & Back to Register', async () => {
  window.__nav.pushes = [];
  setTestPathname('/expenses');
  window.history.replaceState(null, '', `?focus=${EXP_ID}&back=${encodeURIComponent(BACK_HREF)}`);
  const calls = stubFetch(expenseRoutes());

  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );

  await until(() => textOf().includes('Reconciled transaction'), 'reconciled check loads into Edit Transaction');
  check(Boolean(button('Back to Register')), 'Back to Register button is visible');
  check(Boolean(button('Save & Back to Register')), 'Save & Back to Register button is visible');

  await click(button('Save & Back to Register'), 'Save & Back to Register');
  const patch = await until(() => calls.find((c) => c.method === 'PATCH'), 'PATCH /api/expenses/:id runs');
  equal(patch.path, `/api/expenses/${EXP_ID}`, 'saved the edited expense');
  await until(() => window.__nav.pushes.includes(BACK_HREF), 'returned to the originating register row');
});

domTest('Write Checks opened from register returns via Back to Register without saving', async () => {
  window.__nav.pushes = [];
  setTestPathname('/expenses');
  window.history.replaceState(null, '', `?focus=${EXP_ID}&back=${encodeURIComponent(BACK_HREF)}`);
  stubFetch(expenseRoutes());

  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );

  await until(() => textOf().includes('Reconciled transaction'), 'reconciled check loads');
  await click(button('Back to Register'), 'Back to Register');
  await until(() => window.__nav.pushes.includes(BACK_HREF), 'navigated back to the register');
});

domTest('Write Checks opened directly (no ?back=) offers View Register for the payment account', async () => {
  window.__nav.pushes = [];
  setTestPathname('/expenses');
  window.history.replaceState(null, '', `?focus=${EXP_ID}`);
  stubFetch(expenseRoutes());

  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );

  await until(() => textOf().includes('Reconciled transaction'), 'check loads');
  check(!button('Back to Register'), 'Back to Register is hidden without ?back=');
  const viewBtn = await until(() => button('View Register'), 'View Register button appears');
  await click(viewBtn, 'View Register');
  await until(() => window.__nav.pushes.includes(`/registers/${BANK}`), 'navigated to the payment account register');
});

domTest('Edit Deposit modal opened from register shows Back to Register in header and Save & Back to Register in footer', async () => {
  window.__nav.pushes = [];
  setTestPathname('/deposits');
  window.history.replaceState(null, '', `?open=${DEP_ID}&back=${encodeURIComponent(BACK_HREF)}`);
  const dep = {
    id: DEP_ID,
    depositAccountId: BANK,
    accountName: 'Checking',
    accountCode: '1000',
    date: TODAY,
    total: '250.00',
    memo: 'Square payout',
    voidedAt: null,
    createdAt: TODAY,
    lines: [
      {
        id: 'dl-1',
        depositId: DEP_ID,
        paymentId: null,
        description: 'Sales',
        amount: '250.00',
        accountId: INCOME,
      },
    ],
  };
  const calls = stubFetch({
    'GET /api/deposits': [dep],
    [`GET /api/deposits/${DEP_ID}`]: dep,
    'GET /api/deposits/undeposited': [],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/vendors': [],
    'GET /api/customers': [],
    'GET /api/employees': [],
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': { company: {}, my: {} },
    [`PATCH /api/deposits/${DEP_ID}`]: { id: DEP_ID },
  });

  await mount(
    <>
      <DepositsPage />
      <Toaster />
    </>,
  );

  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Edit Deposit')) ?? null, 'Edit Deposit modal opens');
  check(Boolean(button('Back to Register', dlg)), 'Back to Register button is inside the Edit Deposit modal header');
  const saveBack = await until(() => button('Save & Back to Register', dlg), 'Save & Back to Register button is in modal footer');

  await click(saveBack, 'Save & Back to Register');
  await until(() => calls.some((c) => c.method === 'PATCH' && c.path === `/api/deposits/${DEP_ID}`), 'deposit PATCH sent');
  await until(() => window.__nav.pushes.includes(BACK_HREF), 'returned to the originating register row');
});

domTest('Edit Transfer modal opened from register returns via modal header Back to Register', async () => {
  window.__nav.pushes = [];
  setTestPathname('/transfers');
  window.history.replaceState(null, '', `?open=${TR_ID}&back=${encodeURIComponent(BACK_HREF)}`);
  const tr = {
    id: TR_ID,
    date: TODAY,
    fromAccountId: BANK,
    toAccountId: SAVINGS,
    amount: '500.00',
    memo: 'Reserve transfer',
    postedEntryId: JE_ID,
    voidedAt: null,
    createdAt: TODAY,
  };
  stubFetch({
    'GET /api/transfers': [tr],
    [`GET /api/transfers/${TR_ID}`]: tr,
    'GET /api/accounts': ACCOUNTS,
    'GET /api/preferences': { company: {}, my: {} },
  });

  await mount(
    <>
      <TransfersPage />
      <Toaster />
    </>,
  );

  const dlg = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Edit Transfer')) ?? null, 'Edit Transfer modal opens');
  const backBtn = await until(() => button('Back to Register', dlg), 'Back to Register in Edit Transfer modal header');
  await settle();
  await click(backBtn, 'Back to Register');
  await until(() => window.__nav.pushes.includes(BACK_HREF), 'returned to the originating register row');
  void $;
});

runDomTests();
