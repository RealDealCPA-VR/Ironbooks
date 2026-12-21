// Gap audit batch B089 (F40-09): an assembly's build point is its Reorder Point (Reminders lists
// the assembly under Assemblies to Build when on hand falls to it), but the item form only ever
// said "Reorder Point". An inventory item with parts is now labelled with QuickBooks' name,
// Build Point, with a line saying what it does; an inventory part without parts keeps Reorder Point.
import * as React from 'react';
import ItemsPage from '@/app/items/page';
import { Toaster } from '@/components/ui';
import { $, $$, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const baseItem = {
  sku: null, description: null, salesPrice: '5.00', purchaseCost: null, taxable: true, unitOfMeasure: null,
  averageCost: null, incomeAccountId: null, expenseAccountId: null, assetAccountId: null, barcode: null,
  trackingMode: 'none', weight: null, preferredVendorId: null, salesTaxCodeId: null, uomSetId: null, customFields: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', isActive: true,
};
const TABLE = { ...baseItem, id: '55555555-5555-4555-8555-555555555555', name: 'Table', type: 'inventory', quantityOnHand: '2', reorderPoint: '3' };
const LEG = { ...baseItem, id: '66666666-6666-4666-8666-666666666666', name: 'Table leg', type: 'inventory', quantityOnHand: '40', reorderPoint: '12' };

function stub() {
  return stubFetch({
    'GET /api/items': { items: [TABLE, LEG] },
    'GET /api/accounts': [],
    'GET /api/custom-fields': { customer: [], vendor: [], item: [], invoice: [] },
    'GET /api/vendors': [],
    'GET /api/lists/sales-tax-codes': { entries: [] },
    'GET /api/uom-sets': { sets: [] },
    'GET /api/preferences': { company: {}, my: {} },
    [`GET /api/items/${TABLE.id}/components`]: {
      components: [{ componentItemId: LEG.id, name: 'Table leg', sku: null, type: 'inventory', quantity: '4', description: null, salesPrice: '5.00', taxable: true, unitOfMeasure: null, incomeAccountId: null }],
    },
    [`GET /api/items/${LEG.id}/components`]: { components: [] },
  });
}

function withUrl(search: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${search}`);
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
const pointLabel = () => $('label[for="item-reorder-point"]');

domTest('Edit Item: an inventory item with parts names its point Build Point', async () => {
  const calls = stub();
  withUrl(`?focus=${TABLE.id}`);
  try {
    await mount(
      <>
        <Toaster />
        <ItemsPage />
      </>,
    );
    await until(dialog, 'Edit Item opens');
    equal($<HTMLInputElement>('#item-name')?.value, 'Table', 'it is the assembly');
    await until(() => textOf(pointLabel()) === 'Build Point', 'the point is labelled Build Point');
    equal($<HTMLInputElement>('#item-reorder-point')?.value, '3', 'it is the item\'s reorder point value');
    check(textOf(dialog()).includes('Assemblies to Build'), 'a line says Reminders lists it under Assemblies to Build');
    check(calls.some((c) => c.method === 'GET' && c.path === `/api/items/${TABLE.id}/components`), 'the parts were looked up');
  } finally {
    withUrl('');
  }
});

domTest('Edit Item: an inventory part without parts keeps Reorder Point', async () => {
  const calls = stub();
  withUrl(`?focus=${LEG.id}`);
  try {
    await mount(
      <>
        <Toaster />
        <ItemsPage />
      </>,
    );
    await until(dialog, 'Edit Item opens');
    equal($<HTMLInputElement>('#item-name')?.value, 'Table leg', 'it is the part');
    await until(() => calls.some((c) => c.method === 'GET' && c.path === `/api/items/${LEG.id}/components`), 'the parts were looked up');
    await settle(60);
    equal(textOf(pointLabel()), 'Reorder Point', 'the point keeps its Reorder Point label');
    check(!textOf(dialog()).includes('Assemblies to Build'), 'no Assemblies to Build line');
  } finally {
    withUrl('');
  }
});

runDomTests();
