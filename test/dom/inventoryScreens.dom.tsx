// Gap audit F40-11: no screen test rendered an inventory screen, so a payload a page sends that
// its route refuses went unseen. FIFO Receive and Consume, and the item form (a new inventory item
// with stock on hand, and an edit), are driven here, and what each sends is checked against the
// route's own body schema, as the route checks it. Build Assemblies has its own screen test
// (test/dom/assemblyComponents.dom.tsx).
import * as React from 'react';
import FifoPage from '@/app/fifo/page';
import ItemsPage from '@/app/items/page';
import { Toaster } from '@/components/ui';
import { fifoActionSchema } from '@/lib/validation/inventory';
import { createItemSchema, updateItemSchema } from '@/lib/validation/items';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const WIDGET = { id: '11111111-1111-4111-8111-111111111111', name: 'Widget', sku: 'W-1' };
const GADGET = { id: '22222222-2222-4222-8222-222222222222', name: 'Gadget', sku: null };

const VALUATION = {
  items: [
    {
      itemId: WIDGET.id, itemName: 'Widget', sku: 'W-1', totalQuantity: '12', totalValue: '48.00',
      layers: [{ layerId: 'l1', date: '2026-03-01T00:00:00.000Z', quantityRemaining: '12', unitCost: '4.00', layerValue: '48.00' }],
    },
  ],
  grandTotal: '48.00',
};

const ACCOUNTS = [
  { id: 'a0000000-0000-4000-8000-000000000001', code: '4000', name: 'Sales Income', type: 'revenue', subtype: null },
  { id: 'a0000000-0000-4000-8000-000000000002', code: '5000', name: 'Cost of Goods Sold', type: 'expense', subtype: null },
  { id: 'a0000000-0000-4000-8000-000000000003', code: '1300', name: 'Inventory Asset', type: 'asset', subtype: 'inventory' },
];

async function setValue(el: HTMLInputElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
const posts = (calls: FetchCall[], path: string, method = 'POST') => calls.filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);
const loads = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'GET' && c.path === path).length;

/** The route's own schema check, as it runs it: the issues it would answer 400 with, or none. */
function schemaIssues(schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: (string | number)[]; message: string }> } } }, body: unknown): string {
  const r = schema.safeParse(body);
  return r.success ? '' : (r.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

function stubFifo(over: Record<string, unknown> = {}) {
  return stubFetch({
    'GET /api/fifo': VALUATION,
    'GET /api/items': { items: [WIDGET, GADGET] },
    'POST /api/fifo': (c: FetchCall) => ({ __status: 201, body: { ok: true, action: (c.body as { action?: string }).action } }),
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/customers': [],
    'GET /api/jobs': [],
    ...over,
  });
}

async function mountFifo() {
  await mount(
    <>
      <Toaster />
      <FifoPage />
    </>,
  );
  await until(() => textOf().includes('Widget') && textOf().includes('Grand Total'), 'the FIFO valuation');
}

domTest('FIFO: Receive Stock sends what the route reads, the valuation reloads', async () => {
  const calls = stubFifo();
  await mountFifo();
  await click(button('Receive Stock'), 'Receive Stock');
  const form = await until(() => dialog(), 'the Receive Stock form');
  await until(() => $$('#receive-item option').length === 3 || null, 'the item choices');
  await setValue($<HTMLSelectElement>('#receive-item'), GADGET.id, 'Item');
  await setValue($<HTMLInputElement>('#receive-qty'), '10', 'Quantity');
  await setValue($<HTMLInputElement>('#receive-cost'), '4.25', 'Unit Cost');
  await setValue($<HTMLInputElement>('#receive-date'), '2026-03-05', 'Date');
  await setValue($<HTMLInputElement>('#receive-memo'), 'PO 1234', 'Memo');
  const before = loads(calls, '/api/fifo');
  await click(button(/Receive & Post GL/, form), 'Receive & Post GL');
  await until(() => posts(calls, '/api/fifo').length === 1 || null, 'the receive request');
  const sent = posts(calls, '/api/fifo')[0];
  equal(
    JSON.stringify({ action: sent.action, itemId: sent.itemId, quantity: sent.quantity, unitCost: sent.unitCost, date: sent.date, memo: sent.memo }),
    JSON.stringify({ action: 'receive', itemId: GADGET.id, quantity: '10', unitCost: '4.25', date: '2026-03-05', memo: 'PO 1234' }),
    'the receive body',
  );
  equal(schemaIssues(fifoActionSchema, sent), '', 'the route\'s schema takes it');
  await until(() => loads(calls, '/api/fifo') > before || null, 'the valuation loaded again');
  await until(() => !dialog() || null, 'the form closed');
  check(textOf().includes('Stock received'), 'the confirmation is shown');
});

domTest("FIFO: a row's Consume picks its item; the body has no cost, and the route's schema takes it", async () => {
  const calls = stubFifo();
  await mountFifo();
  const row = await until(() => $$('tr').find((tr) => textOf(tr).includes('Widget') && textOf(tr).includes('W-1')), 'the Widget row');
  await click(button(/^Consume$/, row), 'Consume on the row');
  const form = await until(() => dialog(), 'the Consume Stock form');
  equal($<HTMLSelectElement>('#consume-item')?.value, WIDGET.id, 'the row\'s item is chosen');
  await setValue($<HTMLInputElement>('#consume-qty'), '3', 'Quantity');
  await setValue($<HTMLInputElement>('#consume-date'), '2026-03-06', 'Date');
  await click(button(/Consume & Post COGS/, form), 'Consume & Post COGS');
  await until(() => posts(calls, '/api/fifo').length === 1 || null, 'the consume request');
  const sent = posts(calls, '/api/fifo')[0];
  equal(
    JSON.stringify({ action: sent.action, itemId: sent.itemId, quantity: sent.quantity, date: sent.date }),
    JSON.stringify({ action: 'consume', itemId: WIDGET.id, quantity: '3', date: '2026-03-06' }),
    'the consume body',
  );
  check(!('unitCost' in sent), 'no unit cost is sent: the layers give the cost');
  equal(schemaIssues(fifoActionSchema, sent), '', 'the route\'s schema takes it');
  await until(() => textOf().includes('Stock consumed'), 'the confirmation');
});

domTest('FIFO: a refusal is shown and the form stays open with what was typed', async () => {
  const calls = stubFifo({
    'POST /api/fifo': reply(409, { error: 'That date is on or before the closing date.', code: 'PERIOD_CLOSED' }),
  });
  await mountFifo();
  await click(button('Consume Stock'), 'Consume Stock');
  const form = await until(() => dialog(), 'the Consume Stock form');
  await until(() => $$('#consume-item option').length === 3 || null, 'the item choices');
  await setValue($<HTMLSelectElement>('#consume-item'), WIDGET.id, 'Item');
  await setValue($<HTMLInputElement>('#consume-qty'), '2', 'Quantity');
  const before = loads(calls, '/api/fifo');
  await click(button(/Consume & Post COGS/, form), 'Consume & Post COGS');
  await until(() => textOf().includes('on or before the closing date'), "the server's words");
  check(dialog(), 'the form is still open');
  equal($<HTMLInputElement>('#consume-qty')?.value, '2', 'what was typed is kept');
  equal(loads(calls, '/api/fifo'), before, 'nothing is reloaded');
});

const STORED = {
  id: '33333333-3333-4333-8333-333333333333', name: 'Bolt', sku: 'B-7', type: 'inventory', description: null, salesPrice: '2.00',
  purchaseCost: '0.80', reorderPoint: '50', taxable: true, isActive: true, unitOfMeasure: null, quantityOnHand: '120', averageCost: '0.80',
  incomeAccountId: ACCOUNTS[0].id, expenseAccountId: ACCOUNTS[1].id, assetAccountId: ACCOUNTS[2].id, barcode: null, trackingMode: 'none',
  weight: null, preferredVendorId: null, salesTaxCodeId: null, uomSetId: null, customFields: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

function stubItems() {
  return stubFetch({
    'GET /api/items': { items: [STORED] },
    'GET /api/accounts': ACCOUNTS,
    'POST /api/items': { __status: 201, body: { item: { ...STORED, id: '44444444-4444-4444-8444-444444444444', name: 'Hinge' } } },
    'PATCH /api/items/33333333-3333-4333-8333-333333333333': { item: STORED },
    'GET /api/custom-fields': { customer: [], vendor: [], item: [], invoice: [] },
    'GET /api/vendors': [],
    'GET /api/lists/sales-tax-codes': { entries: [] },
    'GET /api/uom-sets': { sets: [] },
    'GET /api/preferences': { company: { inventoryEnabled: true }, my: {} },
  });
}

async function mountItems() {
  await mount(
    <>
      <Toaster />
      <ItemsPage />
    </>,
  );
  await until(() => textOf().includes('Bolt'), 'the item list');
}

domTest('Items: a new inventory item with stock on hand sends what the route reads', async () => {
  const calls = stubItems();
  await mountItems();
  await click(await until(() => button('Add Item'), 'the Add Item button'), 'Add Item');
  const form = await until(() => dialog(), 'the Add Item form');
  await setValue($<HTMLInputElement>('#item-name'), 'Hinge', 'Name');
  await until(() => $$('#item-type option').some((o) => (o as HTMLOptionElement).value === 'inventory') || null, 'the Inventory type');
  await setValue($<HTMLSelectElement>('#item-type'), 'inventory', 'Type');
  await setValue(await until(() => $<HTMLInputElement>('#item-sales-price'), 'Sales Price'), '3.50', 'Sales Price');
  await setValue($<HTMLInputElement>('#item-purchase-cost'), '1.20', 'Purchase Cost');
  await setValue($<HTMLSelectElement>('#item-income-acct'), ACCOUNTS[0].id, 'Income Account');
  await setValue($<HTMLSelectElement>('#item-expense-acct'), ACCOUNTS[1].id, 'Expense / COGS Account');
  await until(() => $$('#item-asset-acct option').length === 2 || null, 'the inventory asset account choice');
  await setValue($<HTMLSelectElement>('#item-asset-acct'), ACCOUNTS[2].id, 'Inventory Asset Account');
  await setValue($<HTMLInputElement>('#item-reorder-point'), '25', 'Reorder Point');
  await setValue($<HTMLInputElement>('#item-open-qty'), '40', 'Quantity on hand');
  await setValue($<HTMLInputElement>('#item-open-value'), '48.00', 'Total value');
  await setValue($<HTMLInputElement>('#item-open-asof'), '2026-03-01', 'As of');
  await click(button('Create Item', form), 'Create Item');
  await until(() => posts(calls, '/api/items').length === 1 || null, 'the create request');
  const sent = posts(calls, '/api/items')[0];
  equal(
    JSON.stringify({
      name: sent.name, type: sent.type, salesPrice: sent.salesPrice, purchaseCost: sent.purchaseCost, reorderPoint: sent.reorderPoint,
      incomeAccountId: sent.incomeAccountId, expenseAccountId: sent.expenseAccountId, assetAccountId: sent.assetAccountId,
      openingQuantity: sent.openingQuantity, openingValue: sent.openingValue,
    }),
    JSON.stringify({
      name: 'Hinge', type: 'inventory', salesPrice: '3.50', purchaseCost: '1.20', reorderPoint: '25',
      incomeAccountId: ACCOUNTS[0].id, expenseAccountId: ACCOUNTS[1].id, assetAccountId: ACCOUNTS[2].id,
      openingQuantity: '40', openingValue: '48.00',
    }),
    'the create body',
  );
  check(typeof sent.openingAsOf === 'string' && String(sent.openingAsOf).startsWith('2026-03-01'), `the as-of date is sent (got ${String(sent.openingAsOf)})`);
  equal(schemaIssues(createItemSchema, sent), '', "the route's schema takes it");
  await until(() => !dialog() || null, 'the form closed');
});

domTest('Items: an edit of an inventory item sends no opening stock, and the route takes it', async () => {
  const calls = stubItems();
  await mountItems();
  await click(await until(() => $$<HTMLButtonElement>('button[title="Edit item"]')[0], 'the edit button'), 'Edit item');
  const form = await until(() => dialog(), 'the Edit Item form');
  check(!$('#item-open-qty'), 'no opening stock on an edit');
  await setValue($<HTMLInputElement>('#item-reorder-point'), '60', 'Reorder Point');
  await click(button('Save Changes', form), 'Save Changes');
  const path = `/api/items/${STORED.id}`;
  await until(() => posts(calls, path, 'PATCH').length === 1 || null, 'the edit request');
  const sent = posts(calls, path, 'PATCH')[0];
  equal(sent.reorderPoint, '60', 'the new reorder point');
  equal(sent.assetAccountId, ACCOUNTS[2].id, 'the asset account it had');
  check(!('openingQuantity' in sent), 'no opening quantity');
  equal(schemaIssues(updateItemSchema, sent), '', "the route's schema takes it");
});

runDomTests();
