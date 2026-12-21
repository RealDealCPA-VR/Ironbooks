// Gap audit F40-08, F40-03 and F07-02 (batch B019), on the screens:
//  - FIFO Inventory's Consume note said "GL: Dr 5000 COGS / Cr 1300 Inventory", but the cost goes
//    to the item's own COGS and inventory asset accounts;
//  - Build Assemblies said "No GL journal entry is posted", but each component's cost moves
//    between the items' inventory asset accounts in its own entry;
//  - the Batch Count grid greyed out every FIFO item ("count via FIFO adjustments"), because
//    counts refused them. FIFO items are now counted through their cost layers.
import * as React from 'react';
import FifoPage from '@/app/fifo/page';
import AssembliesPage from '@/app/assemblies/page';
import InventoryOpsPage from '@/app/inventory-ops/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
const COMMON = {
  'GET /api/accounts': [],
  'GET /api/classes': [],
  'GET /api/customers': [],
  'GET /api/jobs': [],
};

domTest("FIFO Inventory: the Consume note names the item's own accounts, not 5000 / 1300", async () => {
  stubFetch({
    ...COMMON,
    'GET /api/fifo': { items: [], grandTotal: '0.00' },
    'GET /api/items': { items: [{ id: 'w', name: 'Widget', sku: null }] },
  });
  await mount(
    <>
      <Toaster />
      <FifoPage />
    </>,
  );
  await click(await until(() => button('Consume Stock'), 'Consume Stock'), 'Consume Stock');
  const form = await until(() => dialog(), 'the Consume Stock form');
  const text = textOf(form);
  check(!text.includes('Dr 5000') && !text.includes('Cr 1300'), `no fixed account numbers (got "${text}")`);
  check(text.includes("item's cost of goods sold account") && text.includes('inventory asset account'), `the note names the item's accounts (got "${text}")`);
});

domTest('Build Assemblies: the preview says the cost moves between inventory accounts', async () => {
  stubFetch({
    'GET /api/items': {
      items: [
        { id: 'kit', name: 'Kit', sku: null, type: 'inventory', quantityOnHand: '0', averageCost: '0', isActive: true, trackingMode: 'none' },
        { id: 'bolt', name: 'Bolt', sku: null, type: 'inventory', quantityOnHand: '10', averageCost: '2.00', isActive: true, trackingMode: 'none' },
      ],
    },
    'GET /api/assemblies': { assemblyItemId: 'kit', components: [{ id: 'b1', componentItemId: 'bolt', componentName: 'Bolt', componentSku: null, quantity: '2.0000' }] },
    'GET /api/assemblies/pending': { builds: [] },
    'GET /api/inventory-sites': [],
    'GET /api/inventory-sites/bins': [],
    'GET /api/inventory-sites/reports': { serials: [], lots: [] },
  });
  await mount(
    <>
      <Toaster />
      <AssembliesPage />
    </>,
  );
  await setValue(await until(() => $<HTMLSelectElement>('#asm-select'), 'the assembly picker'), 'kit', 'the assembly picker');
  await until(() => textOf().includes('What will happen'), 'the build preview');
  const text = textOf();
  check(!text.includes('No GL journal entry is posted'), 'the old "no journal entry" note is gone');
  check(text.includes('moves from its inventory asset account to the assembly'), `the note says what is posted (got "${text}")`);
  check(text.includes('FIFO items are costed from their oldest cost layers'), 'the note says how FIFO items are costed');
});

domTest('Batch Count: a FIFO item can be counted and its count is sent', async () => {
  const calls = stubFetch({
    ...COMMON,
    'GET /api/auth/me': null,
    'GET /api/inventory/reorder': { rows: [], count: 0 },
    'GET /api/inventory/stock-status': { rows: [], attentionCount: 0 },
    'GET /api/inventory/worksheet': {
      rows: [
        { id: 'avg', name: 'Avg Nut', sku: null, unitOfMeasure: null, quantityOnHand: '10.0000', averageCost: '1.0000', fifoTracked: false },
        { id: 'fifo', name: 'FIFO Bolt', sku: null, unitOfMeasure: null, quantityOnHand: '8.0000', averageCost: '0.0000', fifoTracked: true },
      ],
    },
    'POST /api/inventory/batch-count': {
      applied: [{ itemId: 'fifo', previousQty: '8.0000', countedQty: '6.0000', delta: '-2.0000', glAmount: '4.00', journalEntryId: 'je1', adjustmentAccountId: 'adj', updatedQty: '6.0000' }],
      skipped: [],
    },
  });
  await mount(
    <>
      <Toaster />
      <InventoryOpsPage />
    </>,
  );
  await click(await until(() => button('Batch Count'), 'Batch Count'), 'Batch Count');
  const form = await until(() => dialog(), 'the Batch Count form');
  const input = await until(() => form.querySelector<HTMLInputElement>('input[aria-label="Counted quantity of FIFO Bolt"]'), 'the FIFO row');
  check(!input.disabled, 'the FIFO row can be filled in');
  check(!textOf(form).includes('count via FIFO adjustments'), 'the old "count via FIFO adjustments" note is gone');
  check(textOf(form).includes('oldest cost layers'), 'the form says how a FIFO difference is valued');
  await setValue(input, '6', 'the FIFO count');
  await click(button(/Apply 1 Count/, form), 'Apply 1 Count');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/inventory/batch-count'), 'the batch count request');
  equal(JSON.stringify((sent.body as { counts: unknown }).counts), JSON.stringify([{ itemId: 'fifo', countedQty: '6' }]), 'the FIFO count is sent');
  await until(() => textOf().includes('1 count(s) applied'), 'the result');
});

runDomTests();
