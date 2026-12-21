// Gap audit F37-06: Pay Bills showed one vendor's bills at a time while its help said to just tick
// the bills. "All vendors" in the vendor picker now lists every vendor's open bills, and Pay writes
// one bill payment per vendor (lib/payBillsVendors.ts).
import * as React from 'react';
import PayBillsPage from '@/app/pay-bills/page';
import { Toaster } from '@/components/ui';
import { ALL_VENDORS } from '@/lib/payBillsVendors';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchAnswer, type FetchCall } from './kit';

const ACME = '11111111-1111-4111-8111-111111111111';
const BOLT = '22222222-2222-4222-8222-222222222222';
const EURO = '33333333-3333-4333-8333-333333333333';
const BANK = '44444444-4444-4444-8444-444444444444';

function bill(id: string, vendorId: string, vendorName: string, billNumber: string, balanceDue: string, currency: string | null = null) {
  return {
    id,
    vendorId,
    vendorName,
    billNumber,
    date: '2026-11-01T00:00:00.000Z',
    dueDate: '2026-12-01T00:00:00.000Z',
    terms: null,
    total: balanceDue,
    amountPaid: '0.00',
    amountCredited: '0.00',
    balanceDue,
    status: 'open',
    currency,
    exchangeRate: currency ? '1.10000000' : null,
    discountDate: null,
    discountPercent: 0,
    suggestedDiscount: '0.00',
    discountAvailable: false,
    overdue: false,
  };
}

const BILLS = [
  bill('b1', ACME, 'Acme Supply', 'A-1', '100.00'),
  bill('b2', BOLT, 'Bolt Hardware', 'B-1', '75.00'),
  bill('b3', ACME, 'Acme Supply', 'A-2', '50.00'),
  bill('b4', EURO, 'Euro Parts', 'E-1', '200.00', 'EUR'),
];

function routes(pay: FetchAnswer = { payment: { id: 'p' }, creditsApplied: '0.00' }): Record<string, FetchAnswer> {
  return {
    'GET /api/vendors': [
      { id: ACME, displayName: 'Acme Supply' },
      { id: BOLT, displayName: 'Bolt Hardware' },
      { id: EURO, displayName: 'Euro Parts' },
    ],
    'GET /api/accounts': [{ id: BANK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bills/to-pay': { bills: BILLS },
    'POST /api/bill-payments': pay,
  };
}

/** Pick an option of a <select> the way a person would (React reads the change event). */
async function choose(sel: HTMLSelectElement | null, value: string, what: string) {
  check(sel, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(sel, value);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** Replace what a text box holds, as a paste would. */
async function fill(input: HTMLInputElement | null, value: string, what: string) {
  check(input, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

const box = (billNumber: string) => $<HTMLInputElement>(`input[aria-label="Select bill ${billNumber}"]`);
const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/bill-payments');
type Body = { vendorId: string; reference?: string; method: string; paymentAccountId?: string; applications: Array<{ billId: string; amountApplied: string }> };

async function openAllVendors(calls: FetchCall[]) {
  await mount(
    <>
      <PayBillsPage />
      <Toaster />
    </>,
  );
  await until(() => $$('#pb-vendor option').length > 3, 'the vendors load');
  await choose($('#pb-vendor') as HTMLSelectElement, ALL_VENDORS, 'the vendor picker');
  await until(() => box('E-1'), 'every vendor’s open bills are listed');
  const toPay = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/bills/to-pay'));
  check(toPay.length > 0 && toPay.every((c) => !c.path.includes('vendorId=')), `the list is read for all vendors: ${toPay.map((c) => c.path).join(', ')}`);
  await choose($('#pb-account') as HTMLSelectElement, BANK, 'the payment account');
}

domTest('All vendors lists every vendor’s bills and pays them with one payment per vendor', async () => {
  window.history.replaceState(null, '', '?');
  const calls = stubFetch(routes());
  await openAllVendors(calls);

  check($$('th').some((th) => textOf(th) === 'Vendor'), 'the list has a Vendor column');
  check(textOf().includes('Bolt Hardware') && textOf().includes('Acme Supply'), 'each bill names its vendor');
  check(!calls.some((c) => c.path.startsWith('/api/vendor-credits')), 'no one vendor’s credits are read');
  // A bill in another currency needs its own vendor picked (one exchange rate per payment).
  check(box('E-1')!.disabled, 'the EUR bill cannot be ticked here');
  check(textOf().includes('In EUR: pick this vendor to pay it'), 'it says how to pay it');

  await click(box('A-1'), 'tick A-1');
  await click(box('B-1'), 'tick B-1');
  await click(box('A-2'), 'tick A-2');
  await fill($('#pb-ref') as HTMLInputElement, '2001', 'the check number');
  const pay = await until(() => button(/^Pay 3 Bills \(2 vendors\)/), 'the Pay button counts the vendors');
  await click(pay, 'Pay');

  await until(() => posts(calls).length === 2, 'two payments are sent');
  const [first, second] = posts(calls).map((c) => c.body as Body);
  equal(first.vendorId, ACME, 'the first payment is Acme’s (its bill is listed first)');
  equal(
    JSON.stringify(first.applications.map((a) => [a.billId, a.amountApplied])),
    JSON.stringify([['b1', '100.00'], ['b3', '50.00']]),
    'Acme’s payment pays both its bills',
  );
  equal(first.reference, '2001', 'the first check takes the number typed');
  equal(second.vendorId, BOLT, 'the second payment is Bolt’s');
  equal(JSON.stringify(second.applications.map((a) => [a.billId, a.amountApplied])), JSON.stringify([['b2', '75.00']]), 'Bolt’s payment pays its bill');
  equal(second.reference, undefined, 'the second check is left to take the account’s next number');
  check(first.method === 'check' && second.paymentAccountId === BANK, 'both are checks from the bank account picked');
  await until(() => textOf().includes('Paid 3 bills to 2 vendors'), 'it says what was paid');
  await until(() => !box('A-1')!.checked && !box('B-1')!.checked, 'the paid bills are no longer ticked');
});

domTest('a vendor whose payment is refused stays ticked; the vendors before it stay paid', async () => {
  window.history.replaceState(null, '', '?');
  const calls = stubFetch(
    routes((call: FetchCall) =>
      (call.body as Body).vendorId === BOLT
        ? reply(409, { error: 'The date is in a closed period.', code: 'CONFLICT' })
        : { payment: { id: 'p' }, creditsApplied: '0.00' },
    ),
  );
  await openAllVendors(calls);
  await click(box('A-1'), 'tick A-1');
  await click(box('B-1'), 'tick B-1');
  await click(button(/^Pay 2 Bills/), 'Pay');

  await until(() => posts(calls).length === 2, 'both payments are tried');
  await until(() => textOf().includes('Bolt Hardware and any vendors after it were not paid'), 'it names the vendor not paid');
  await until(() => !box('A-1')!.checked, 'Acme’s paid bill is no longer ticked');
  check(box('B-1')!.checked, 'Bolt’s bill stays ticked, ready to pay again');
});

runDomTests();
