// Gap audit batch B017, in a browser window:
//  - F02-10 / F23-09 / F45-08: a failed A/P check on Data Integrity had no Rebuild button, and the
//    checks no rebuild can repair said nothing; now the A/P check offers "Recompute invoice & bill
//    balances" and the others say what to do (lib/integrityRepairs.ts).
//  - F40-05: a deactivated item could not be made active again from any screen; the Item List has
//    Show inactive and Make Active.
//  - F40-04: FIFO Receive / Consume had no site, bin, serial or lot fields, so a tracked item could
//    not become FIFO; the item form never sent its opening stock's costing.
//  - F40-06: a bundle's parts could not be found from the item form; it now lists them and links to
//    Build products, which opens on the bundle.
import * as React from 'react';
import AssembliesPage from '@/app/assemblies/page';
import FifoPage from '@/app/fifo/page';
import IntegrityPage from '@/app/integrity/page';
import ItemsPage from '@/app/items/page';
import { Toaster } from '@/components/ui';
import { fifoActionSchema } from '@/lib/validation/inventory';
import { createItemSchema } from '@/lib/validation/items';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto =
    el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
const sent = (calls: FetchCall[], method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);
function schemaIssues(schema: { safeParse: (v: unknown) => { success: boolean; error?: { issues: Array<{ path: (string | number)[]; message: string }> } } }, body: unknown): string {
  const r = schema.safeParse(body);
  return r.success ? '' : (r.error?.issues ?? []).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

// ── Data Integrity ────────────────────────────────────────────────────────────

const ok = (detail: string) => ({ ok: true, detail });
const BOOKS = {
  inBalance: true,
  checkedAt: '2026-12-20T10:00:00.000Z',
  trialBalance: { ...ok('Debits 10.00 = Credits 10.00'), totalDebit: '10.00', totalCredit: '10.00' },
  balanceSheet: { ...ok('Assets 10.00'), totalAssets: '10.00', totalLiabilitiesAndEquity: '10.00' },
  cashBasisBalanceSheet: { ...ok('Assets 10.00'), totalAssets: '10.00', totalLiabilitiesAndEquity: '10.00' },
  accountBalances: { ...ok('All match'), drifted: 0 },
  guards: { ...ok('All active'), missing: [] },
};
const CHECKS = [
  { name: 'Journal entries balanced', ok: false, detail: '1 unbalanced entry found: je-9.' },
  { name: 'Cached account balances match GL', ok: true, detail: 'All 40 account balances are consistent with the GL.' },
  { name: 'A/R control account matches open invoices', ok: true, detail: 'A/R balance 0.00 matches.' },
  { name: 'A/P control account matches open bills', ok: false, detail: 'A/P balance 180.00 does not match the open bills (100.00; difference 80.00).' },
  { name: 'No cross-company journal entry lines', ok: true, detail: 'No cross-company account references found.' },
  { name: 'Database ledger guards active', ok: false, detail: '1 database guard is missing or disabled: bka_je_guard.' },
];
const ACTIONS = [
  { action: 'account_balances', title: 'Recompute account balances from the GL', description: 'Resets cached balances.' },
  { action: 'document_balances', title: 'Recompute invoice & bill balances', description: 'Recomputes balances due.' },
  { action: 'item_quantities', title: 'Recompute inventory quantities from FIFO layers', description: 'Resets quantities.' },
  { action: 'orphaned_audit_refs', title: 'Remove orphaned audit references', description: 'Deletes orphaned rows.' },
];

const checkRow = (name: string) => $(`[data-integrity-check="${name}"]`);

domTest('Data Integrity: a failed A/P check can be rebuilt; the checks no rebuild repairs say what to do', async () => {
  const calls = stubFetch({
    'GET /api/integrity': { checks: CHECKS, allOk: false },
    'GET /api/integrity/books-in-balance': BOOKS,
    'GET /api/import/rebuild': { actions: ACTIONS },
    'GET /api/import/rebuild?action=document_balances': {
      action: 'document_balances',
      count: 1,
      fixes: [{ id: 'b1', label: 'Bill 77', current: 'amountPaid 200.00, balanceDue 100.00, status partial', expected: 'amountPaid 120.00, balanceDue 180.00, status partial' }],
    },
  });
  await mount(
    <>
      <Toaster />
      <IntegrityPage />
    </>,
  );
  const ap = await until(() => checkRow('A/P control account matches open bills'), 'the A/P check');
  await until(() => textOf().includes('3 checks failed'), 'the failed checks');

  // The A/P check offers the repair that fixes it.
  const preview = button('Preview Rebuild', ap);
  check(preview, 'the failed A/P check has Preview Rebuild');
  check(button(/^Rebuild$/, ap), 'the failed A/P check has Rebuild');
  await click(preview, 'Preview Rebuild');
  await until(() => calls.some((c) => c.path === '/api/import/rebuild?action=document_balances') || null, 'the preview of Recompute invoice & bill balances');
  await until(() => textOf().includes('Bill 77'), 'the bill the rebuild would repair');

  // A check no rebuild can repair says so, and what to do instead, with no Rebuild button.
  const unbalanced = checkRow('Journal entries balanced')!;
  check(!button('Preview Rebuild', unbalanced), 'no Preview Rebuild on unbalanced entries');
  check(textOf(unbalanced).includes('No rebuild can repair this'), `the unbalanced-entries check says it cannot be rebuilt (got "${textOf(unbalanced)}")`);
  const restore = unbalanced.querySelector<HTMLAnchorElement>('a[href="/backup"]');
  check(restore, 'it links to Back Up & Restore');
  const guards = checkRow('Database ledger guards active')!;
  check(!button('Preview Rebuild', guards), 'no Preview Rebuild on the ledger guards');
  check(/Close and reopen the company file/.test(textOf(guards)), 'the ledger guards check says to reopen the file');

  // A check that passed shows neither.
  const passed = checkRow('Cached account balances match GL')!;
  check(!button('Preview Rebuild', passed) && !passed.querySelector('[data-integrity-advice]'), 'a passed check offers nothing');
});

// ── Item List ─────────────────────────────────────────────────────────────────

const ACCOUNTS = [
  { id: 'a0000000-0000-4000-8000-000000000001', code: '4000', name: 'Sales Income', type: 'revenue', subtype: null },
  { id: 'a0000000-0000-4000-8000-000000000003', code: '1300', name: 'Inventory Asset', type: 'asset', subtype: 'inventory' },
];
const baseItem = {
  sku: null, description: null, salesPrice: '5.00', purchaseCost: null, reorderPoint: null, taxable: true, unitOfMeasure: null,
  quantityOnHand: '0', averageCost: null, incomeAccountId: null, expenseAccountId: null, assetAccountId: null, barcode: null,
  trackingMode: 'none', weight: null, preferredVendorId: null, salesTaxCodeId: null, uomSetId: null, customFields: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const BOLT = { ...baseItem, id: '33333333-3333-4333-8333-333333333333', name: 'Bolt', type: 'inventory', isActive: true };
const BASKET = { ...baseItem, id: '55555555-5555-4555-8555-555555555555', name: 'Gift Basket', type: 'bundle', isActive: true };
const MUG = { ...baseItem, id: '66666666-6666-4666-8666-666666666666', name: 'Mug', type: 'inventory', isActive: true };

function stubItems(state: { oldActive: boolean }) {
  const OLD = () => ({ ...baseItem, id: '44444444-4444-4444-8444-444444444444', name: 'Old Widget', type: 'service', isActive: state.oldActive });
  return stubFetch({
    'GET /api/items': () => ({ items: [BOLT, BASKET, ...(state.oldActive ? [OLD()] : [])] }),
    'GET /api/items?includeInactive=true': () => ({ items: [BOLT, BASKET, OLD()] }),
    [`GET /api/items/${BASKET.id}/components`]: {
      components: [{ componentItemId: MUG.id, name: 'Mug', quantity: '2.0000', type: 'inventory', salesPrice: '8.00', taxable: true }],
    },
    'GET /api/accounts': ACCOUNTS,
    'POST /api/items': (c: FetchCall) => ({ __status: 201, body: { item: { ...BOLT, id: '77777777-7777-4777-8777-777777777777', name: (c.body as { name: string }).name } } }),
    'PATCH /api/items/44444444-4444-4444-8444-444444444444': (c: FetchCall) => {
      state.oldActive = (c.body as { isActive?: boolean }).isActive === true;
      return { item: OLD() };
    },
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

domTest('Item List: Show inactive lists a deactivated item, and Make Active brings it back', async () => {
  const state = { oldActive: false };
  const calls = stubItems(state);
  await mountItems();
  check(!textOf().includes('Old Widget'), 'the inactive item is not on the active list');

  const showInactive = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive'));
  await click(showInactive ?? null, 'Show inactive');
  const row = await until(() => $('[data-item-row="44444444-4444-4444-8444-444444444444"]'), 'the inactive item under Show inactive');
  check(textOf(row).includes('Inactive'), 'the row says it is inactive');
  check(!row.querySelector('button[title="Deactivate item"]'), 'an inactive row has no Deactivate');

  await click(button(/Make Active/, row), 'Make Active');
  await until(() => textOf().includes('"Old Widget" is active again.'), 'the confirmation');
  const patches = sent(calls, 'PATCH', '/api/items/44444444-4444-4444-8444-444444444444');
  equal(patches.length, 1, 'one PATCH was sent');
  equal(JSON.stringify(patches[0]), JSON.stringify({ isActive: true }), 'it only makes the item active');
  await until(() => {
    const r = $('[data-item-row="44444444-4444-4444-8444-444444444444"]');
    return r && !button(/Make Active/, r) && r.querySelector('button[title="Deactivate item"]');
  }, 'the row is active again, with Deactivate');

  // The deactivate question says how to bring an item back.
  await click($$<HTMLButtonElement>('button[title="Deactivate item"]')[0], 'Deactivate on a row');
  await until(() => textOf(dialog()).includes('Show inactive') || null, 'the deactivate question says how to make it active again');
});

domTest('Item List: a new inventory item can open its stock at FIFO cost; tracked stock is pointed to FIFO Inventory', async () => {
  const calls = stubItems({ oldActive: false });
  await mountItems();
  await click(button('Add Item'), 'Add Item');
  const form = await until(() => dialog(), 'the Add Item form');
  await setValue($<HTMLInputElement>('#item-name'), 'Hinge', 'Name');
  await until(() => $$('#item-type option').some((o) => (o as HTMLOptionElement).value === 'inventory') || null, 'the Inventory type');
  await setValue($<HTMLSelectElement>('#item-type'), 'inventory', 'Type');
  check(form.querySelector('[data-costing-hint] a[href="/fifo"]'), 'the costing hint links to FIFO Inventory');

  // Serial-tracked: no opening stock fields, a pointer to where its stock is added instead.
  await setValue($<HTMLSelectElement>('#item-tracking'), 'serial', 'Serial / Lot Tracking');
  check(!$('#item-open-qty'), 'no opening quantity for a serial-tracked item');
  const note = await until(() => $('[data-opening-tracked]'), 'the note for tracked stock');
  check(note.querySelector('a[href="/fifo"]') && note.querySelector('a[href="/inventory-sites"]'), 'it links to FIFO Inventory and Inventory Sites');

  // Untracked, FIFO costing.
  await setValue($<HTMLSelectElement>('#item-tracking'), 'none', 'Serial / Lot Tracking');
  await setValue(await until(() => $<HTMLInputElement>('#item-open-qty'), 'Quantity on hand'), '40', 'Quantity on hand');
  await setValue($<HTMLInputElement>('#item-open-value'), '48.00', 'Total value');
  equal($<HTMLSelectElement>('#item-open-costing')?.value, 'average', 'average cost is the default');
  await setValue($<HTMLSelectElement>('#item-open-costing'), 'fifo', 'Costing');
  await click(button('Create Item', form), 'Create Item');
  await until(() => sent(calls, 'POST', '/api/items').length === 1 || null, 'the create request');
  const body = sent(calls, 'POST', '/api/items')[0];
  equal(body.openingCosting, 'fifo', 'the opening stock is costed FIFO');
  equal(body.openingQuantity, '40', 'the opening quantity');
  equal(body.trackingMode, 'none', 'untracked');
  equal(schemaIssues(createItemSchema, body), '', "the route's schema takes it");
});

domTest('Item List: a bundle shows its parts and links to Build products; a new bundle says where its parts go', async () => {
  stubItems({ oldActive: false });
  await mountItems();
  const row = await until(() => $(`[data-item-row="${BASKET.id}"]`), 'the bundle row');
  await click(row.querySelector('button[title="Edit item"]'), 'Edit the bundle');
  const parts = await until(() => $('[data-bundle-parts]'), 'the parts section');
  await until(() => textOf(parts).includes('Mug × 2') || null, 'the bundle lists its parts');
  const link = parts.querySelector<HTMLAnchorElement>(`a[href="/assemblies?focus=${BASKET.id}"]`);
  check(link && textOf(link).includes('Add or change the parts'), 'a link opens Build products on the bundle');
  await click(button('Cancel', dialog()!), 'Cancel');
  await until(() => !dialog() || null, 'the form closed');

  await click(button('Add Item'), 'Add Item');
  await until(() => dialog(), 'the Add Item form');
  await setValue($<HTMLSelectElement>('#item-type'), 'bundle', 'Type');
  const help = await until(() => $('[data-bundle-parts]'), 'the bundle guidance on a new item');
  check(help.querySelector('a[href="/assemblies"]') && textOf(help).includes('Add Component'), `a new bundle says how to add its parts (got "${textOf(help)}")`);
});

// ── FIFO Inventory ────────────────────────────────────────────────────────────

const SITE_MAIN = 'aaaaaaaa-0000-4000-8000-000000000001';
const SITE_EAST = 'aaaaaaaa-0000-4000-8000-000000000002';
const SERIAL = { id: '88888888-8888-4888-8888-888888888888', name: 'Drill (serial)', sku: null, type: 'inventory', trackingMode: 'serial' };
const LOTTED = { id: '99999999-9999-4999-8999-999999999999', name: 'Glue (lot)', sku: null, type: 'inventory', trackingMode: 'lot' };

function stubFifo() {
  return stubFetch({
    'GET /api/fifo': {
      items: [{ itemId: LOTTED.id, itemName: LOTTED.name, sku: null, totalQuantity: '5', totalValue: '10.00', layers: [{ layerId: 'l1', date: '2026-03-01T00:00:00.000Z', quantityRemaining: '5', unitCost: '2.00', layerValue: '10.00' }] }],
      grandTotal: '10.00',
    },
    'GET /api/items': { items: [SERIAL, LOTTED] },
    'POST /api/fifo': { __status: 201, body: { ok: true } },
    'GET /api/inventory-sites': [
      { id: SITE_MAIN, name: 'Main', isDefault: true, isActive: true },
      { id: SITE_EAST, name: 'East', isDefault: false, isActive: true },
    ],
    'GET /api/inventory-sites/bins': [],
    'GET /api/inventory-sites/reports': { serials: [], lots: [{ lotNumber: 'L-7', siteId: SITE_EAST, quantity: '5', expirationDate: null }] },
    'GET /api/accounts': [],
    'GET /api/classes': [],
    'GET /api/customers': [],
    'GET /api/jobs': [],
  });
}

domTest('FIFO: Receive Stock takes the site and serial numbers of a serial-tracked item; Consume takes the lot', async () => {
  const calls = stubFifo();
  await mount(
    <>
      <Toaster />
      <FifoPage />
    </>,
  );
  await until(() => textOf().includes('Grand Total'), 'the FIFO valuation');

  await click(button('Receive Stock'), 'Receive Stock');
  const form = await until(() => dialog(), 'the Receive Stock form');
  await until(() => $$('#receive-item option').length === 3 || null, 'the item choices');
  await setValue($<HTMLSelectElement>('#receive-item'), SERIAL.id, 'Item');
  await setValue($<HTMLInputElement>('#receive-qty'), '2', 'Quantity');
  await setValue($<HTMLInputElement>('#receive-cost'), '90', 'Unit Cost');
  await setValue($<HTMLInputElement>('#receive-date'), '2026-03-05', 'Date');
  await setValue(await until(() => form.querySelector<HTMLSelectElement>('select[aria-label="Inventory site"]'), 'the site picker'), SITE_EAST, 'Site');
  await setValue(await until(() => form.querySelector<HTMLTextAreaElement>('textarea[aria-label="Serial numbers"]'), 'the serial numbers'), 'SN-1\nSN-2', 'Serial numbers');
  await click(button(/Receive & Post GL/, form), 'Receive & Post GL');
  await until(() => sent(calls, 'POST', '/api/fifo').length === 1 || null, 'the receive request');
  const receive = sent(calls, 'POST', '/api/fifo')[0];
  equal(receive.action, 'receive', 'a receive');
  equal(receive.siteId, SITE_EAST, 'the site is sent');
  equal(JSON.stringify(receive.serialNumbers), JSON.stringify(['SN-1', 'SN-2']), 'the serial numbers are sent');
  equal(schemaIssues(fifoActionSchema, receive), '', "the route's schema takes it");
  await until(() => !dialog() || null, 'the form closed');

  const row = await until(() => $$('tr').find((tr) => textOf(tr).includes('Glue (lot)')), 'the lot item row');
  await click(button(/^Consume$/, row), 'Consume on the row');
  const consumeForm = await until(() => dialog(), 'the Consume Stock form');
  await setValue($<HTMLInputElement>('#consume-qty'), '3', 'Quantity');
  await setValue($<HTMLInputElement>('#consume-date'), '2026-03-06', 'Date');
  await setValue(await until(() => consumeForm.querySelector<HTMLSelectElement>('select[aria-label="Inventory site"]'), 'the site picker'), SITE_EAST, 'Site');
  await setValue(await until(() => consumeForm.querySelector<HTMLInputElement>('input[aria-label="Lot number"]'), 'the lot number'), 'L-7', 'Lot');
  await click(button(/Consume & Post COGS/, consumeForm), 'Consume & Post COGS');
  await until(() => sent(calls, 'POST', '/api/fifo').length === 2 || null, 'the consume request');
  const consume = sent(calls, 'POST', '/api/fifo')[1];
  equal(consume.action, 'consume', 'a consume');
  equal(consume.siteId, SITE_EAST, 'the site is sent');
  equal(consume.lotNumber, 'L-7', 'the lot is sent');
  equal(schemaIssues(fifoActionSchema, consume), '', "the route's schema takes it");
});

// ── Build products opened on a bundle ────────────────────────────────────────

domTest('Build products: ?focus= opens the bundle, shows its parts and no Build / Unbuild', async () => {
  window.history.replaceState(null, '', `?focus=${BASKET.id}`);
  try {
    stubFetch({
      'GET /api/items': { items: [BASKET, MUG, BOLT] },
      'GET /api/assemblies': { assemblyItemId: BASKET.id, components: [{ id: 'c1', componentItemId: MUG.id, componentName: 'Mug', componentSku: null, quantity: '2.0000' }] },
      'GET /api/assemblies/pending': { builds: [] },
      'GET /api/inventory-sites': [{ id: SITE_MAIN, name: 'Main', isDefault: true, isActive: true }],
      'GET /api/inventory-sites/bins': [],
    });
    await mount(
      <>
        <Toaster />
        <AssembliesPage />
      </>,
    );
    await until(() => $<HTMLSelectElement>('#asm-select')?.value === BASKET.id || null, 'the bundle is chosen');
    await until(() => textOf().includes('Bill of Materials'), 'its parts');
    check(await until(() => $('[data-bundle-note]'), 'the bundle note'), 'the page says a bundle is not built');
    check(!textOf().includes('Build / Unbuild'), 'no Build / Unbuild for a bundle');
  } finally {
    window.history.replaceState(null, '', window.location.pathname);
  }
});

runDomTests();
