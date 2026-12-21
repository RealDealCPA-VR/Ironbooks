// Gap audit B301 (F48-05 / F49-05, migration 0102): a billable mileage trip is on the new
// invoice's "Add billable time & costs" list, adds miles x its item's price to the total, and is
// sent as billables.mileageLogIds when ticked.
import * as React from 'react';
import InvoicesPage from '@/app/invoices/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, press, runDomTests, settle, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CUST = id(1);
const ITEM = id(3);
const TRIP = id(20);

const sent = (calls: FetchCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

domTest('Invoice: a billable trip is offered under Add billable time & costs and sent when ticked', async () => {
  const calls = stubFetch({
    'GET /api/invoices': [],
    'GET /api/customers': [{ id: CUST, displayName: 'Acme', isActive: true }],
    'GET /api/email/status': { configured: false },
    'GET /api/items': { items: [{ id: ITEM, name: 'Mileage', type: 'service', salesPrice: '0.85', taxable: false, isActive: true }] },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/preferences': { company: {}, my: {} },
    [`GET /api/billables?customerId=${CUST}`]: {
      costs: [],
      time: [],
      mileage: [
        {
          id: TRIP,
          customerId: CUST,
          date: '2026-03-05T00:00:00.000Z',
          description: 'Client visit',
          miles: '42.50',
          itemId: ITEM,
          itemName: 'Mileage',
          rate: '0.85',
          amount: '36.13',
          jobId: null,
        },
      ],
    },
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
  const row = await until(() => $<HTMLLabelElement>(`[data-billable-trip="${TRIP}"]`), 'the billable trip on the Time/Costs list');
  const text = textOf(row);
  check(text.includes('Mileage') && text.includes('Client visit'), `the trip and its item show (got "${text}")`);
  check(text.includes('42.5 mi') && text.includes('$0.85'), `miles and the item price show (got "${text}")`);
  check(text.includes('$36.13'), `the amount shows (got "${text}")`);

  await click(row.querySelector('input[type="checkbox"]')!, 'tick the trip');
  await until(() => textOf().includes('1 billable item selected'), 'the trip is selected');
  check(textOf().includes('$36.13 will be added to this invoice'), 'the trip adds its amount');

  await click(button('Save & Close', document.querySelector('[role="dialog"]') ?? document), 'Save & Close');
  const post = await until(() => sent(calls, 'POST', '/api/invoices')[0], 'the invoice is saved');
  const billables = (post.body as { billables?: { mileageLogIds?: string[] } }).billables;
  equal(JSON.stringify(billables?.mileageLogIds ?? null), JSON.stringify([TRIP]), 'the trip is sent to be billed');
  await unmount();
});

void runDomTests();
