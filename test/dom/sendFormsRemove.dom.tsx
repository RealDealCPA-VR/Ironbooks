// Gap audit F36-10: PATCH /api/sales-forms/:kind/:id/flags was called by no screen. Print & Send
// Forms now has QB's Remove: "Remove from list" takes the picked forms off the queue without
// sending or printing them (it clears "To be emailed" in the email queue, "To be printed" in the
// print queue).
import * as React from 'react';
import SendFormsPage from '@/app/invoices/send-forms/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until, type FetchCall } from './kit';

const form = (kind: string, id: string, number: string) => ({
  kind,
  id,
  number,
  date: '2026-12-01T00:00:00.000Z',
  customerId: 'c1',
  customerName: 'Acme Builders',
  customerEmail: 'ap@acme.example',
  total: '10.00',
});

const rowWith = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;

domTest('Print & Send Forms: Remove from list clears the mark of the picked forms only', async () => {
  let emailQueue = [form('invoice', 'inv-1', '1001'), form('estimate', 'est-1', 'E-5')];
  let printQueue = [form('sales_receipt', 'sr-1', 'SR-3')];
  const calls = stubFetch({
    'GET /api/sales-forms/queue': (call: FetchCall) => ({ items: call.path.includes('mode=print') ? printQueue : emailQueue }),
    'GET /api/email/status': { configured: true },
    'GET /api/customers': [],
    'PATCH /api/sales-forms/estimate/est-1/flags': () => {
      emailQueue = emailQueue.filter((f) => f.id !== 'est-1');
      return { id: 'est-1', toBeEmailed: false };
    },
    'PATCH /api/sales-forms/sales_receipt/sr-1/flags': () => {
      printQueue = [];
      return { id: 'sr-1', toBePrinted: false };
    },
  });
  await mount(
    <>
      <Toaster />
      <SendFormsPage />
    </>,
  );
  await until(() => rowWith('#1001') && rowWith('#E-5'), 'the forms to be emailed', 5000);
  // Only the estimate.
  await click($('[aria-label="Select Invoice 1001"]'), 'untick the invoice');
  await until(() => textOf().includes('1 selected'), 'one form picked');
  await click(button('Remove from list'), 'Remove from list');
  await until(() => !rowWith('#E-5') && rowWith('#1001'), 'the estimate leaves the queue');
  const patches = calls.filter((c) => c.method === 'PATCH');
  equal(JSON.stringify(patches.map((c) => [c.path, c.body])), JSON.stringify([['/api/sales-forms/estimate/est-1/flags', { toBeEmailed: false }]]), 'clears To be emailed on that form only');
  check(!calls.some((c) => c.method === 'POST'), 'nothing is sent');
  await until(() => textOf().includes('1 form taken off the list.'), 'says so');

  // The print queue clears To be printed.
  await click(button('To be printed'), 'To be printed');
  await until(() => rowWith('#SR-3'), 'the forms to be printed');
  await until(() => textOf().includes('1 selected'), 'the form to print is picked');
  await click(button('Remove from list'), 'Remove from list');
  await until(() => textOf().includes('Nothing waiting'), 'the print queue is empty');
  const last = calls.filter((c) => c.method === 'PATCH').at(-1)!;
  equal(JSON.stringify([last.path, last.body]), JSON.stringify(['/api/sales-forms/sales_receipt/sr-1/flags', { toBePrinted: false }]), 'clears To be printed');
});

runDomTests();
