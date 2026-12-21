// Gap audit batch B005, in a browser window:
//  - F42-05: the Audit Trail's Entity Type "Payment" filtered on 'payment', a kind nothing writes,
//    so it always showed an empty list; payments were never named. It now sends
//    'payment_received' (and offers Bill Payment and the other kinds the services write), and names
//    a payment by its customer and reference.
//  - F57-02: the customer refund (Receive Payments > Refund) had no date and neither refund window
//    had an exchange rate, so the realized gain / loss the services book from a typed rate was
//    reachable only through the API. Both now send the rate typed for a foreign payment / credit.
//  - F36-07: the Income Tracker's Turn into invoice sends each estimate / sales order's version, so
//    the server refuses a record changed since the list was read.
import * as React from 'react';
import AuditTrailPage from '@/app/audit-trail/page';
import PaymentsPage from '@/app/payments/page';
import VendorCreditsPage from '@/app/vendor-credits/page';
import IncomeTrackerPage from '@/app/income-tracker/page';
import { Toaster } from '@/components/ui';
import { todayISO } from '@/lib/dates';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const dialog = () => $('[role="dialog"]');

// ---------------------------------------------------------------------------
// Audit Trail: the Payment filter and payment names
// ---------------------------------------------------------------------------

const PAY_ID = 'pay-1';
const BILL_PAY_ID = 'bp-1';
const TRAIL = [
  { id: 'a1', action: 'create', entityType: 'payment_received', entityId: PAY_ID, actorName: 'Pat', actorId: 'u1', createdAt: '2026-12-01T10:00:00.000Z' },
  { id: 'a2', action: 'create', entityType: 'bill_payment', entityId: BILL_PAY_ID, actorName: 'Pat', actorId: 'u1', createdAt: '2026-12-01T09:00:00.000Z' },
  { id: 'a3', action: 'update', entityType: 'price_level', entityId: 'pl-1', actorName: 'Pat', actorId: 'u1', createdAt: '2026-12-01T08:00:00.000Z' },
];

domTest('Audit Trail: Payment finds received payments, Bill Payment bill payments, and both are named', async () => {
  const calls = stubFetch({
    'GET /api/audit-trail': (call: FetchCall) => {
      const t = new URL(call.path, 'http://x').searchParams.get('entityType');
      const rows = TRAIL.filter((r) => !t || r.entityType === t);
      return { rows, total: rows.length };
    },
    'GET /api/payments': { payments: [{ id: PAY_ID, customerName: 'Acme Corp', reference: '1234' }], total: 1 },
    'GET /api/bill-payments': { payments: [{ id: BILL_PAY_ID, reference: '555' }] },
  });
  await mount(
    <>
      <Toaster />
      <AuditTrailPage />
    </>,
  );
  await until(() => $$('tr[data-audit-row]').length === 3, 'the whole trail');

  const pay = await until(() => {
    const r = $('tr[data-audit-row="a1"]');
    return r && textOf(r).includes('Payment from Acme Corp #1234') ? r : null;
  }, 'the payment named by its customer and reference');
  check(pay.querySelector(`a[href="/payments?focus=${PAY_ID}"]`), 'the payment links to Receive Payments');
  const bp = await until(() => {
    const r = $('tr[data-audit-row="a2"]');
    return r && textOf(r).includes('Bill Payment #555') ? r : null;
  }, 'the bill payment named by its reference');
  check(textOf(bp).includes('Bill Payment'), 'its kind reads Bill Payment');
  check(textOf($('tr[data-audit-row="a3"]')).includes('Price level'), 'a kind outside the filter is named in words');
  check(!textOf($('tr[data-audit-row="a3"]')).includes('price_level'), 'not by its code');

  const select = $<HTMLSelectElement>('#filterEntityType');
  check(select, 'the Entity Type filter');
  const values = Array.from(select.options).map((o) => o.value);
  check(values.includes('payment_received') && values.includes('bill_payment'), `the filter offers both payment kinds (${values.join(', ')})`);
  check(!values.includes('payment'), 'and not the kind nothing writes');
  equal(Array.from(select.options).find((o) => o.value === 'payment_received')?.textContent, 'Payment', 'a received payment is offered as Payment');

  await setValue(select, 'payment_received', 'the Entity Type filter');
  await until(() => $$('tr[data-audit-row]').length === 1 && $('tr[data-audit-row="a1"]'), 'only the payment is listed');
  const asked = calls.filter((c) => c.path.startsWith('/api/audit-trail?')).pop();
  check(asked && asked.path.includes('entityType=payment_received'), `the filter asks for payment_received (got ${asked?.path})`);

  await setValue(select, 'bill_payment', 'the Entity Type filter');
  await until(() => $$('tr[data-audit-row]').length === 1 && $('tr[data-audit-row="a2"]'), 'only the bill payment is listed');
  await unmount();
});

// ---------------------------------------------------------------------------
// Receive Payments > Refund: date, and the rate of a foreign payment
// ---------------------------------------------------------------------------

const BANK = { id: 'bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' };
const PAY_EUR = {
  id: 'p-eur',
  date: '2026-11-01T00:00:00.000Z',
  customerId: 'c1',
  customerName: 'Euro Customer',
  method: 'check',
  amount: '100.00',
  unapplied: '40.00',
  reference: '77',
  voidedAt: null,
  bouncedAt: null,
  currency: 'EUR',
  exchangeRate: '1.10000000',
  canBounce: false,
  deposited: false,
  refunded: false,
};
const PAY_HOME = { ...PAY_EUR, id: 'p-home', customerId: 'c2', customerName: 'Home Customer', reference: '78', currency: null, exchangeRate: null };

/** The Refund button on the row of the customer named. */
function refundButtonOf(customer: string): HTMLButtonElement | null {
  const row = $$('tr').find((tr) => textOf(tr).includes(customer));
  return row ? button('Refund', row) : null;
}

domTest('Receive Payments: a refund has a date, and a foreign payment’s refund takes the rate the bank paid', async () => {
  const calls = stubFetch({
    'GET /api/payments': { payments: [PAY_EUR, PAY_HOME], total: 2 },
    'GET /api/customers': [
      { id: 'c1', displayName: 'Euro Customer', currency: 'EUR' },
      { id: 'c2', displayName: 'Home Customer' },
    ],
    'GET /api/accounts': [BANK],
    'GET /api/currencies': [
      { code: 'USD', rateToBase: '1', isBase: true },
      { code: 'EUR', rateToBase: '1.2', isBase: false },
    ],
    'GET /api/preferences': {},
    'POST /api/payments/p-eur': { ok: true },
    'POST /api/payments/p-home': { ok: true },
  });
  await mount(
    <>
      <Toaster />
      <PaymentsPage />
    </>,
  );

  // A foreign payment: the rate field, blank = the payment's own rate.
  await click(await until(() => refundButtonOf('Euro Customer'), 'the Refund button of the EUR payment'), 'Refund');
  const rate = await until(() => $<HTMLInputElement>('#rf-rate'), 'the exchange rate field of a EUR payment');
  check(rate.placeholder.includes('1.1'), `blank means the payment's rate (placeholder "${rate.placeholder}")`);
  check(textOf(dialog()).includes('1 EUR = ? USD'), `the rate is worded (got "${textOf(dialog())}")`);
  equal($<HTMLInputElement>('#rf-date')?.value, todayISO(), 'the refund date starts at today');
  await setValue($<HTMLSelectElement>('#rf-bank'), 'bank', 'the bank account');
  await setValue($<HTMLInputElement>('#rf-date'), '2026-11-15', 'the refund date');
  await setValue(rate, '1.25', 'the rate');
  await click(button('Record Refund'), 'Record Refund');
  await until(() => posts(calls, '/api/payments/p-eur').length === 1, 'the refund is sent');
  const sent = posts(calls, '/api/payments/p-eur')[0].body as Record<string, unknown>;
  equal(sent.action, 'refund', 'a refund');
  equal(sent.date, '2026-11-15', 'with the date typed');
  equal(sent.exchangeRate, '1.25', 'and the rate typed');
  equal(sent.amount, '40.00', 'of the unapplied balance');
  await until(() => !dialog(), 'the refund window closes');

  // A home-currency payment: no rate field, and no rate is sent; the date still is.
  await click(await until(() => refundButtonOf('Home Customer'), 'the Refund button of the home payment'), 'Refund');
  await until(() => $('#rf-date'), 'the refund window');
  await settle(100);
  check(!$('#rf-rate'), 'no exchange rate for a home-currency payment');
  await setValue($<HTMLSelectElement>('#rf-bank'), 'bank', 'the bank account');
  await click(button('Record Refund'), 'Record Refund');
  await until(() => posts(calls, '/api/payments/p-home').length === 1, 'the refund is sent');
  const home = posts(calls, '/api/payments/p-home')[0].body as Record<string, unknown>;
  equal(home.date, todayISO(), 'dated today unless changed');
  check(!('exchangeRate' in home), 'no rate is sent for a home payment');
  await unmount();
});

// ---------------------------------------------------------------------------
// Vendor Credits > Refund: the rate of a foreign credit on the deposit date
// ---------------------------------------------------------------------------

const CREDIT_EUR = {
  id: 'vc-eur',
  vendorId: 'v1',
  date: '2026-10-01T00:00:00.000Z',
  status: 'open',
  total: '200.00',
  unapplied: '200.00',
  refundedAmount: '0.00',
  memo: 'Euro credit',
  refNumber: 'VC-1',
  currency: 'EUR',
  exchangeRate: '1.10000000',
};
const CREDIT_HOME = { ...CREDIT_EUR, id: 'vc-home', vendorId: 'v2', memo: 'Home credit', refNumber: 'VC-2', currency: null, exchangeRate: null };

function vendorRefundButtonOf(memo: string): HTMLButtonElement | null {
  const row = $$('tr').find((tr) => textOf(tr).includes(memo));
  return row ? button('Refund', row) : null;
}

domTest('Vendor Credits: a foreign credit’s refund takes the rate of its deposit date', async () => {
  const calls = stubFetch({
    'GET /api/vendor-credits': [CREDIT_EUR, CREDIT_HOME],
    'GET /api/vendors': [
      { id: 'v1', displayName: 'Euro Supplier', currency: 'EUR' },
      { id: 'v2', displayName: 'Home Supplier' },
    ],
    'GET /api/accounts': [BANK],
    'GET /api/bills': [],
    'POST /api/vendor-credits/vc-eur': { ok: true },
    'POST /api/vendor-credits/vc-home': { ok: true },
  });
  await mount(
    <>
      <Toaster />
      <VendorCreditsPage />
    </>,
  );

  await click(await until(() => vendorRefundButtonOf('Euro Supplier'), 'the Refund button of the EUR credit'), 'Refund');
  const rate = await until(() => $<HTMLInputElement>('#vc-refund-rate'), 'the exchange rate field of a EUR credit');
  check(rate.placeholder.includes('Currencies list rate'), `blank means the list rate (placeholder "${rate.placeholder}")`);
  check(textOf(dialog()).includes('1 EUR = ? home') && textOf(dialog()).includes('at 1.1'), `the rate and the credit's own rate are worded (got "${textOf(dialog())}")`);
  await setValue($<HTMLSelectElement>('#vc-refund-bank'), 'bank', 'the bank account');
  await setValue($<HTMLInputElement>('#vc-refund-date'), '2026-10-20', 'the deposit date');
  await setValue(rate, '1.05', 'the rate');
  await click(button('Record Refund'), 'Record Refund');
  await until(() => posts(calls, '/api/vendor-credits/vc-eur').length === 1, 'the refund is sent');
  const sent = posts(calls, '/api/vendor-credits/vc-eur')[0].body as Record<string, unknown>;
  equal(sent.date, '2026-10-20', 'with the deposit date');
  equal(sent.exchangeRate, '1.05', 'and the rate typed');
  await until(() => !dialog(), 'the refund window closes');

  await click(await until(() => vendorRefundButtonOf('Home Supplier'), 'the Refund button of the home credit'), 'Refund');
  await until(() => $('#vc-refund-date'), 'the refund window');
  await settle(100);
  check(!$('#vc-refund-rate'), 'no exchange rate for a home-currency credit');
  await setValue($<HTMLSelectElement>('#vc-refund-bank'), 'bank', 'the bank account');
  await click(button('Record Refund'), 'Record Refund');
  await until(() => posts(calls, '/api/vendor-credits/vc-home').length === 1, 'the refund is sent');
  check(!('exchangeRate' in (posts(calls, '/api/vendor-credits/vc-home')[0].body as object)), 'no rate is sent for a home credit');
  await unmount();
});

// ---------------------------------------------------------------------------
// Income Tracker: Turn into invoice sends the row's version
// ---------------------------------------------------------------------------

const EST_VERSION = '2026-12-01T10:11:12.345Z';
const TRACKER = {
  asOf: '2026-12-20',
  totals: { unbilled: { amount: '150.00', count: 2 }, unpaid: { amount: '0', count: 0 }, overdue: { amount: '0', count: 0 }, paid: { amount: '0', count: 0 } },
  rows: [
    { bucket: 'unbilled', type: 'estimate', id: 'e1', customerId: 'c1', customerName: 'Acme', number: '1001', date: '2026-12-01', dueDate: null, amount: '100.00', openBalance: '100.00', status: 'accepted', daysOverdue: null, version: EST_VERSION },
    { bucket: 'unbilled', type: 'cost', id: 'bl1', customerId: 'c1', customerName: 'Acme', number: null, date: '2026-12-02', dueDate: null, amount: '50.00', openBalance: '50.00', status: 'unbilled', daysOverdue: null, source: 'bill', docId: 'b1' },
  ],
};

domTest('Income Tracker: Turn into invoice sends the version the estimate was listed at', async () => {
  const calls = stubFetch({
    'GET /api/income-tracker': TRACKER,
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }],
    'POST /api/income-tracker/actions': { done: [], failed: [{ type: 'estimate', id: 'e1', error: 'This record was changed by Pat at Dec 1, 2026. Reload to see the latest.' }] },
  });
  await mount(
    <>
      <Toaster />
      <IncomeTrackerPage />
    </>,
  );
  await click(await until(() => button('Turn into invoice'), 'the estimate row’s Turn into invoice'), 'Turn into invoice');
  await until(() => posts(calls, '/api/income-tracker/actions').length === 1, 'the convert is sent');
  const body = posts(calls, '/api/income-tracker/actions')[0].body as { action: string; items: Array<Record<string, unknown>> };
  equal(body.action, 'convert', 'a convert');
  equal(JSON.stringify(body.items), JSON.stringify([{ type: 'estimate', id: 'e1', version: EST_VERSION }]), 'the row with its version');
  await until(() => textOf().includes('This record was changed by Pat'), 'the refusal is shown');

  // Both rows picked: the cost row has no version and sends none.
  await setValue($<HTMLSelectElement>('select[aria-label="Filter by type"]'), 'all', 'the type filter');
  const all = $<HTMLInputElement>('input[aria-label="Select all"]');
  check(all, 'the Select all box');
  await click(all, 'Select all');
  await click(button('Turn into invoices'), 'Turn into invoices');
  await until(() => posts(calls, '/api/income-tracker/actions').length === 2, 'the batch convert is sent');
  const batch = posts(calls, '/api/income-tracker/actions')[1].body as { items: Array<Record<string, unknown>> };
  equal(
    JSON.stringify(batch.items),
    JSON.stringify([{ type: 'estimate', id: 'e1', version: EST_VERSION }, { type: 'cost', id: 'bl1' }]),
    'each row, with a version where it has one',
  );
  await unmount();
});

void runDomTests();
