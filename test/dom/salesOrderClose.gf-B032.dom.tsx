// Gap audit F36-04: a partly invoiced sales order could not be closed from the screen, though the
// server's message says "Close it instead to cancel the backorder" when its Void or Delete is
// refused. The list row and the open form now have Close Order, which asks first and sends
// POST /api/sales-orders/:id { action: 'status', status: 'closed' }.
import * as React from 'react';
import SalesOrdersPage from '@/app/sales-orders/page';
import { Toaster } from '@/components/ui';
import { $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, unmount, type FetchCall } from './kit';

const customers = [{ id: 'c1', displayName: 'Acme', isActive: true }];
const partial = {
  id: 's1',
  orderNumber: 7,
  refNumber: 'SO-7',
  customerId: 'c1',
  date: '2026-03-02T00:00:00.000Z',
  total: '100.00',
  taxRateId: null,
  status: 'partial',
  convertedInvoiceId: null,
  customerMessageId: null,
};
const detail = {
  ...partial,
  lines: [{ id: 'sl1', itemId: null, description: 'Widgets', quantity: '10', rate: '10', amount: '100.00', taxable: false, quantityInvoiced: '4', salesTaxCodeId: null }],
};
const ASK = 'whatever is still on backorder is cancelled';
const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/sales-orders/s1');
const lastDialog = () => {
  const dialogs = $$('[role="dialog"]');
  return dialogs[dialogs.length - 1];
};

/** The server: the order is partial until the close arrives, then closed by hand (no invoice). */
function serverStubs() {
  let status = 'partial';
  const calls = stubFetch({
    'GET /api/sales-orders': () => [{ ...partial, status }],
    'GET /api/sales-orders/s1': () => ({ ...detail, status }),
    'GET /api/customers': customers,
    'POST /api/sales-orders/s1': (call: FetchCall) => {
      const body = call.body as { action?: string; status?: string };
      if (body.action === 'status' && body.status === 'closed') status = 'closed';
      return { ...partial, status };
    },
  });
  return calls;
}

domTest('Sales order: a partly invoiced order is closed from its row, after a question', async () => {
  const calls = serverStubs();
  await mount(
    <>
      <Toaster />
      <SalesOrdersPage />
    </>,
  );
  await until(() => textOf().includes('Partially Invoiced'), 'the partly invoiced order is listed');
  check(button('Invoice Backorder'), 'the row still offers Invoice Backorder');

  await click(await until(() => button('Close Order'), 'the row Close Order button'), 'Close Order');
  await until(() => textOf().includes(ASK), 'Close Order asks first and says the backorder is cancelled');
  check(textOf().includes('Close Sales Order #SO-7?'), 'the question names the order');
  equal(posts(calls).length, 0, 'nothing is sent while the question is open');

  await click(button('Close Order', lastDialog()), 'the confirmation’s Close Order');
  await until(() => posts(calls).length === 1, 'one close is sent');
  equal(JSON.stringify(posts(calls)[0].body), JSON.stringify({ action: 'status', status: 'closed' }), 'closed through the status action');

  await until(() => !textOf().includes('Partially Invoiced'), 'the list is read again after the close');
  check(textOf().includes('Closed'), 'the order now shows Closed');
  check(!/\bInvoiced\b/.test(textOf()), 'a closed-by-hand order is not labelled Invoiced');
  check(!button('Close Order'), 'a closed order offers no Close Order');
  check(!button('Invoice Backorder'), 'a closed order offers no Invoice Backorder');
  await unmount();
});

domTest('Sales order: the open form has Close Order too; cancelling the question sends nothing', async () => {
  const calls = serverStubs();
  await mount(
    <>
      <Toaster />
      <SalesOrdersPage />
    </>,
  );
  await click(await until(() => button('Edit sales order'), 'the row Edit button'), 'Edit sales order');
  await until(() => textOf().includes('Edit Sales Order #SO-7'), 'the order form opens');
  await settle(150);
  const form = $$('[role="dialog"]')[0];
  check(!button(/^Void$/, form), 'a partly invoiced order has no Void in its form (the server refuses it)');

  // Cancel first: nothing happens.
  await click(button('Close Order', form), 'the form’s Close Order');
  await until(() => textOf().includes(ASK), 'the form’s Close Order asks first');
  await click(button('Cancel', lastDialog()), 'Cancel the question');
  await until(() => !textOf().includes(ASK), 'the question closes');
  equal(posts(calls).length, 0, 'Cancel sends nothing');
  check(textOf().includes('Edit Sales Order #SO-7'), 'the form stays open after Cancel');

  await click(button('Close Order', $$('[role="dialog"]')[0]), 'the form’s Close Order again');
  await until(() => textOf().includes(ASK), 'it asks again');
  await click(button('Close Order', lastDialog()), 'the confirmation’s Close Order');
  await until(() => posts(calls).length === 1, 'one close is sent from the form');
  equal(JSON.stringify(posts(calls)[0].body), JSON.stringify({ action: 'status', status: 'closed' }), 'closed through the status action');
  await until(() => !textOf().includes('Edit Sales Order #SO-7'), 'the form closes after the order is closed');
  await until(() => textOf().includes('Closed'), 'the list shows it Closed');
  await unmount();
});

runDomTests();
