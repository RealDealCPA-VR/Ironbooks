// Gap audit batch B080 (F56-08): Item Listing rows opened the whole Item List. They now link to
// /items?focus=<id>, and an inactive item (which the list shows only with Show inactive on) to
// /items?focus=<id>&inactive=1 — the list then starts with Show inactive on, so the item opens.
import * as React from 'react';
import ItemsPage from '@/app/items/page';
import { Toaster } from '@/components/ui';
import { $, $$, check, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

const baseItem = {
  sku: null, description: null, salesPrice: '5.00', purchaseCost: null, reorderPoint: null, taxable: true, unitOfMeasure: null,
  quantityOnHand: '0', averageCost: null, incomeAccountId: null, expenseAccountId: null, assetAccountId: null, barcode: null,
  trackingMode: 'none', weight: null, preferredVendorId: null, salesTaxCodeId: null, uomSetId: null, customFields: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};
const BOLT = { ...baseItem, id: '33333333-3333-4333-8333-333333333333', name: 'Bolt', type: 'service', isActive: true };
const OLD = { ...baseItem, id: '44444444-4444-4444-8444-444444444444', name: 'Old Widget', type: 'service', isActive: false };

function stub() {
  return stubFetch({
    'GET /api/items': { items: [BOLT] },
    'GET /api/items?includeInactive=true': { items: [BOLT, OLD] },
    'GET /api/accounts': [],
    'GET /api/custom-fields': { customer: [], vendor: [], item: [], invoice: [] },
    'GET /api/vendors': [],
    'GET /api/lists/sales-tax-codes': { entries: [] },
    'GET /api/uom-sets': { sets: [] },
    'GET /api/preferences': { company: {}, my: {} },
  });
}

function withUrl(search: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${search}`);
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
const showInactive = () => $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive')) ?? null;

domTest('Item List: ?focus=<id>&inactive=1 lists inactive items and opens the inactive item', async () => {
  const calls = stub();
  withUrl(`?focus=${OLD.id}&inactive=1`);
  try {
    await mount(
      <>
        <Toaster />
        <ItemsPage />
      </>,
    );
    await until(dialog, 'Edit Item opens');
    equal($<HTMLInputElement>('#item-name')?.value, 'Old Widget', 'it is the inactive item');
    check(showInactive()?.checked === true, 'Show inactive is on');
    check(calls.some((c) => c.method === 'GET' && c.path === '/api/items?includeInactive=true'), 'the list was loaded with inactive items');
  } finally {
    withUrl('');
  }
});

domTest('Item List: ?focus=<id> alone keeps Show inactive off and opens an active item', async () => {
  const calls = stub();
  withUrl(`?focus=${BOLT.id}`);
  try {
    await mount(
      <>
        <Toaster />
        <ItemsPage />
      </>,
    );
    await until(dialog, 'Edit Item opens');
    equal($<HTMLInputElement>('#item-name')?.value, 'Bolt', 'it is the active item');
    check(showInactive()?.checked === false, 'Show inactive stays off');
    check(!calls.some((c) => c.path === '/api/items?includeInactive=true'), 'inactive items were not asked for');
  } finally {
    withUrl('');
  }
});

runDomTests();
