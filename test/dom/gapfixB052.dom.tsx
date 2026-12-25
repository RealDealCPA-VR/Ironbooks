// Gap audit batch B052, driven in a browser window (test/gapfixB052.dom.test.ts):
//  - F57-03: reconciling a foreign-currency account, the service charge / interest and the
//    "Write a Check for the Balance" payment take an exchange rate, sent as exchangeRate (it booked
//    at today's list rate before, even for an old statement); a home-currency account shows no
//    rate field and sends none.
//  - F09-02: the Reconciliation Discrepancy report and the per-session Reconciliation report open a
//    row's transaction (QuickZoom) from its entry number or a double-click, as the standard
//    reports do, and Back returns to the report.
import * as React from 'react';
import ReconcilePage from '@/app/reconcile/page';
import ReconciliationReportsPage from '@/app/reports/reconciliation/page';
import ReconciliationDetailReportPage from '@/app/reports/reconciliation/[id]/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, focus, mount, press, runDomTests, settle, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const RECON = 'rec-1';
const CARD_BA = 'ba-card';
const CARD_GL = 'gl-card';
const BANK_BA = 'ba-bank';
const BANK_GL = 'gl-bank';
const EXPENSE = 'gl-6100';
const INCOME = 'gl-4900';

const CARD = {
  id: CARD_BA,
  accountId: CARD_GL,
  bankName: 'Euro Card',
  accountNumber: '4444333322221111',
  glAccountName: 'EUR Visa',
  glAccountCode: '2150',
  glAccountType: 'liability',
  glAccountSubtype: 'credit_card',
  lastReconciledDate: null,
  lastReconciledBalance: null,
};
const CHECKING = {
  id: BANK_BA,
  accountId: BANK_GL,
  bankName: 'First Bank',
  accountNumber: '123456789',
  glAccountName: 'Checking',
  glAccountCode: '1000',
  glAccountType: 'asset',
  glAccountSubtype: 'checking',
  lastReconciledDate: null,
  lastReconciledBalance: null,
};

function recon(bankAccountId: string, bankName: string) {
  return {
    id: RECON,
    bankAccountId,
    statementDate: '2026-03-31T00:00:00.000Z',
    statementBalance: '80.00',
    reconciledBalance: null,
    status: 'in_progress',
    createdAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    bankName,
    accountNumber: '1111',
  };
}

function info(over: Record<string, unknown>) {
  return {
    bankName: 'Euro Card',
    glAccountName: 'EUR Visa',
    glAccountCode: '2150',
    lastReconciledDate: null,
    beginningBalance: '0.00',
    recomputedBalance: '0.00',
    discrepancy: '0.00',
    ...over,
  };
}

const GL_ACCOUNTS = [
  { id: EXPENSE, code: '6100', name: 'Bank Charges', type: 'expense' },
  { id: INCOME, code: '4900', name: 'Interest Income', type: 'revenue' },
];
const LINE = { journalEntryLineId: 'l1', journalEntryId: 'j1', date: '2026-03-10T00:00:00.000Z', description: 'Hotel', reference: null, debit: null, credit: '80.00', memo: null, isCleared: true };
const PROGRESS = { reconciliationId: RECON, statementBalance: '80.00', clearedBalance: '80.00', difference: '0.00' };

const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH' && c.path === `/api/reconciliations/${RECON}`).map((c) => c.body as Record<string, unknown>);

domTest('F57-03: a foreign-currency card sends the rate typed for its adjustments and its payment', async () => {
  const calls = stubFetch({
    'GET /api/bank-accounts': [CARD, CHECKING],
    'GET /api/reconciliations': [recon(CARD_BA, 'Euro Card')],
    'GET /api/accounts': GL_ACCOUNTS,
    'GET /api/reconciliations/info': info({ bankAccountId: CARD_BA, glAccountId: CARD_GL, glType: 'liability', isCreditCard: true, isLiability: true, currency: 'EUR' }),
    [`GET /api/reconciliations/${RECON}/clearable`]: [LINE],
    [`GET /api/reconciliations/${RECON}`]: PROGRESS,
    [`PATCH /api/reconciliations/${RECON}`]: (call: FetchCall) => ((call.body as { action: string }).action === 'complete' ? { ok: true } : PROGRESS),
    [`POST /api/reconciliations/${RECON}/pay`]: { id: 'je-pay' },
  });
  await mount(
    <>
      <Toaster />
      <ReconcilePage />
    </>,
  );

  // Expand Service Charge & Interest Earned (collapsed by default) and fill the foreign-currency adjustment.
  await click(await until(() => button(/Service charge \/ interest/), 'Service charge / interest toggle'), 'Service charge / interest toggle');
  const rate = await until(() => $<HTMLInputElement>('#recon-adj-rate'), 'the exchange rate field for the adjustments');
  const label = $('label[for="recon-adj-rate"]');
  check(textOf(label).includes('EUR'), `the rate names the account's currency (got "${textOf(label)}")`);
  const expInput = await until(() => $<HTMLInputElement>('input[aria-label="Service charge expense account"]'), 'the expense account picker');
  await setValue($<HTMLInputElement>('#recon-service-charge'), '5.00', 'the service charge');
  await focus(expInput, 'the expense account');
  await typeText('6100');
  await press('Tab');
  await setValue(rate, '1.20', 'the exchange rate');
  await click(button('Post & Clear Adjustments'), 'Post & Clear Adjustments');
  const adj = await until(() => patches(calls).find((b) => b.action === 'adjustments'), 'the adjustments are sent');
  equal(adj.exchangeRate, '1.20', 'the adjustments carry the rate typed');
  equal(JSON.stringify(adj.serviceCharge), JSON.stringify({ amount: '5.00', accountId: EXPENSE }), 'with the service charge');
  await until(() => $<HTMLInputElement>('#recon-adj-rate')?.value === '', 'the rate is cleared once posted');

  // Finish, then pay the card: the payment's rate is sent too.
  await until(() => !(button('Finish Reconciliation') as HTMLButtonElement).disabled, 'Finish is offered');
  await click(button('Finish Reconciliation'), 'Finish Reconciliation');
  const payRate = await until(() => $<HTMLInputElement>('#recon-pay-rate'), 'the exchange rate field of the card payment');
  check(textOf($('label[for="recon-pay-rate"]')).includes('EUR'), 'the payment rate names the card currency');
  await until(() => $(`#recon-pay-from option[value="${BANK_GL}"]`), 'the checking account to pay from');
  await setValue($<HTMLSelectElement>('#recon-pay-from'), BANK_GL, 'the account to pay from');
  await setValue(payRate, '1.15', 'the payment rate');
  await click(button('Write a Check for the Balance'), 'Write a Check for the Balance');
  const pay = await until(() => calls.find((c) => c.method === 'POST' && c.path === `/api/reconciliations/${RECON}/pay`), 'the payment is sent');
  const pb = pay.body as Record<string, unknown>;
  equal(pb.exchangeRate, '1.15', 'the payment carries the rate typed');
  equal(pb.paymentAccountId, BANK_GL, 'from the account picked');
  equal(pb.amount, '80.00', 'for the statement balance');
  await settle(50);
  await unmount();
});

domTest('F57-03: a home-currency account has no rate field and sends no rate', async () => {
  const calls = stubFetch({
    'GET /api/bank-accounts': [CHECKING],
    'GET /api/reconciliations': [recon(BANK_BA, 'First Bank')],
    'GET /api/accounts': GL_ACCOUNTS,
    'GET /api/reconciliations/info': info({ bankAccountId: BANK_BA, bankName: 'First Bank', glAccountId: BANK_GL, glAccountName: 'Checking', glAccountCode: '1000', glType: 'asset', isCreditCard: false, isLiability: false, currency: null }),
    [`GET /api/reconciliations/${RECON}/clearable`]: [{ ...LINE, credit: null, debit: '80.00' }],
    [`GET /api/reconciliations/${RECON}`]: PROGRESS,
    [`PATCH /api/reconciliations/${RECON}`]: PROGRESS,
  });
  await mount(
    <>
      <Toaster />
      <ReconcilePage />
    </>,
  );
  await click(await until(() => button(/Service charge \/ interest/), 'Service charge / interest toggle'), 'Service charge / interest toggle');
  const incInput = await until(() => $<HTMLInputElement>('input[aria-label="Interest earned income account"]'), 'the income account picker');
  check(!$('#recon-adj-rate'), 'no rate field for a home-currency account');
  await setValue($<HTMLInputElement>('#recon-interest-earned'), '1.25', 'the interest earned');
  await focus(incInput, 'the income account');
  await typeText('4900');
  await press('Tab');
  await click(button('Post & Clear Adjustments'), 'Post & Clear Adjustments');
  const adj = await until(() => patches(calls).find((b) => b.action === 'adjustments'), 'the adjustments are sent');
  check(!('exchangeRate' in adj), `no rate is sent for a home-currency account (got ${JSON.stringify(adj)})`);
  await settle(50);
  await unmount();
});

/** The QuickZoom target: the entry's source form, with Back to `back`. */
function checkZoom(href: string | undefined, entry: string, back: string, what: string) {
  check(href, `${what}: nothing was opened`);
  check(href.startsWith('/reports/open?'), `${what}: opens the transaction view (got ${href})`);
  const q = new URLSearchParams(href.split('?')[1]);
  equal(q.get('entry'), entry, `${what}: the row's journal entry`);
  equal(q.get('back'), back, `${what}: Back returns to the report`);
}

function dblclick(el: Element | null, what: string) {
  check(el, `missing ${what}`);
  el.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
}

domTest('F09-02: the Reconciliation Discrepancy report opens each row\'s transaction', async () => {
  window.__nav.pushes.length = 0;
  stubFetch({
    'GET /api/reconciliations': [],
    'GET /api/reconciliations/discrepancies': [
      {
        reconciliationId: RECON,
        statementDate: '2026-03-31T00:00:00.000Z',
        bankAccountId: 'ba-1',
        bankName: 'First Bank',
        accountNumber: '1111',
        journalEntryId: 'je-void',
        entryNumber: 41,
        date: '2026-03-12T00:00:00.000Z',
        description: 'Check to Landlord',
        debit: null,
        credit: '30.00',
        amount: '30.00',
        voidedAt: '2026-04-02T00:00:00.000Z',
        changeType: 'void',
        reconciledAmount: '-30.00',
      },
      {
        reconciliationId: RECON,
        statementDate: '2026-03-31T00:00:00.000Z',
        bankAccountId: 'ba-1',
        bankName: 'First Bank',
        accountNumber: '1111',
        journalEntryId: 'je-changed',
        entryNumber: 42,
        date: '2026-03-15T00:00:00.000Z',
        description: 'Deposit',
        debit: null,
        credit: null,
        amount: '-5.00',
        voidedAt: null,
        changeType: 'amount',
        reconciledAmount: '100.00',
        newAmount: '95.00',
        changedAt: '2026-04-03T00:00:00.000Z',
      },
    ],
  });
  await mount(<ReconciliationReportsPage />);
  const link = await until(() => $$<HTMLAnchorElement>('a').find((a) => textOf(a) === '#41'), 'the entry number is a link');
  await click(link, 'entry #41');
  checkZoom(window.__nav.pushes.at(-1), 'je-void', '/reports/reconciliation', 'the voided check');
  const row = $('tr[data-journal-entry="je-changed"]');
  dblclick(row, 'the changed deposit row');
  await settle();
  checkZoom(window.__nav.pushes.at(-1), 'je-changed', '/reports/reconciliation', 'a double-click on the changed deposit');
  equal(window.__nav.pushes.length, 2, 'one QuickZoom per action');
  await unmount();
});

domTest('F09-02: the per-session Reconciliation report opens cleared, uncleared, voided and changed rows', async () => {
  window.__nav.pushes.length = 0;
  window.__params = { id: RECON };
  const line = (id: string, n: number, extra: Record<string, unknown> = {}) => ({
    lineId: `l-${id}`,
    journalEntryId: id,
    entryNumber: n,
    date: '2026-03-10T00:00:00.000Z',
    description: `Entry ${n}`,
    memo: null,
    debit: '10.00',
    credit: null,
    amount: '10.00',
    isVoided: false,
    ...extra,
  });
  stubFetch({
    [`GET /api/reconciliations/${RECON}/report`]: {
      id: RECON,
      bankAccountId: 'ba-1',
      bankName: 'First Bank',
      accountNumber: '1111',
      glAccountName: 'Checking',
      glAccountCode: '1000',
      glType: 'asset',
      status: 'completed',
      statementDate: '2026-03-31T00:00:00.000Z',
      statementBalance: '20.00',
      reconciledBalance: '20.00',
      createdAt: '2026-04-01T00:00:00.000Z',
      completedAt: '2026-04-01T00:00:00.000Z',
      beginningBalance: '0.00',
      clearedTotal: '20.00',
      clearedBalance: '20.00',
      difference: '0.00',
      depositsCount: 2,
      depositsTotal: '20.00',
      paymentsCount: 0,
      paymentsTotal: '0.00',
      lines: [line('je-cleared', 7), line('je-voided', 8, { isVoided: true })],
      discrepancies: [line('je-voided', 8, { isVoided: true })],
      changes: [
        { id: 'c1', journalEntryId: 'je-changed', entryNumber: 9, date: '2026-03-11T00:00:00.000Z', description: 'Changed', reconciledAmount: '10.00', newAmount: '12.00', effect: '2.00', changeType: 'amount', changedAt: '2026-04-05T00:00:00.000Z' },
        { id: 'c2', journalEntryId: null, entryNumber: null, date: '2026-03-12T00:00:00.000Z', description: 'Gone', reconciledAmount: '5.00', newAmount: '0.00', effect: '-5.00', changeType: 'removed', changedAt: '2026-04-06T00:00:00.000Z' },
      ],
      uncleared: [line('je-uncleared', 10)],
      unclearedTotal: '10.00',
      registerBalance: '30.00',
    },
  });
  await mount(<ReconciliationDetailReportPage />);
  const back = `/reports/reconciliation/${RECON}`;
  const linkTo = (n: number) => $$<HTMLAnchorElement>('a').filter((a) => textOf(a) === `#${n}`);
  await until(() => linkTo(7).length === 1, 'the cleared entry number is a link');
  await click(linkTo(7)[0], 'cleared entry #7');
  checkZoom(window.__nav.pushes.at(-1), 'je-cleared', back, 'a cleared transaction');
  equal(linkTo(8).length, 2, 'the voided entry is a link in the discrepancies and in the cleared list');
  await click(linkTo(8)[0], 'voided entry #8');
  checkZoom(window.__nav.pushes.at(-1), 'je-voided', back, 'a voided transaction');
  await click(linkTo(9)[0], 'changed entry #9');
  checkZoom(window.__nav.pushes.at(-1), 'je-changed', back, 'a transaction changed after reconciling');
  await click(linkTo(10)[0], 'uncleared entry #10');
  checkZoom(window.__nav.pushes.at(-1), 'je-uncleared', back, 'an uncleared transaction');
  dblclick($('tr[data-journal-entry="je-uncleared"]'), 'the uncleared row');
  await settle();
  checkZoom(window.__nav.pushes.at(-1), 'je-uncleared', back, 'a double-click on the uncleared row');
  const before = window.__nav.pushes.length;
  const gone = $$('tr').find((tr) => textOf(tr).includes('Gone'));
  dblclick(gone ?? null, 'the row with no transaction');
  await settle();
  equal(window.__nav.pushes.length, before, 'a change with no transaction left opens nothing');
  check(textOf().includes('Moved to another account'), 'the change with no transaction is still listed');
  window.__params = undefined;
  await unmount();
});

runDomTests();
