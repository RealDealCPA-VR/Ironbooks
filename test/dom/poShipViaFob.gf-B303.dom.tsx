// Gap audit F49-04 (batch B303), driven in a browser window (test/poShipViaFob.gf-B303.dom.test.ts):
// purchase orders have Ship Via and F.O.B. fields (0106), printed in the template's fields of the
// same names. The P.O. form shows the saved values, and Save sends what is typed (blank = none).
import * as React from 'react';
import PurchaseOrdersPage from '@/app/purchase-orders/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR = id(4);
const EXPENSE = id(5);
const PO = id(14);

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const formShows = (value: string) => Array.from(dialog()?.querySelectorAll('input') ?? []).some((i) => i.value === value);
const saves = (calls: FetchCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);

async function setField(el: Element | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

domTest('Purchase order: Ship Via and F.O.B. load with the order and are saved as typed', async () => {
  const po = {
    id: PO,
    poNumber: 3,
    refNumber: 'PO-3',
    vendorId: VENDOR,
    date: '2026-03-03T00:00:00.000Z',
    expectedDate: null,
    total: '40.00',
    status: 'open',
    convertedBillId: null,
    memo: null,
    shipVia: 'UPS Ground',
    fob: 'Origin',
  };
  const calls = stubFetch({
    'GET /api/purchase-orders': [po],
    [`GET /api/purchase-orders/${PO}`]: {
      ...po,
      shipTo: null,
      shipToCustomerId: null,
      lines: [
        { id: id(200), itemId: null, accountId: EXPENSE, description: 'Paper', quantity: '4', rate: '10', amount: '40.00', quantityBilled: '0', lineOrder: 0, customerId: null, jobId: null, classId: null },
      ],
    },
    [`PATCH /api/purchase-orders/${PO}`]: po,
    'GET /api/vendors': [{ id: VENDOR, displayName: 'Supplier' }],
    'GET /api/accounts': [{ id: EXPENSE, code: '6000', name: 'Supplies', type: 'expense', subtype: 'operating_expenses' }],
    'GET /api/items': { items: [] },
    'GET /api/customers': [],
    'GET /api/jobs': [],
    'GET /api/classes': [],
  });
  await mount(
    <>
      <PurchaseOrdersPage />
      <Toaster />
    </>,
  );
  await until(() => textOf().includes('PO-3'), 'the PO is listed');
  await click(await until(() => button('Edit'), 'the row Edit button'), 'Edit');
  await until(() => formShows('Paper'), 'the PO opens with its line');
  await settle(150);

  const via = $<HTMLInputElement>('#po-ship-via');
  const fob = $<HTMLInputElement>('#po-fob');
  check(via && fob, 'the form has Ship Via and F.O.B.');
  equal(via!.value, 'UPS Ground', 'Ship Via shows the saved value');
  equal(fob!.value, 'Origin', 'F.O.B. shows the saved value');
  equal(via!.maxLength, 100, 'Ship Via takes at most 100 characters');

  await setField(via, ' FedEx Freight ', 'Ship Via');
  await setField(fob, '', 'F.O.B.');
  await click(button('Save & Close'), 'Save & Close');
  await until(() => saves(calls, 'PATCH', `/api/purchase-orders/${PO}`).length === 1 || null, 'the PO is saved');
  const body = saves(calls, 'PATCH', `/api/purchase-orders/${PO}`)[0].body as Record<string, unknown>;
  equal(body.shipVia, 'FedEx Freight', 'the typed Ship Via is sent, trimmed');
  equal(body.fob, null, 'a blank F.O.B. is sent as none');
  await unmount();
});

domTest('Purchase order: a new order sends the Ship Via typed, and leaves out a blank F.O.B.', async () => {
  const calls = stubFetch({
    'GET /api/purchase-orders': [],
    'POST /api/purchase-orders': { id: PO, poNumber: 4, refNumber: 'PO-4' },
    'GET /api/vendors': [{ id: VENDOR, displayName: 'Supplier' }],
    'GET /api/accounts': [{ id: EXPENSE, code: '6000', name: 'Supplies', type: 'expense', subtype: 'operating_expenses' }],
    'GET /api/items': { items: [] },
    'GET /api/customers': [],
    'GET /api/jobs': [],
    'GET /api/classes': [],
  });
  await mount(
    <>
      <PurchaseOrdersPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button('New Purchase Order') ?? button('New PO'), 'the New button'), 'New');
  await until(() => $('#po-ship-via'), 'the new PO form');
  equal($<HTMLInputElement>('#po-ship-via')!.value, '', 'a new order starts with no Ship Via');
  equal($<HTMLInputElement>('#po-fob')!.value, '', 'a new order starts with no F.O.B.');
  await setField($('#po-ship-via'), 'Will call', 'Ship Via');
  const vendor = $<HTMLSelectElement>('#po-vendor');
  check(vendor, 'the vendor picker');
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(vendor, VENDOR);
  vendor!.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  const selects = Array.from(dialog()?.querySelectorAll('select') ?? []);
  const accountSelect = selects.find((s) => Array.from(s.options).some((o) => o.value === EXPENSE));
  check(accountSelect, 'the line account picker');
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(accountSelect, EXPENSE);
  accountSelect!.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
  const numberInputs = Array.from(dialog()?.querySelectorAll<HTMLInputElement>('input[inputmode="decimal"], input[type="number"]') ?? []);
  check(numberInputs.length >= 2, 'the line quantity and rate');
  await setField(numberInputs[0], '2', 'quantity');
  await setField(numberInputs[1], '5', 'rate');
  await click(button('Save & Close'), 'Save & Close');
  await until(() => saves(calls, 'POST', '/api/purchase-orders').length === 1 || null, 'the PO is created');
  const body = saves(calls, 'POST', '/api/purchase-orders')[0].body as Record<string, unknown>;
  equal(body.shipVia, 'Will call', 'the typed Ship Via is sent');
  check(!('fob' in body) || body.fob === undefined, 'a blank F.O.B. is left out');
  await unmount();
});

void runDomTests();
