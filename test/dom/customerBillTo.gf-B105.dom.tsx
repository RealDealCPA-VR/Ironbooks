// Gap audit F01-11 / F36-02: the Add and Edit Customer form had no Bill To address and no credit
// limit, so both could only be set through Add/Edit Multiple or an import, invoices printed no
// Bill To, and the credit-limit question on invoices never came up for a customer made here.
// Driven in a browser window (test/customerBillTo.gf-B105.dom.test.ts):
//  - Add Customer sends the Bill To typed (only the parts with text) and the credit limit;
//  - Edit Customer shows the saved ones, leaves them out of a save that did not touch them, sends
//    a changed address whole and an emptied credit limit as null, and an emptied address as null.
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
const SAVED = customer('c1', 'Acme', {
  billingAddress: { line1: '1 Main St', city: 'Springfield', state: 'IL', zip: '62701' },
  creditLimit: '1500.00',
});

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/customers': [SAVED],
    'GET /api/jobs': [],
    'GET /api/tax-rates': [],
    'GET /api/type-lists/customer': { types: [] },
    'GET /api/pricing/levels': { levels: [] },
    'GET /api/lists/terms': { entries: [] },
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

domTest('Add Customer: the Bill To address and the credit limit typed are sent', async () => {
  const calls = stubFetch(routes({ 'POST /api/customers': customer('c9', 'Brand New LLC') }));
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  await until(() => editOf('Acme'), 'the customer list');
  await click(button('Add Customer'), 'Add Customer');
  const box = await until(() => dialogTitled('Add Customer'), 'the Add Customer form');
  check(textOf(box).includes('Bill To address'), 'the form has a Bill To address');
  await setValue($<HTMLInputElement>('#displayName', box), 'Brand New LLC', 'the display name');
  await setValue($<HTMLInputElement>('#billLine1', box), '22 Elm Rd', 'the Bill To street');
  await setValue($<HTMLInputElement>('#billCity', box), 'Dayton', 'the Bill To city');
  await setValue($<HTMLInputElement>('#billState', box), 'OH', 'the Bill To state');
  await setValue($<HTMLInputElement>('#billZip', box), '45402', 'the Bill To ZIP');
  await setValue($<HTMLInputElement>('#creditLimit', box), '5000.00', 'the credit limit');
  await click(button('Create Customer', box), 'Create Customer');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/customers'), 'the customer is created');
  const b = sent.body as Record<string, unknown>;
  equal(
    JSON.stringify(b.billingAddress),
    JSON.stringify({ line1: '22 Elm Rd', city: 'Dayton', state: 'OH', zip: '45402' }),
    'the Bill To is sent with only the parts typed',
  );
  equal(b.creditLimit, '5000.00', 'the credit limit typed');
  await until(() => !dialogTitled('Add Customer'), 'the form closes');
  await unmount();
});

domTest('Add Customer: nothing typed in Bill To or credit limit sends neither', async () => {
  const calls = stubFetch(routes({ 'POST /api/customers': customer('c8', 'Plain Co') }));
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  await until(() => editOf('Acme'), 'the customer list');
  await click(button('Add Customer'), 'Add Customer');
  const box = await until(() => dialogTitled('Add Customer'), 'the Add Customer form');
  await setValue($<HTMLInputElement>('#displayName', box), 'Plain Co', 'the display name');
  await click(button('Create Customer', box), 'Create Customer');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/customers'), 'the customer is created');
  const b = sent.body as Record<string, unknown>;
  check(!('billingAddress' in b), `no Bill To is sent (got ${JSON.stringify(b)})`);
  check(!('creditLimit' in b), `no credit limit is sent (got ${JSON.stringify(b)})`);
  await unmount();
});

domTest('Edit Customer: the saved Bill To and credit limit are shown, kept, changed and removed', async () => {
  const calls = stubFetch(routes({ 'PATCH /api/customers/c1': (call: FetchCall) => ({ ...SAVED, ...(call.body as object) }) }));
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  const patches = () => calls.filter((c) => c.method === 'PATCH' && c.path === '/api/customers/c1').map((c) => c.body as Record<string, unknown>);
  const openEdit = async () => {
    await click(await until(() => editOf('Acme'), 'the Edit button of Acme'), 'Edit Acme');
    return until(() => dialogTitled('Edit: Acme'), 'the Edit Customer form');
  };

  // Shown as saved; a save that changes only the phone leaves both alone.
  let box = await openEdit();
  equal($<HTMLInputElement>('#billLine1', box)?.value, '1 Main St', 'the saved street is shown');
  equal($<HTMLInputElement>('#billCity', box)?.value, 'Springfield', 'the saved city is shown');
  equal($<HTMLInputElement>('#billZip', box)?.value, '62701', 'the saved ZIP is shown');
  equal($<HTMLInputElement>('#creditLimit', box)?.value, '1500.00', 'the saved credit limit is shown');
  await setValue($<HTMLInputElement>('#phone', box), '555-0100', 'the phone');
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patches().length === 1, 'the phone is saved');
  check(!('billingAddress' in patches()[0]), `an untouched Bill To is not sent (got ${JSON.stringify(patches()[0])})`);
  check(!('creditLimit' in patches()[0]), `an untouched credit limit is not sent (got ${JSON.stringify(patches()[0])})`);
  await until(() => !dialogTitled('Edit: Acme'), 'the form closes');

  // A changed city sends the whole address; an emptied credit limit is removed (null).
  box = await openEdit();
  await setValue($<HTMLInputElement>('#billCity', box), 'Chicago', 'the city');
  await setValue($<HTMLInputElement>('#billLine2', box), 'Suite 4', 'the second line');
  await setValue($<HTMLInputElement>('#creditLimit', box), '', 'the credit limit');
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patches().length === 2, 'the second change is saved');
  equal(
    JSON.stringify(patches()[1].billingAddress),
    JSON.stringify({ line1: '1 Main St', line2: 'Suite 4', city: 'Chicago', state: 'IL', zip: '62701' }),
    'the changed address is sent whole',
  );
  check('creditLimit' in patches()[1] && patches()[1].creditLimit === null, `the emptied credit limit is sent as null (got ${JSON.stringify(patches()[1])})`);
  await until(() => !dialogTitled('Edit: Acme'), 'the form closes again');

  // Every part emptied: the address is removed (null).
  box = await openEdit();
  for (const id of ['billLine1', 'billCity', 'billState', 'billZip']) await setValue($<HTMLInputElement>(`#${id}`, box), '', id);
  await click(button('Save Changes', box), 'Save Changes');
  await until(() => patches().length === 3, 'the third change is saved');
  check('billingAddress' in patches()[2] && patches()[2].billingAddress === null, `an emptied Bill To is sent as null (got ${JSON.stringify(patches()[2])})`);
  await unmount();
});

runDomTests();
