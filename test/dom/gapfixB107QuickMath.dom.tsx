// Gap audit F10-06 (batch B107): QuickMath in the amount fields of Transfers, Pay Bills, Vendor
// Credits and Pay Liabilities, driven in a browser window (test/gapfixB107QuickMath.dom.test.ts).
// These fields were plain number boxes: "400+100" typed there was thrown away by the browser (the
// box then held nothing), while the forms already using AmountInput worked it out. Each test types
// a formula with real key presses, leaves the field, and checks the figure shown and the one sent.
// The formulas have no "." on purpose: test/dom/runner.cjs presses "." with Windows key code 46,
// which is Delete. QuickMath shows a whole result without cents ("500"), as on every other form.
import * as React from 'react';
import TransfersPage from '@/app/transfers/page';
import PayBillsPage from '@/app/pay-bills/page';
import VendorCreditsPage from '@/app/vendor-credits/page';
import PayLiabilitiesPage from '@/app/pay-liabilities/page';
import { Toaster } from '@/components/ui';
import { ALL_VENDORS } from '@/lib/payBillsVendors';
import { $, $$, button, check, click, domTest, equal, mount, press, runDomTests, settle, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

/** Set a select (or a plain field) the way React reads a change. */
async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** Type `text` over what the field holds, with real key presses, then leave it with Tab. */
async function typeOver(el: HTMLInputElement | null, text: string, what: string) {
  check(el, `missing ${what}`);
  check(!el.disabled, `${what} is not editable`);
  el.focus();
  el.select();
  await settle();
  await typeText(text);
  await press('Tab');
}

const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path);
const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const BANK = { id: 'bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' };

// ---------------------------------------------------------------------------
// Transfers
// ---------------------------------------------------------------------------

domTest('Transfers: "400+100" in the amount is worked out to 500 and sent so', async () => {
  const calls = stubFetch({
    'GET /api/transfers': [],
    'GET /api/accounts': [
      { id: 'chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'bank' },
      { id: 'sav', code: '1010', name: 'Savings', type: 'asset', subtype: 'bank' },
    ],
    'POST /api/transfers': (call: FetchCall) => ({ id: 'tr-1', ...(call.body as object), date: '2026-12-01T00:00:00.000Z', postedEntryId: 'je-1', voidedAt: null, createdAt: '2026-12-01T00:00:00.000Z' }),
  });
  await mount(
    <>
      <Toaster />
      <TransfersPage />
    </>,
  );
  await click(await until(() => button('New Transfer'), 'New Transfer'), 'New Transfer');
  await until(() => dialogWith('Record Transfer'), 'the transfer form');
  await setValue($<HTMLSelectElement>('#tr-from'), 'chk', 'From');
  await setValue($<HTMLSelectElement>('#tr-to'), 'sav', 'To');
  await typeOver($<HTMLInputElement>('#tr-amount'), '400+100', 'the amount');
  equal($<HTMLInputElement>('#tr-amount')!.value, '500', 'the amount is worked out when the field is left');
  await setValue($<HTMLInputElement>('#tr-date'), '2026-12-01', 'the date');
  await click(button('Record Transfer'), 'Record Transfer');
  await until(() => posts(calls, '/api/transfers').length === 1, 'the transfer is sent');
  equal((posts(calls, '/api/transfers')[0].body as Record<string, unknown>).amount, '500', 'the worked-out amount is sent');
  await unmount();
});

domTest('Transfers: an amount that is not a number is refused on the screen, not sent', async () => {
  const calls = stubFetch({
    'GET /api/transfers': [],
    'GET /api/accounts': [
      { id: 'chk', code: '1000', name: 'Checking', type: 'asset', subtype: 'bank' },
      { id: 'sav', code: '1010', name: 'Savings', type: 'asset', subtype: 'bank' },
    ],
  });
  await mount(
    <>
      <Toaster />
      <TransfersPage />
    </>,
  );
  await click(await until(() => button('New Transfer'), 'New Transfer'), 'New Transfer');
  await until(() => dialogWith('Record Transfer'), 'the transfer form');
  await setValue($<HTMLSelectElement>('#tr-from'), 'chk', 'From');
  await setValue($<HTMLSelectElement>('#tr-to'), 'sav', 'To');
  // A decimal comma is left as typed (it is not 1250): the box can now hold text, so the screen
  // itself must refuse it ("12,50" used to read as 12 through parseFloat).
  await typeOver($<HTMLInputElement>('#tr-amount'), '12,50', 'the amount');
  equal($<HTMLInputElement>('#tr-amount')!.value, '12,50', 'left as typed');
  await click(button('Record Transfer'), 'Record Transfer');
  await until(() => textOf().includes('Amount must be greater than zero.'), 'the screen refuses it');
  equal(posts(calls, '/api/transfers').length, 0, 'nothing is sent');
  await unmount();
});

// ---------------------------------------------------------------------------
// Pay Bills
// ---------------------------------------------------------------------------

const ACME = '11111111-1111-4111-8111-111111111111';
const BILL = {
  id: 'b1',
  vendorId: ACME,
  vendorName: 'Acme Supply',
  billNumber: 'A-1',
  date: '2026-11-01T00:00:00.000Z',
  dueDate: '2026-12-01T00:00:00.000Z',
  terms: null,
  total: '100.00',
  amountPaid: '0.00',
  amountCredited: '0.00',
  balanceDue: '100.00',
  status: 'open',
  currency: null,
  exchangeRate: null,
  discountDate: null,
  discountPercent: 0,
  suggestedDiscount: '0.00',
  discountAvailable: false,
  overdue: false,
};

async function openPayBills(calls: FetchCall[]) {
  await mount(
    <>
      <PayBillsPage />
      <Toaster />
    </>,
  );
  await until(() => $$('#pb-vendor option').length > 1, 'the vendors load');
  await setValue($<HTMLSelectElement>('#pb-vendor'), ALL_VENDORS, 'the vendor picker');
  await until(() => $('input[aria-label="Select bill A-1"]'), 'the open bill is listed');
  await setValue($<HTMLSelectElement>('#pb-account'), BANK.id, 'the payment account');
  await click($('input[aria-label="Select bill A-1"]'), 'tick A-1');
  check(calls.length > 0, 'the screen read its lists');
}

const payBillRoutes = () => ({
  'GET /api/vendors': [{ id: ACME, displayName: 'Acme Supply' }],
  'GET /api/accounts': [BANK],
  'GET /api/preferences': { company: {}, my: {} },
  'GET /api/bills/to-pay': { bills: [BILL] },
  'POST /api/bill-payments': { payment: { id: 'p' }, creditsApplied: '0.00' },
});

domTest('Pay Bills: "30*2" in Amount to Pay is worked out to 60 and paid so', async () => {
  window.history.replaceState(null, '', '?');
  const calls = stubFetch(payBillRoutes());
  await openPayBills(calls);
  const amount = () => $<HTMLInputElement>('input[aria-label="Amount to pay on bill A-1"]');
  await until(() => amount()?.value === '100.00', 'a ticked bill is paid in full by default');
  await typeOver(amount(), '30*2', 'Amount to Pay');
  equal(amount()!.value, '60', 'the amount is worked out when the field is left');
  await click(await until(() => button(/^Pay 1 Bill/), 'the Pay button'), 'Pay');
  await until(() => posts(calls, '/api/bill-payments').length === 1, 'the payment is sent');
  const body = posts(calls, '/api/bill-payments')[0].body as { applications: Array<{ billId: string; amountApplied: string }> };
  equal(JSON.stringify(body.applications.map((a) => [a.billId, a.amountApplied])), JSON.stringify([['b1', '60.00']]), 'the bill is paid the worked-out amount');
  await unmount();
});

domTest('Pay Bills: an amount that is not a number is a line error, never a bill quietly left out', async () => {
  window.history.replaceState(null, '', '?');
  const calls = stubFetch(payBillRoutes());
  await openPayBills(calls);
  const amount = () => $<HTMLInputElement>('input[aria-label="Amount to pay on bill A-1"]');
  await until(() => amount()?.value === '100.00', 'a ticked bill is paid in full by default');
  await typeOver(amount(), '12,50', 'Amount to Pay');
  await until(() => textOf().includes('An amount is not a number'), 'the line says so');
  check(button(/^Pay 1 Bill/)?.disabled, 'Pay waits until the line is put right');
  await settle(100);
  equal(posts(calls, '/api/bill-payments').length, 0, 'nothing is sent');
  await unmount();
});

// ---------------------------------------------------------------------------
// Vendor Credits > Refund
// ---------------------------------------------------------------------------

domTest('Vendor Credits: "150-26" in the refund amount is worked out to 124 and sent so', async () => {
  const credit = {
    id: 'vc-1',
    vendorId: 'v1',
    date: '2026-10-01T00:00:00.000Z',
    status: 'open',
    total: '200.00',
    unapplied: '200.00',
    refundedAmount: '0.00',
    memo: 'Returned shelving',
    refNumber: 'VC-1',
    currency: null,
    exchangeRate: null,
  };
  const calls = stubFetch({
    'GET /api/vendor-credits': [credit],
    'GET /api/vendors': [{ id: 'v1', displayName: 'Shelf Co' }],
    'GET /api/accounts': [BANK],
    'GET /api/bills': [],
    'POST /api/vendor-credits/vc-1': { ok: true },
  });
  await mount(
    <>
      <Toaster />
      <VendorCreditsPage />
    </>,
  );
  const row = () => $$('tr').find((tr) => textOf(tr).includes('Shelf Co')) ?? null;
  await click(await until(() => (row() ? button('Refund', row()!) : null), 'the Refund button'), 'Refund');
  const amount = await until(() => $<HTMLInputElement>('#vc-refund-amt'), 'the refund window');
  await until(() => amount.value === '200.00', 'the refund starts at what is unapplied');
  await setValue($<HTMLSelectElement>('#vc-refund-bank'), BANK.id, 'the bank account');
  await typeOver($<HTMLInputElement>('#vc-refund-amt'), '150-26', 'the refund amount');
  equal($<HTMLInputElement>('#vc-refund-amt')!.value, '124', 'the amount is worked out when the field is left');
  await click(button('Record Refund'), 'Record Refund');
  await until(() => posts(calls, '/api/vendor-credits/vc-1').length === 1, 'the refund is sent');
  const sent = posts(calls, '/api/vendor-credits/vc-1')[0].body as Record<string, unknown>;
  equal(sent.action, 'refund', 'a refund');
  equal(sent.amount, '124', 'the worked-out amount is sent');
  await unmount();
});

// ---------------------------------------------------------------------------
// Vendor Credits > New credit (expense line)
// ---------------------------------------------------------------------------

const newCreditRoutes = () => ({
  'GET /api/vendor-credits': [],
  'GET /api/vendors': [{ id: 'v1', displayName: 'Shelf Co' }],
  'GET /api/accounts': [BANK, { id: 'exp', code: '6000', name: 'Supplies', type: 'expense', subtype: 'expense' }],
  'GET /api/bills': [],
  'GET /api/items': { items: [] },
  'GET /api/classes': [],
  'GET /api/customers': [],
  'GET /api/jobs': [],
  'GET /api/preferences': { company: {}, my: {} },
  'POST /api/vendor-credits': { id: 'vc-new' },
});

async function openNewCredit() {
  await mount(
    <>
      <Toaster />
      <VendorCreditsPage />
    </>,
  );
  await click(await until(() => button('New Vendor Credit'), 'the New Vendor Credit button'), 'New Vendor Credit');
  await until(() => dialogWith('Credit Total'), 'the credit form');
  await setValue($<HTMLSelectElement>('#vc-vendor'), 'v1', 'the vendor');
  await setValue($<HTMLSelectElement>('select[aria-label="Account"]'), 'exp', 'the line account');
}

domTest('Vendor Credits: "100+25" on an expense line is worked out, and the form does not break while it is typed', async () => {
  const calls = stubFetch(newCreditRoutes());
  await openNewCredit();
  // "100+" is on the screen between key presses: the Credit Total and the Expenses tab added it
  // with Money.add, which throws on it, and the whole form went away.
  await typeOver($<HTMLInputElement>('input[aria-label="Expense line 1 amount"]'), '100+25', 'the line amount');
  equal($<HTMLInputElement>('input[aria-label="Expense line 1 amount"]')?.value, '125', 'the amount is worked out when the field is left');
  check(textOf(dialogWith('Credit Total')!).includes('$125.00'), 'the Credit Total follows the worked-out amount');
  await click(button('Save & Close'), 'Save & Close');
  await until(() => posts(calls, '/api/vendor-credits').length === 1, 'the credit is sent');
  const body = posts(calls, '/api/vendor-credits')[0].body as { lines: Array<{ accountId: string; amount: string }> };
  equal(JSON.stringify(body.lines.map((l) => [l.accountId, l.amount])), JSON.stringify([['exp', '125']]), 'the worked-out amount is sent');
  await unmount();
});

domTest('Vendor Credits: an expense line amount that is not a number is refused on the screen, not sent', async () => {
  const calls = stubFetch(newCreditRoutes());
  await openNewCredit();
  await typeOver($<HTMLInputElement>('input[aria-label="Expense line 1 amount"]'), '12,50', 'the line amount');
  equal($<HTMLInputElement>('input[aria-label="Expense line 1 amount"]')?.value, '12,50', 'left as typed');
  await click(button('Save & Close'), 'Save & Close');
  await until(() => textOf().includes('Expenses line 1: amount must be greater than zero.'), 'the screen refuses it');
  equal(posts(calls, '/api/vendor-credits').length, 0, 'nothing is sent');
  await unmount();
});

// ---------------------------------------------------------------------------
// Pay Liabilities
// ---------------------------------------------------------------------------

const liabilityRoutes = (extra: Record<string, unknown> = {}) => ({
  'GET /api/pay-liabilities': { payrollLiabilitiesDue: '500.00' },
  'GET /api/accounts': [{ id: 'a1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
  'GET /api/pay-liabilities/by-item': {
    asOf: '2026-12-20',
    items: [{ name: 'Federal Withholding', kind: 'tax', accrued: '100.00', paid: '0.00', balance: '100.00' }],
    totalAccrued: '100.00',
    totalPaid: '0.00',
    balance: '100.00',
  },
  'GET /api/pay-liabilities/checks': { items: [] },
  ...extra,
});

domTest('Pay Liabilities: "250*2" in the lump-sum amount is worked out to 500 and sent so', async () => {
  const calls = stubFetch(liabilityRoutes({ 'POST /api/pay-liabilities': { id: 'p-1' } }));
  await mount(
    <>
      <Toaster />
      <PayLiabilitiesPage />
    </>,
  );
  await click(await until(() => button('Pay Now'), 'the lump-sum Pay Now button'), 'Pay Now');
  await until(() => dialogWith('Record Payment'), 'the payment window');
  await typeOver($<HTMLInputElement>('#amount'), '250*2', 'the amount');
  equal($<HTMLInputElement>('#amount')!.value, '500', 'the amount is worked out when the field is left');
  await setValue($<HTMLSelectElement>('#payAccount'), 'a1', 'the bank account');
  await click(button('Record Payment'), 'Record Payment');
  await until(() => posts(calls, '/api/pay-liabilities').length === 1, 'the payment is sent');
  equal((posts(calls, '/api/pay-liabilities')[0].body as Record<string, unknown>).amount, '500.00', 'the worked-out amount is sent');
  await unmount();
});

domTest('Pay Liabilities by item: "40+35" is worked out, and the total does not break while it is typed', async () => {
  const calls = stubFetch(liabilityRoutes({ 'POST /api/pay-liabilities/by-item': { id: 'p-2' } }));
  await mount(
    <>
      <Toaster />
      <PayLiabilitiesPage />
    </>,
  );
  await click(await until(() => $<HTMLInputElement>('[aria-label="Pay Federal Withholding (Withheld Tax)"]'), 'the item to pay'), 'tick Federal Withholding');
  const amount = () => $<HTMLInputElement>('input[aria-label="Amount to pay for Federal Withholding (Withheld Tax)"]');
  // "40+" is on the screen between key presses: the Pay Selected total used to add it with
  // Money.add, which throws on it.
  await typeOver(amount(), '40+35', 'the item amount');
  equal(amount()!.value, '75', 'the amount is worked out when the field is left');
  await until(() => button(/^Pay Selected \(\$75\.00\)/), 'the total follows the worked-out amount');
  await setValue($<HTMLSelectElement>('#itemPayAccount'), 'a1', 'the bank account');
  await click(button(/^Pay Selected/), 'Pay Selected');
  await until(() => posts(calls, '/api/pay-liabilities/by-item').length === 1, 'the payment is sent');
  const body = posts(calls, '/api/pay-liabilities/by-item')[0].body as { items: unknown[] };
  equal(JSON.stringify(body.items), JSON.stringify([{ name: 'Federal Withholding', kind: 'tax', amount: '75.00' }]), 'the worked-out amount is sent');
  await unmount();
});

void runDomTests();
