// Gap audit F02-07 / F36-12 (review item C6): Edit Customer could not remove a customer's payment
// terms, and the fix on the screen had no screen test. Driven here in a browser window
// (test/customerCenterEdit.dom.test.ts):
//  - Customer Center: a new customer is created with its terms (the main action of the screen);
//  - Edit Customer: "—" removes the terms of a customer who had a Terms list entry (termsId and
//    terms both sent as null); an older setting with no list entry is kept; another entry is sent.
import * as React from 'react';
import CustomersPage from '@/app/customers/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const NET30 = 't-net30';
const NET15 = 't-net15';
const customer = (id: string, displayName: string, over: Record<string, unknown> = {}) => ({
  id,
  displayName,
  companyName: null,
  email: null,
  phone: null,
  balance: '0.00',
  balanceTotal: '0.00',
  isActive: true,
  terms: null,
  termsId: null,
  notes: null,
  ...over,
});
const LISTED = customer('c1', 'Acme', { termsId: NET30, terms: 'Net 30' });
const OLD = customer('c2', 'Old Setting Co', { terms: 'Net 10' });

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/customers': [LISTED, OLD],
    'GET /api/jobs': [],
    'GET /api/tax-rates': [],
    'GET /api/type-lists/customer': { types: [] },
    'GET /api/pricing/levels': { levels: [] },
    'GET /api/lists/terms': {
      entries: [
        { id: NET30, name: 'Net 30', isActive: true },
        { id: NET15, name: 'Net 15', isActive: true },
      ],
    },
    'GET /api/lists/sales-tax-codes': { entries: [] },
    'GET /api/custom-fields': { customer: [], vendor: [], item: [] },
    'GET /api/preferences': { company: {}, my: {} },
    ...extra,
  };
}

const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d.querySelector('h2')).startsWith(title)) ?? null;
const editOf = (name: string) => {
  const row = $$('table tbody tr').find((r) => textOf(r).includes(name));
  return row ? row.querySelector<HTMLButtonElement>('button[title="Edit customer"]') : null;
};

domTest('Customer Center: a new customer is created with its terms', async () => {
  const calls = stubFetch(routes({ 'POST /api/customers': { ...customer('c9', 'Brand New LLC'), termsId: NET15 } }));
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  await until(() => editOf('Acme'), 'the customer list');
  await click(button('Add Customer'), 'Add Customer');
  const box = await until(() => dialogTitled('Add Customer'), 'the Add Customer form');
  await setValue($<HTMLInputElement>('#displayName', box), 'Brand New LLC', 'the display name');
  await setValue($<HTMLInputElement>('#email', box), 'ap@brandnew.example', 'the email');
  await until(() => $(`#terms option[value="${NET15}"]`, box), 'the Terms list');
  await setValue($<HTMLSelectElement>('#terms', box), NET15, 'the terms');
  await click(button('Create Customer', box), 'Create Customer');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/customers'), 'the customer is created');
  const b = sent.body as Record<string, unknown>;
  equal(b.displayName, 'Brand New LLC', 'the name typed');
  equal(b.email, 'ap@brandnew.example', 'the email typed');
  equal(b.termsId, NET15, 'the terms picked');
  await until(() => !dialogTitled('Add Customer'), 'the form closes');
  await until(() => textOf().includes('Customer created'), 'the customer is created');
  await unmount();
});

domTest('Edit Customer: "—" removes list terms; an older setting is kept; another entry is sent', async () => {
  const calls = stubFetch(
    routes({
      'PATCH /api/customers/c1': (call: FetchCall) => ({ ...LISTED, ...(call.body as object) }),
      'PATCH /api/customers/c2': (call: FetchCall) => ({ ...OLD, ...(call.body as object) }),
    }),
  );
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  const patchesOf = (id: string) => calls.filter((c) => c.method === 'PATCH' && c.path === `/api/customers/${id}`).map((c) => c.body as Record<string, unknown>);

  // A customer with a Terms list entry: "—" removes the terms.
  await click(await until(() => editOf('Acme'), 'the Edit button of Acme'), 'Edit Acme');
  let box = await until(() => dialogTitled('Edit: Acme'), 'the Edit Customer form');
  await until(() => $<HTMLSelectElement>('#terms', box)?.value === NET30, 'the saved terms are shown');
  await setValue($<HTMLSelectElement>('#terms', box), '', 'the terms');
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patchesOf('c1').length === 1, 'the change is saved');
  const removed = patchesOf('c1')[0];
  check('termsId' in removed && removed.termsId === null, `termsId is sent as null (got ${JSON.stringify(removed)})`);
  check('terms' in removed && removed.terms === null, `terms is sent as null (got ${JSON.stringify(removed)})`);
  await until(() => !dialogTitled('Edit: Acme'), 'the form closes');

  // Another entry picked: that entry is sent.
  await click(await until(() => editOf('Acme'), 'the Edit button of Acme again'), 'Edit Acme');
  box = await until(() => dialogTitled('Edit: Acme'), 'the Edit Customer form again');
  await setValue($<HTMLSelectElement>('#terms', box), NET15, 'the terms');
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patchesOf('c1').length === 2, 'the second change is saved');
  equal(patchesOf('c1')[1].termsId, NET15, 'the entry picked is sent');
  check(!('terms' in patchesOf('c1')[1]), 'with no typed terms');
  await until(() => !dialogTitled('Edit: Acme'), 'the form closes again');

  // A customer with only an older setting: its blank choice reads "Net 10 (old setting)" and is kept.
  await click(await until(() => editOf('Old Setting Co'), 'the Edit button of Old Setting Co'), 'Edit Old Setting Co');
  box = await until(() => dialogTitled('Edit: Old Setting Co'), 'the Edit Customer form of Old Setting Co');
  const blank = $<HTMLOptionElement>('#terms option[value=""]', box);
  check(textOf(blank).includes('(old setting)'), `the older setting is shown (got "${textOf(blank)}")`);
  await setValue($<HTMLInputElement>('#phone', box), '555-0100', 'the phone');
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patchesOf('c2').length === 1, 'Old Setting Co is saved');
  const kept = patchesOf('c2')[0];
  check(!('termsId' in kept) && !('terms' in kept), `the older setting is not touched (got ${JSON.stringify(kept)})`);
  equal(kept.phone, '555-0100', 'the phone typed');
  await unmount();
});

runDomTests();
