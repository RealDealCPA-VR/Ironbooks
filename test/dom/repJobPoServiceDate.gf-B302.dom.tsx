// Gap audit B302 (F49-04, migrations 0104 / 0105 / 0107): the estimate form has Rep and Project
// pickers (loaded from the estimate, the job list limited to the customer's jobs, a job of another
// customer dropped when the customer changes), the credit memo form has a P.O. Number, and each
// invoice line has a service date ("Serviced"). Each is sent with the save.
import * as React from 'react';
import EstimatesPage from '@/app/estimates/page';
import CreditMemosPage from '@/app/credit-memos/page';
import InvoicesPage from '@/app/invoices/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, focus, mount, press, runDomTests, settle, stubFetch, typeText, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ACME = id(1);
const OTHER = id(2);
const RITA = id(3);
const SID = id(4);
const OLD_REP = id(5);
const KITCHEN = id(6);
const DECK = id(7);
const EST = id(10);
const CM = id(11);

const sent = (calls: FetchCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);
const body = (c: FetchCall) => c.body as Record<string, unknown>;
const dialog = () => document.querySelector('[role="dialog"]');
const optionValues = (sel: string) => $$<HTMLOptionElement>(`${sel} option`).map((o) => o.value);

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const customers = [
  { id: ACME, displayName: 'Acme', isActive: true },
  { id: OTHER, displayName: 'Other Homes', isActive: true },
];
const salesReps = [
  { id: RITA, name: 'Rita Rep', isActive: true },
  { id: SID, name: 'Sid Rep', isActive: true },
  { id: OLD_REP, name: 'Old Rep', isActive: false },
];
const jobs = [
  { id: KITCHEN, name: 'Kitchen remodel', customerId: ACME, isActive: true },
  { id: DECK, name: 'Deck', customerId: OTHER, isActive: true },
];

const estimate = {
  id: EST,
  estimateNumber: 1001,
  refNumber: '1001',
  customerId: ACME,
  date: '2026-03-01T00:00:00.000Z',
  expirationDate: null,
  taxRateId: null,
  memo: null,
  subtotal: '100.00',
  taxAmount: '0.00',
  total: '100.00',
  amountInvoiced: '0.00',
  status: 'draft',
  convertedInvoiceId: null,
  customerMessageId: null,
  salesRepId: RITA,
  jobId: KITCHEN,
};

function estimateStubs() {
  return stubFetch({
    'GET /api/estimates': [estimate],
    [`GET /api/estimates/${EST}`]: {
      ...estimate,
      lines: [{ id: id(12), itemId: null, description: 'Design', quantity: '1', rate: '100', amount: '100.00', taxable: false, classId: null, salesTaxCodeId: null }],
    },
    [`PATCH /api/estimates/${EST}`]: estimate,
    'GET /api/customers': customers,
    'GET /api/sales-reps': salesReps,
    'GET /api/jobs': jobs,
  });
}

async function openEstimate() {
  await mount(
    <>
      <EstimatesPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button('Edit estimate'), 'the row Edit button'), 'Edit estimate');
  await until(() => $<HTMLSelectElement>('#est-rep')?.value === RITA, 'the saved rep shows');
  await until(() => $<HTMLSelectElement>('#est-job')?.value === KITCHEN, 'the saved job shows');
}

domTest('Estimate: the saved Rep and Project show, only active reps and the customer’s jobs are offered, and a change is sent', async () => {
  const calls = estimateStubs();
  await openEstimate();
  equal(JSON.stringify(optionValues('#est-rep')), JSON.stringify(['', RITA, SID]), 'active reps only');
  equal(JSON.stringify(optionValues('#est-job')), JSON.stringify(['', KITCHEN]), "only Acme's jobs");

  await setValue($('#est-rep'), SID, 'the Rep picker');
  await click(button('Save & Close', dialog() ?? document), 'Save & Close');
  const patch = await until(() => sent(calls, 'PATCH', `/api/estimates/${EST}`)[0], 'the estimate is saved');
  equal(body(patch).salesRepId, SID, 'the new rep is sent');
  equal(body(patch).jobId, KITCHEN, 'the job is sent');
  await unmount();
});

domTest('Estimate: another customer drops the old customer’s job and offers its own', async () => {
  const calls = estimateStubs();
  await openEstimate();
  const customerField = $<HTMLInputElement>('#customerId');
  check(customerField, 'the customer');
  await focus(customerField, 'the customer');
  customerField!.select();
  await typeText('Other Homes');
  await press('Tab');
  await until(() => $<HTMLSelectElement>('#est-job')?.value === '', 'the Acme job is cleared');
  equal(JSON.stringify(optionValues('#est-job')), JSON.stringify(['', DECK]), "the other customer's job is offered");

  await click(button('Save & Close', dialog() ?? document), 'Save & Close');
  const patch = await until(() => sent(calls, 'PATCH', `/api/estimates/${EST}`)[0], 'the estimate is saved');
  equal(body(patch).customerId, OTHER, 'the new customer is sent');
  equal(body(patch).jobId, null, 'no job is sent');
  equal(body(patch).salesRepId, RITA, 'the rep stays');
  await unmount();
});

domTest('Credit memo: the saved P.O. Number shows and a change is sent', async () => {
  const memo = {
    id: CM,
    memoNumber: 5,
    refNumber: 'CM-5',
    customerId: ACME,
    date: '2026-03-04T00:00:00.000Z',
    status: 'open',
    total: '100.00',
    unapplied: '100.00',
    refundedAmount: '0',
    memo: null,
  };
  const calls = stubFetch({
    'GET /api/credit-memos': [memo],
    [`GET /api/credit-memos/${CM}`]: {
      ...memo,
      taxRateId: null,
      poNumber: 'PO-9',
      lines: [{ itemId: null, description: 'Return', quantity: '1', rate: '100', taxable: false, restock: true }],
      applications: [],
    },
    [`PATCH /api/credit-memos/${CM}`]: memo,
    [`PUT /api/credit-memos/${CM}`]: memo,
    'GET /api/customers': customers,
    'GET /api/accounts': [],
    'GET /api/items': { items: [] },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': jobs,
    'GET /api/preferences': { company: {}, my: {} },
  });
  await mount(
    <>
      <CreditMemosPage />
      <Toaster />
    </>,
  );
  await click(await until(() => document.querySelector('[aria-label="Edit credit memo"]'), 'the row Edit button'), 'Edit credit memo');
  await until(() => $<HTMLInputElement>('#cm-po')?.value === 'PO-9', 'the saved P.O. number shows');
  await setValue($('#cm-po'), 'PO-10', 'the P.O. Number');
  await click(button('Save & Close', dialog() ?? document), 'Save & Close');
  const save = await until(
    () => [...sent(calls, 'PATCH', `/api/credit-memos/${CM}`), ...sent(calls, 'PUT', `/api/credit-memos/${CM}`)][0],
    'the memo is saved',
  );
  equal(body(save).poNumber, 'PO-10', 'the new P.O. number is sent');
  await unmount();
});

domTest('Invoice: a line’s service date is sent with the new invoice', async () => {
  const calls = stubFetch({
    'GET /api/invoices': [],
    'GET /api/customers': customers,
    'GET /api/email/status': { configured: false },
    'GET /api/items': { items: [] },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/preferences': { company: {}, my: {} },
    [`GET /api/billables?customerId=${ACME}`]: { costs: [], time: [], mileage: [] },
    'POST /api/invoices': { __status: 201, body: { id: id(50), invoiceNumber: 1001, refNumber: '1001' } },
  });
  await mount(
    <>
      <InvoicesPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/New Invoice/), 'the New Invoice button'), 'New Invoice');
  const customer = await until(() => $<HTMLInputElement>('#inv-customer'), 'the Customer:Job field');
  customer.focus();
  await settle();
  await typeText('Acme');
  await press('Tab');
  await setValue($('input[placeholder="Description"]'), 'Framing', 'line 1 description');
  await setValue($('[aria-label="Line 1 quantity"]'), '2', 'line 1 quantity');
  await setValue($('[aria-label="Line 1 rate"]'), '50', 'line 1 rate');
  await setValue($('[aria-label="Line 1 service date"]'), '2026-05-28', 'line 1 service date');
  await click(button('Save & Close', dialog() ?? document), 'Save & Close');
  const post = await until(() => sent(calls, 'POST', '/api/invoices')[0], 'the invoice is saved');
  const lines = body(post).lines as Array<Record<string, unknown>>;
  equal(lines[0].serviceDate, '2026-05-28', 'the service date is sent');
  await unmount();
});

void runDomTests();
