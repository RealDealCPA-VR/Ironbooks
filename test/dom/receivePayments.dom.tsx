// Gap audit F02-07 / F02-12 / F33-02 / F36-12: the Receive Payments form had no screen test, so
// two review fixes on it were type-checked only. Driven here in a browser window
// (test/receivePayments.dom.test.ts):
//  - a new payment for a customer is applied to the open invoice and saved;
//  - a form left open past midnight keeps what was typed (C9: today's date was a reason to reset
//    the form, so the first keystroke after midnight emptied it);
//  - a slow answer for a payment opened first does not replace the one opened after it (C8).
import * as React from 'react';
import PaymentsPage from '@/app/payments/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, focus, mount, runDomTests, settle, sleep, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const RealDate = Date;
/**
 * `new Date()` / `Date.now()` start at `start` (a local instant, to the millisecond) and run on in
 * real time, as test/dom/clock.ts atLocalTime does to the minute. `jump(ms)` moves the clock on at
 * once, so the test crosses midnight at the step it chooses instead of racing a real-time deadline
 * (a slow machine could otherwise open the form after midnight).
 */
async function fromInstant<T>(start: number, fn: (jump: (ms: number) => void) => Promise<T>): Promise<T> {
  const realStart = RealDate.now();
  let skew = 0;
  const now = () => start + skew + (RealDate.now() - realStart);
  class FixedDate extends RealDate {
    constructor(...args: ConstructorParameters<DateConstructor> | []) {
      if (args.length === 0) super(now());
      else super(...(args as ConstructorParameters<DateConstructor>));
    }
    static now() {
      return now();
    }
  }
  globalThis.Date = FixedDate as unknown as DateConstructor;
  try {
    return await fn((ms) => {
      skew += ms;
    });
  } finally {
    globalThis.Date = RealDate;
  }
}

const CUST = 'c-1';
const INV = 'inv-1';
const ACCOUNTS = [
  { id: 'bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: 'uf', code: '1050', name: 'Undeposited Funds', type: 'asset', subtype: 'undeposited_funds' },
];
const OPEN_INVOICE = {
  id: INV,
  invoiceNumber: 1001,
  refNumber: '1001',
  date: '2026-11-01T00:00:00.000Z',
  dueDate: '2026-12-01T00:00:00.000Z',
  total: '250.00',
  balanceDue: '250.00',
  status: 'open',
  memo: null,
  currency: null,
  exchangeRate: null,
};

/** What the form reads when it opens and when a customer is picked. */
function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/payments': { payments: [], total: 0 },
    'GET /api/customers': [{ id: CUST, displayName: 'Acme Corp' }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/currencies': [{ code: 'USD', rateToBase: '1', isBase: true }],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/lists/payment-methods': { entries: [] },
    'GET /api/invoices': [OPEN_INVOICE],
    'GET /api/payments/credits': { credits: [] },
    'GET /api/payments/journal-items': { charges: [], credits: [] },
    'GET /api/payments/discounts': { discounts: [] },
    ...extra,
  };
}

const dialog = () => $('[role="dialog"]');
const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/payments');

domTest('Receive Payments: a new payment is applied to the open invoice and saved', async () => {
  const calls = stubFetch(routes({ 'POST /api/payments': { id: 'p-new' } }));
  await mount(
    <>
      <Toaster />
      <PaymentsPage />
    </>,
  );
  await until(() => textOf().includes('No payments recorded yet'), 'the empty list');
  await click(button('Receive Payment'), 'Receive Payment');
  await until(() => $('#pm-customer'), 'the form');
  await setValue($<HTMLSelectElement>('#pm-customer'), CUST, 'the customer');
  await until(() => $('[aria-label="Payment for invoice 1001"]'), 'the open invoice');
  await setValue($<HTMLInputElement>('#pm-amount'), '250.00', 'the amount received');
  // "Automatically apply payments" (on by default) puts it on the invoice.
  await until(() => Number($<HTMLInputElement>('[aria-label="Payment for invoice 1001"]')?.value) === 250, 'the amount is applied to the invoice');
  await setValue($<HTMLInputElement>('#pm-ref'), '4410', 'the check number');
  await click(button('Save & Close', dialog() ?? document), 'Save & Close');
  const sent = await until(() => posts(calls)[0], 'the payment is saved');
  const b = sent.body as { customerId: string; amount: string; reference: string; depositAccountId: string | null; applications: Array<{ invoiceId: string; amountApplied: string }> };
  equal(b.customerId, CUST, 'from the customer picked');
  equal(b.amount, '250.00', 'for the amount received');
  equal(b.reference, '4410', 'with the check number');
  equal(b.depositAccountId, null, 'into Undeposited Funds');
  equal(b.applications.length, 1, 'one invoice paid');
  equal(b.applications[0].invoiceId, INV, 'the open invoice');
  equal(Number(b.applications[0].amountApplied), 250, 'in full');
  await until(() => !dialog(), 'the form closes');
  await until(() => textOf().includes('Payment recorded successfully.'), 'the payment is recorded');
  await unmount();
});

domTest('Receive Payments: a new payment left open past midnight keeps what was typed', async () => {
  // 31 Dec, a minute before midnight in the test window's time zone.
  const start = new RealDate(2026, 11, 31, 23, 59, 0, 0).getTime();
  await fromInstant(start, async (jump) => {
    stubFetch(routes());
    await mount(
      <>
        <Toaster />
        <PaymentsPage />
      </>,
    );
    await until(() => textOf().includes('No payments recorded yet'), 'the empty list');
    await click(button('Receive Payment'), 'Receive Payment');
    await until(() => $('#pm-customer'), 'the form');
    equal($<HTMLInputElement>('#pm-date')?.value, '2026-12-31', 'the form opens on today, 31 December');
    await setValue($<HTMLSelectElement>('#pm-customer'), CUST, 'the customer');
    await until(() => $('[aria-label="Payment for invoice 1001"]'), 'the open invoice');
    await focus($('#pm-memo'), 'the memo');
    await typeText('Year-end');
    // Past midnight: the next keystroke re-draws the form on a new calendar day.
    check(new Date().getDate() === 31, 'still 31 December while the payment is typed');
    jump(60_000);
    check(new Date().getDate() === 1, 'the clock has passed midnight');
    await sleep(50);
    await typeText(' check');
    await settle(100);
    equal($<HTMLInputElement>('#pm-memo')?.value, 'Year-end check', 'the memo typed before and after midnight is kept');
    equal($<HTMLSelectElement>('#pm-customer')?.value, CUST, 'the customer is kept');
    equal($<HTMLInputElement>('#pm-date')?.value, '2026-12-31', 'the date the form opened with is kept');
    check(!!$('[aria-label="Payment for invoice 1001"]'), "the customer's invoice is still listed");
    await unmount();
  });
});

domTest('Receive Payments: a slow answer for a payment opened first does not replace the one opened after it', async () => {
  const listed = (id: string, ref: string) => ({
    id,
    date: '2026-11-20T00:00:00.000Z',
    customerId: CUST,
    customerName: 'Acme Corp',
    method: 'check',
    amount: '100.00',
    unapplied: '0.00',
    reference: ref,
    voidedAt: null,
    bouncedAt: null,
    currency: null,
    exchangeRate: null,
    canBounce: false,
    deposited: false,
    refunded: false,
  });
  const detail = (id: string, ref: string) => ({
    ...listed(id, ref),
    depositAccountId: null,
    discountAccountId: null,
    memo: `Memo of ${ref}`,
    applications: [],
    credits: [],
    journalApplications: [],
    journalOffsets: [],
    deposit: null,
  });
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  stubFetch(
    routes({
      'GET /api/payments': { payments: [listed('p-1', '501'), listed('p-2', '502')], total: 2 },
      // Payment 501 answers late, after 502 was asked for and shown.
      'GET /api/payments/p-1': async () => {
        await gate;
        return detail('p-1', '501');
      },
      'GET /api/payments/p-2': detail('p-2', '502'),
    }),
  );
  await mount(
    <>
      <Toaster />
      <PaymentsPage />
    </>,
  );
  const editOf = (ref: string) => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes(ref));
    return row ? button('Edit', row) : null;
  };
  await click(await until(() => editOf('501'), 'the Edit button of 501'), 'Edit 501');
  await click(await until(() => editOf('502'), 'the Edit button of 502'), 'Edit 502');
  await until(() => $<HTMLInputElement>('#pm-ref')?.value === '502', 'payment 502 opens');
  release();
  await settle(300);
  equal($<HTMLInputElement>('#pm-ref')?.value, '502', 'still payment 502');
  equal($<HTMLInputElement>('#pm-memo')?.value, 'Memo of 502', 'with its own memo');
  check(textOf(dialog()).includes('Edit Payment'), 'the edit form');
  await unmount();
});

runDomTests();
