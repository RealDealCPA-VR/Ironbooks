// Gap audit F28-06 / F40-12: Purchase Orders' Receive & Bill window showed one "Billed" figure per
// line, the line's quantityBilled, which also counts what an item receipt received and nobody has
// billed yet. GET /api/receiving/po/:id has the two apart and no screen called it. The window now
// shows Ordered, Received, Billed and Remaining, says where to bill what was received on a receipt,
// and still bills (with the merged figure under Received) when the status cannot be read.
import * as React from 'react';
import PurchaseOrdersPage from '@/app/purchase-orders/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const PO = {
  id: 'po1',
  poNumber: 1001,
  refNumber: null,
  vendorId: 'v1',
  date: '2026-11-02T00:00:00.000Z',
  expectedDate: null,
  status: 'partial',
  total: '1250.00',
  memo: null,
  convertedBillId: null,
  closedManually: false,
};
const LINES = [
  // 6 of 10 received: 2 billed, 4 on an item receipt not billed yet.
  { id: 'l1', itemId: 'i1', accountId: null, description: 'Widgets', quantity: '10.0000', rate: '100.0000', amount: '1000.00', quantityBilled: '6.0000', lineOrder: 0 },
  // All 5 received and billed.
  { id: 'l2', itemId: 'i2', accountId: null, description: 'Gadgets', quantity: '5.0000', rate: '40.0000', amount: '200.00', quantityBilled: '5.0000', lineOrder: 1 },
  // Nothing received yet.
  { id: 'l3', itemId: null, accountId: 'a1', description: 'Freight', quantity: '1.0000', rate: '50.0000', amount: '50.00', quantityBilled: '0.0000', lineOrder: 2 },
];
const STATUS = {
  purchaseOrderId: 'po1',
  poNumber: 1001,
  status: 'partial',
  computedStatus: 'partial',
  lines: [
    { lineId: 'l1', itemId: 'i1', description: 'Widgets', ordered: '10.0000', received: '6.0000', billed: '2.0000', rate: '100.0000' },
    { lineId: 'l2', itemId: 'i2', description: 'Gadgets', ordered: '5.0000', received: '5.0000', billed: '5.0000', rate: '40.0000' },
    { lineId: 'l3', itemId: null, description: 'Freight', ordered: '1.0000', received: '0.0000', billed: '0.0000', rate: '50.0000' },
  ],
};

function stub(status: unknown): FetchCall[] {
  return stubFetch({
    'GET /api/purchase-orders': [PO],
    'GET /api/vendors': [{ id: 'v1', displayName: 'Acme Supply', email: null }],
    'GET /api/accounts': [{ id: 'a1', code: '5100', name: 'Freight In', type: 'expense' }],
    'GET /api/items': { items: [{ id: 'i1', name: 'Widget' }, { id: 'i2', name: 'Gadget' }] },
    'GET /api/purchase-orders/po1': { ...PO, lines: LINES },
    'GET /api/receiving/po/po1': status,
    'POST /api/purchase-orders/po1': { id: 'bill1' },
  });
}

const dialog = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Receive & Bill')) ?? null;
const cell = (line: string, col: string) => textOf($(`[data-po-line="${line}"] [data-col="${col}"]`));

async function openReceiveBill() {
  await click(await until(() => button(/Receive & Bill/), 'the Receive & Bill button'), 'Receive & Bill');
  return until(() => (dialog() && $('[data-po-line="l1"]') ? dialog() : null), 'the Receive & Bill window with its lines');
}

domTest('Receive & Bill shows Received and Billed apart, and says where to bill what a receipt received', async () => {
  const calls = stub(STATUS);
  await mount(
    <>
      <Toaster />
      <PurchaseOrdersPage />
    </>,
  );
  const dlg = await openReceiveBill();
  check(textOf(dlg).includes('Received') && textOf(dlg).includes('Billed'), 'the window has Received and Billed columns');
  check(calls.some((c) => c.method === 'GET' && c.path === '/api/receiving/po/po1'), 'it reads the receiving status of the PO');
  await until(() => cell('l1', 'billed') === '2', 'the billed quantity of the first line');
  equal(cell('l1', 'received'), '6', 'line 1 received');
  equal(cell('l2', 'received'), '5', 'line 2 received');
  equal(cell('l2', 'billed'), '5', 'line 2 billed');
  equal(cell('l3', 'received'), '0', 'line 3 received');
  equal(cell('l3', 'billed'), '0', 'line 3 billed');
  const note = $('[data-received-not-billed]', dlg);
  check(note, 'a note about what was received but not billed');
  check(textOf(note).includes('One line has items received on an item receipt that are not billed yet'), `the note says what (got "${textOf(note)}")`);
  check(note.querySelector('a[href="/receive-bill"]'), 'and links to Enter Bill for Received Items');

  // Billing is unchanged: the remaining (not received) quantities are billed from the PO.
  await click(button('Create Bill', dlg), 'Create Bill');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/purchase-orders/po1') ?? null, 'the bill is created');
  const sent = post.body as { action: string; lines: { lineId: string; quantity: string }[] };
  equal(sent.action, 'convert', 'it converts the PO');
  equal(JSON.stringify(sent.lines), JSON.stringify([{ lineId: 'l1', quantity: '4' }, { lineId: 'l3', quantity: '1' }]), 'the remaining quantities');
});

domTest('without the receiving status the window still bills, with the merged figure under Received', async () => {
  const calls = stub(reply(500, { error: 'down' }));
  await mount(
    <>
      <Toaster />
      <PurchaseOrdersPage />
    </>,
  );
  const dlg = await openReceiveBill();
  await settle(80);
  equal(cell('l1', 'received'), '6', 'line 1 shows the merged figure');
  equal(cell('l1', 'billed'), '—', 'and no billed figure it cannot know');
  check(!$('[data-received-not-billed]', dlg), 'no note without the status');
  await click(button('Create Bill', dlg), 'Create Bill');
  await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/purchase-orders/po1') ?? null, 'the bill is still created');
});

runDomTests();
