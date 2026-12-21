// Gap audit G15: Preferences let a company define custom fields for Vendors and Items, but no
// screen entered or showed their values. The vendor and item forms now have the fields and save
// them through POST /api/custom-fields/values.
import * as React from 'react';
import VendorsPage from '@/app/vendors/page';
import ItemsPage from '@/app/items/page';
import { Toaster } from '@/components/ui';
import { $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

const DEFS = { customer: [], vendor: [{ name: 'Region' }, { name: 'Rep' }], item: [{ name: 'Shelf' }], invoice: [] };

const VENDOR = {
  id: 'v1', displayName: 'Acme Supply', companyName: null, email: null, phone: null, terms: null, is1099: false, balance: '0.00',
  isActive: true, notes: null, customFields: { Region: 'West' },
};
const ITEM = {
  id: 'i1', name: 'Widget', sku: null, type: 'non_inventory', description: null, salesPrice: '5.00', purchaseCost: null, reorderPoint: null,
  taxable: true, isActive: true, unitOfMeasure: null, quantityOnHand: null, averageCost: null, incomeAccountId: null, expenseAccountId: null,
  assetAccountId: null, customFields: { Shelf: 'A-1' }, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
};

function stubAll() {
  return stubFetch({
    'GET /api/custom-fields': DEFS,
    'POST /api/custom-fields/values': (c: FetchCall) => ({ ...(c.body as object) }),
    'GET /api/vendors': [VENDOR],
    'PATCH /api/vendors/v1': VENDOR,
    'POST /api/vendors': { __status: 201, body: { ...VENDOR, id: 'v9', displayName: 'New Vendor', customFields: null } },
    'GET /api/items': { items: [ITEM] },
    'PATCH /api/items/i1': { item: ITEM },
    'POST /api/items': { __status: 201, body: { item: { ...ITEM, id: 'i9', name: 'Gadget', customFields: null } } },
    'GET /api/accounts': [],
    'GET /api/currencies': [],
    'GET /api/lists/terms': { entries: [] },
    'GET /api/type-lists/vendor': { types: [] },
    'GET /api/preferences': { company: {}, my: {} },
  });
}

async function setValue(el: HTMLInputElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $$('[role="dialog"]')[0] ?? null;
/** The custom field input labelled `name` in the open form. */
function field(name: string): HTMLInputElement | null {
  const box = dialog()?.querySelector('[data-custom-fields]');
  const label = Array.from(box?.querySelectorAll('label') ?? []).find((l) => textOf(l).trim() === name);
  return label ? (box!.querySelector<HTMLInputElement>(`#${label.getAttribute('for')}`) ?? null) : null;
}
const valuesSent = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/custom-fields/values').map((c) => c.body);

domTest('Vendors: the form shows the custom fields, and an edit saves only what changed', async () => {
  const calls = stubAll();
  await mount(
    <>
      <Toaster />
      <VendorsPage />
    </>,
  );
  await until(() => textOf().includes('Acme Supply'), 'the vendor list');
  await click(await until(() => $$<HTMLButtonElement>('button[title="Edit vendor"]')[0], 'the edit button'), 'Edit vendor');
  const region = await until(() => field('Region'), 'the Region field');
  equal(region.value, 'West', "the vendor's stored value is shown");
  equal(field('Rep')?.value, '', 'a field with no value is blank');

  // Nothing changed: nothing is sent for the custom fields.
  await click(button('Save Changes', dialog()!), 'Save Changes');
  await until(() => calls.some((c) => c.method === 'PATCH' && c.path === '/api/vendors/v1'), 'the vendor save');
  await until(() => !dialog(), 'the form to close');
  equal(valuesSent(calls).length, 0, 'no custom-field save when nothing changed');

  // Change one, clear nothing else: only that field goes.
  await click($$<HTMLButtonElement>('button[title="Edit vendor"]')[0], 'Edit vendor');
  await setValue(await until(() => field('Region'), 'the Region field'), 'East', 'Region');
  await setValue(field('Rep'), 'Dana', 'Rep');
  await click(button('Save Changes', dialog()!), 'Save Changes');
  await until(() => valuesSent(calls).length === 1 || null, 'the custom-field save');
  equal(JSON.stringify(valuesSent(calls)[0]), JSON.stringify({ entity: 'vendor', id: 'v1', values: { Region: 'East', Rep: 'Dana' } }), 'what was sent');
});

domTest('Vendors: a cleared field is sent as blank, and a new vendor saves what was filled in', async () => {
  const calls = stubAll();
  await mount(
    <>
      <Toaster />
      <VendorsPage />
    </>,
  );
  await until(() => textOf().includes('Acme Supply'), 'the vendor list');
  await click(await until(() => $$<HTMLButtonElement>('button[title="Edit vendor"]')[0], 'the edit button'), 'Edit vendor');
  await setValue(await until(() => field('Region'), 'the Region field'), '', 'Region');
  await click(button('Save Changes', dialog()!), 'Save Changes');
  await until(() => valuesSent(calls).length === 1 || null, 'the custom-field save');
  equal(JSON.stringify(valuesSent(calls)[0]), JSON.stringify({ entity: 'vendor', id: 'v1', values: { Region: '' } }), 'the cleared field');
  await until(() => !dialog(), 'the form to close');

  await click(button('Add Vendor'), 'Add Vendor');
  await until(() => field('Region'), 'the Region field on a new vendor');
  const name = Array.from(dialog()!.querySelectorAll<HTMLInputElement>('input')).find((i) => /display/i.test(`${i.id} ${i.name} ${i.placeholder}`)) ?? dialog()!.querySelector<HTMLInputElement>('input');
  await setValue(name, 'New Vendor', 'the vendor name');
  await setValue(field('Rep'), 'Lee', 'Rep');
  await click(button('Create Vendor', dialog()!), 'Create Vendor');
  await until(() => valuesSent(calls).length === 2 || null, 'the custom-field save of the new vendor');
  equal(JSON.stringify(valuesSent(calls)[1]), JSON.stringify({ entity: 'vendor', id: 'v9', values: { Rep: 'Lee' } }), 'the new vendor gets its values');
});

domTest('Items: the form shows the custom fields and saves them', async () => {
  const calls = stubAll();
  await mount(
    <>
      <Toaster />
      <ItemsPage />
    </>,
  );
  await until(() => textOf().includes('Widget'), 'the item list');
  await click(await until(() => $$<HTMLButtonElement>('button[title="Edit item"]')[0], 'the edit button'), 'Edit item');
  const shelf = await until(() => field('Shelf'), 'the Shelf field');
  equal(shelf.value, 'A-1', "the item's stored value is shown");
  check(!field('Region'), "a vendor's field is not on the item form");
  await setValue(shelf, 'B-4', 'Shelf');
  await click(button('Save Changes', dialog()!), 'Save Changes');
  await until(() => valuesSent(calls).length === 1 || null, 'the custom-field save');
  equal(JSON.stringify(valuesSent(calls)[0]), JSON.stringify({ entity: 'item', id: 'i1', values: { Shelf: 'B-4' } }), 'what was sent');
});

void runDomTests();
