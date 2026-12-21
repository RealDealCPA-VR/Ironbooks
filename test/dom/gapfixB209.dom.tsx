// Gap audit batch B209, in a browser window (F13-03 / F11-07): on the Sales Tax Items list a tax
// agency can now be deleted when nothing uses it, made inactive (hidden, and not offered to sales
// tax items) or active again, and its Edit sets (or clears) the extra account its sales tax is also
// kept in, which before only the API could set.
import * as React from 'react';
import { SalesTaxItemsPanel } from '@/components/lists/SalesTaxItemsPanel';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const ACCOUNTS = [
  { id: 'acc1000', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: 'acc2000', code: '2000', name: 'Accounts Payable', type: 'liability', subtype: 'accounts_payable' },
  { id: 'acc2100', code: '2100', name: 'Company Visa', type: 'liability', subtype: 'credit_card' },
  { id: 'acc2200', code: '2200', name: 'Sales Tax Payable', type: 'liability', subtype: 'other_current_liability' },
  { id: 'acc2210', code: '2210', name: 'State Sales Tax Payable', type: 'liability', subtype: 'other_current_liability' },
];

domTest("Sales Tax Items: Edit sets and clears an agency's extra sales tax account", async () => {
  const agencies: Array<{ id: string; name: string; liabilityAccountId: string | null }> = [
    { id: 'a1', name: 'State Dept of Revenue', liabilityAccountId: null },
  ];
  const calls = stubFetch({
    'GET /api/tax-rates?includeInactive=true': [{ id: 't1', name: 'State Tax', rate: '0.062500', agencyId: 'a1', isActive: true }],
    'GET /api/tax-agencies': () => agencies,
    'GET /api/accounts': ACCOUNTS,
    'PATCH /api/tax-agencies/a1': (call: { body: unknown }) => {
      Object.assign(agencies[0], call.body as object);
      return agencies[0];
    },
  });
  await mount(
    <>
      <Toaster />
      <SalesTaxItemsPanel />
    </>,
  );
  check(!textOf().includes('Also counts sales tax kept in'), 'no account is shown before one is set');
  await click(await until(() => button('Edit State Dept of Revenue'), 'Edit on the agency'), 'Edit');
  const picker = await until(() => $<HTMLSelectElement>('#sta-account'), 'the account picker');
  equal(
    Array.from(picker.options).map((o) => o.value).join(),
    ',acc2200,acc2210',
    'only plain liability accounts are offered (no A/P, credit card or bank)',
  );
  check(textOf().includes('Nothing posts to it'), 'the editor says nothing is posted to the account');
  await setValue(picker, 'acc2210', 'the account picker');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Tax agency saved'), 'the save confirmation');
  await until(
    () => textOf().includes('Also counts sales tax kept in 2210 · State Sales Tax Payable'),
    'the account under the agency',
  );

  // Clear it again.
  await click(button('Edit State Dept of Revenue'), 'Edit on the agency');
  const again = await until(() => $<HTMLSelectElement>('#sta-account'), 'the account picker');
  equal(again.value, 'acc2210', 'the editor opens on the account set now');
  await setValue(again, '', 'the account picker');
  await click(button('Save'), 'Save');
  await until(() => !textOf().includes('Also counts sales tax kept in'), 'the account gone from the agency');
  equal(
    JSON.stringify(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)),
    JSON.stringify([{ liabilityAccountId: 'acc2210' }, { liabilityAccountId: null }]),
    'only the account is sent when the name did not change',
  );
});

domTest('Sales Tax Items: Delete removes an unused agency after a confirmation; one in use stays and says why', async () => {
  const agencies = [
    { id: 'a1', name: 'Old County', liabilityAccountId: null },
    { id: 'a2', name: 'State DOR', liabilityAccountId: null },
  ];
  const calls = stubFetch({
    'GET /api/tax-rates?includeInactive=true': [{ id: 't1', name: 'State Tax', rate: '0.062500', agencyId: 'a2', isActive: true }],
    'GET /api/tax-agencies': () => agencies,
    'GET /api/accounts': ACCOUNTS,
    'DELETE /api/tax-agencies/a1': () => {
      agencies.splice(0, 1);
      return { deleted: true, id: 'a1', name: 'Old County' };
    },
    'DELETE /api/tax-agencies/a2': reply(409, {
      error: '"State DOR" can\'t be deleted: 1 sales tax item still use it. Point them at another agency first.',
      code: 'CONFLICT',
    }),
  });
  await mount(
    <>
      <Toaster />
      <SalesTaxItemsPanel />
    </>,
  );
  await click(await until(() => button('Delete Old County'), 'Delete on the unused agency'), 'Delete');
  await until(() => textOf().includes('This cannot be undone'), 'the delete confirmation');
  check(!calls.some((c) => c.method === 'DELETE'), 'nothing is deleted before the confirmation');
  await click(button('Yes, Delete'), 'Yes, Delete');
  await until(() => textOf().includes('"Old County" deleted'), 'the delete message');
  await until(() => !button('Delete Old County'), 'the deleted agency gone from the list');

  await click(button('Delete State DOR'), 'Delete on the agency in use');
  await click(await until(() => button('Yes, Delete'), 'Yes, Delete'), 'Yes, Delete');
  await until(() => textOf().includes('1 sales tax item still use it'), 'the reason it stays');
  check(button('Delete State DOR'), 'the agency in use is still listed');
  equal(
    calls.filter((c) => c.method === 'DELETE').map((c) => c.path).join(),
    '/api/tax-agencies/a1,/api/tax-agencies/a2',
    'one DELETE per confirmed agency',
  );
});

domTest('Sales Tax Items: an inactive agency is hidden and not offered; Make active brings it back; one in use stays active', async () => {
  const agencies = [
    { id: 'a1', name: 'State DOR', liabilityAccountId: null, isActive: true },
    { id: 'a2', name: 'Old City', liabilityAccountId: null, isActive: false },
  ];
  const calls = stubFetch({
    'GET /api/tax-rates?includeInactive=true': [{ id: 't1', name: 'State Tax', rate: '0.062500', agencyId: 'a1', isActive: true }],
    'GET /api/tax-agencies': () => agencies,
    'GET /api/accounts': ACCOUNTS,
    'PATCH /api/tax-agencies/a2': (call: { body: unknown }) => {
      Object.assign(agencies[1], call.body as object);
      return agencies[1];
    },
    'PATCH /api/tax-agencies/a1': reply(400, {
      error: '"State DOR" can\'t be made inactive while active sales tax items are paid to it ("State Tax"). Make them inactive, or point them at another agency, first.',
      code: 'VALIDATION',
    }),
  });
  await mount(
    <>
      <Toaster />
      <SalesTaxItemsPanel />
    </>,
  );
  await until(() => button('Edit State DOR'), 'the active agency');
  check(!button('Edit Old City'), 'the inactive agency is hidden until Show inactive');

  // A new sales tax item is not offered the inactive agency.
  await click(button('New sales tax item'), 'New sales tax item');
  const picker = await until(() => $<HTMLSelectElement>('#sti-agency'), 'the agency picker');
  check(!Array.from(picker.options).some((o) => o.value === 'a2'), 'the inactive agency is not offered');
  check(Array.from(picker.options).some((o) => o.value === 'a1'), 'the active agency is offered');
  await click(button('Cancel'), 'Cancel');

  // Show inactive lists it, marked, with Make active.
  const box = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')).find((b) =>
    textOf(b.closest('label')).includes('Show inactive'),
  );
  await click(box ?? null, 'Show inactive');
  await click(await until(() => button('Make Old City active'), 'Make active on the inactive agency'), 'Make active');
  await until(() => textOf().includes('Old City is active again'), 'the confirmation');
  await until(() => button('Make Old City inactive'), 'the agency active again');

  // An agency an active item is paid to stays active, and the reason is shown.
  await click(button('Make State DOR inactive'), 'Make inactive on the agency in use');
  await until(() => textOf().includes('active sales tax items are paid to it ("State Tax")'), 'the reason it stays active');
  equal(
    JSON.stringify(calls.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body])),
    JSON.stringify([
      ['/api/tax-agencies/a2', { isActive: true }],
      ['/api/tax-agencies/a1', { isActive: false }],
    ]),
    'Make active / inactive send only isActive',
  );
});

runDomTests();
