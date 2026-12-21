// Gap audit B008, on screen:
//  - F23-03 / F36-05: a voided estimate or sales order showed Email next to Print, and the email
//    went out as if the form still stood. A void row now keeps Print (the PDF says VOID) and has
//    no Email button, as credit memos, receipts and purchase orders already do.
//  - F30-02: a sales receipt could not be tagged to a job, so job profitability never counted
//    receipt revenue. The Customer field is now QuickBooks' Customer:Job: picking a job sets the
//    customer and every line is saved with the job.
import * as React from 'react';
import { domTest, mount, equal, check, until, runDomTests, $$, button, click, settle, stubFetch, textOf, type FetchCall } from './kit';
import { Toaster } from '@/components/ui';
import EstimatesPage from '@/app/estimates/page';
import SalesOrdersPage from '@/app/sales-orders/page';
import SalesReceiptsPage from '@/app/sales-receipts/page';

const CUSTOMERS = [
  { id: 'c1', displayName: 'Harbor Homes' },
  { id: 'c2', displayName: 'Lakeside Co' },
];
const JOBS = [
  { id: 'j1', name: 'Dock rebuild', customerId: 'c1' },
  { id: 'j2', name: 'Boathouse', customerId: 'c2' },
];

const estimate = (id: string, n: number, status: string) => ({
  id,
  estimateNumber: n,
  refNumber: String(n),
  customerId: 'c1',
  date: '2026-06-01',
  expirationDate: null,
  status,
  subtotal: '100.00',
  taxAmount: '0.00',
  total: '100.00',
  memo: null,
  convertedInvoiceId: null,
  amountInvoiced: '0.00',
});
const order = (id: string, n: number, status: string) => ({
  id,
  orderNumber: n,
  refNumber: String(n),
  customerId: 'c1',
  date: '2026-06-01',
  total: '50.00',
  status,
  convertedInvoiceId: null,
});

const printButtons = () => $$('button[aria-label="Print or save as PDF"]');
const emailButtons = () => $$('button[aria-label="Email this form"]');

async function voidRowHasPrintOnly(page: React.ReactNode, rowText: string) {
  await mount(
    <>
      {page}
      <Toaster />
    </>,
  );
  await until(() => textOf().includes(rowText) || null, 'the list');
  await until(() => printButtons().length === 2 || null, 'a Print button on both rows');
  equal(emailButtons().length, 1, 'only the live row offers Email');
  const voidRow = printButtons()
    .map((b) => b.closest('tr'))
    .find((tr) => tr && /VOID/.test(tr.textContent ?? ''));
  check(voidRow, 'the void row');
  check(!voidRow.querySelector('button[aria-label="Email this form"]'), 'the void row has no Email button');
  check(voidRow.querySelector('button[aria-label="Print or save as PDF"]'), 'the void row keeps Print');
}

domTest('Estimates: a voided estimate keeps Print but has no Email', async () => {
  stubFetch({
    'GET /api/estimates': [estimate('e1', 1001, 'open'), estimate('e2', 1002, 'void')],
    'GET /api/customers': CUSTOMERS,
    'GET /api/items': { items: [] },
    'GET /api/preferences': { company: {}, my: {} },
  });
  await voidRowHasPrintOnly(<EstimatesPage />, '1002');
});

domTest('Sales orders: a voided sales order keeps Print but has no Email', async () => {
  stubFetch({
    'GET /api/sales-orders': [order('o1', 2001, 'open'), order('o2', 2002, 'void')],
    'GET /api/customers': CUSTOMERS,
    'GET /api/items': { items: [] },
    'GET /api/preferences': { company: {}, my: {} },
  });
  await voidRowHasPrintOnly(<SalesOrdersPage />, '2002');
});

const formDialog = () => $$('[role="dialog"]')[0] ?? null;
const customerSelect = () => formDialog()?.querySelector<HTMLSelectElement>('#sr-customer') ?? null;

async function choose(el: HTMLSelectElement | null, value: string, what: string) {
  check(el instanceof HTMLSelectElement, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}
async function typeInto(el: HTMLInputElement | null | undefined, value: string, what: string) {
  check(el instanceof HTMLInputElement, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

const RECEIPT_STUBS = {
  'GET /api/customers': CUSTOMERS,
  'GET /api/jobs': JOBS,
  'GET /api/items': { items: [] },
  'GET /api/accounts': [],
  'GET /api/tax-rates': [],
  'GET /api/preferences': { company: {}, my: {} },
};

domTest('Sales receipt: picking a Customer:Job sets the customer and saves every line with the job', async () => {
  const calls: FetchCall[] = stubFetch({
    ...RECEIPT_STUBS,
    'GET /api/sales-receipts': [],
    'POST /api/sales-receipts': { id: 'sr9', receiptNumber: 9, refNumber: '9' },
  });
  await mount(
    <>
      <SalesReceiptsPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/New Sales Receipt/), 'the New button'), 'New');
  const select = await until(() => customerSelect(), 'the Customer:Job field');
  await until(() => Array.from(select.options).some((o) => o.value === 'job:j1') || null, 'the jobs in the Customer:Job field');
  equal(
    Array.from(select.options).map((o) => o.text).join(' | '),
    'Walk-in / no customer | Harbor Homes | Harbor Homes:Dock rebuild | Lakeside Co | Lakeside Co:Boathouse',
    'each customer, then its jobs',
  );
  await choose(select, 'job:j1', 'Customer:Job');
  equal(customerSelect()!.value, 'job:j1', 'the job stays picked');

  const row = formDialog()!.querySelector('[data-grid-row]')!;
  await typeInto(row.querySelector<HTMLInputElement>('input[placeholder="Description"]'), 'Dock boards', 'description');
  await typeInto(row.querySelector<HTMLInputElement>('input[aria-label="Line 1 quantity"]'), '1', 'quantity');
  await typeInto(row.querySelector<HTMLInputElement>('input[placeholder="0.00"]'), '400', 'rate');
  await click(button(/Save & Close/, formDialog()!), 'Save & Close');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/sales-receipts'), 'the save');
  const body = post.body as { customerId: string; lines: Array<{ description: string; jobId: string | null }> };
  equal(body.customerId, 'c1', "the job's customer");
  equal(JSON.stringify(body.lines.map((l) => [l.description, l.jobId])), JSON.stringify([['Dock boards', 'j1']]), 'the line carries the job');
});

domTest('Sales receipt: an edit shows the job the lines were saved with', async () => {
  stubFetch({
    ...RECEIPT_STUBS,
    'GET /api/sales-receipts': [
      { id: 'sr1', receiptNumber: 1, refNumber: '1', customerId: 'c1', customerName: 'Harbor Homes', date: '2026-06-01', method: 'cash', reference: null, subtotal: '400.00', taxAmount: '0.00', total: '400.00', status: 'paid' },
    ],
    'GET /api/sales-receipts/sr1': {
      id: 'sr1',
      receiptNumber: 1,
      refNumber: '1',
      customerId: 'c1',
      customerName: 'Harbor Homes',
      date: '2026-06-01',
      method: 'cash',
      reference: null,
      subtotal: '400.00',
      taxAmount: '0.00',
      total: '400.00',
      status: 'paid',
      depositAccountId: null,
      taxRateId: null,
      memo: null,
      lines: [{ itemId: null, description: 'Dock boards', quantity: '1.0000', rate: '400.0000', taxable: false, jobId: 'j1' }],
    },
  });
  await mount(
    <>
      <SalesReceiptsPage />
      <Toaster />
    </>,
  );
  await click(await until(() => $$('button[aria-label="Edit sales receipt"]')[0] ?? null, 'the Edit button'), 'Edit');
  await until(() => customerSelect()?.value === 'job:j1' || null, 'the job shown in Customer:Job');
});

void runDomTests();
