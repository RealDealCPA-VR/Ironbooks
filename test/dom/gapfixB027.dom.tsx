// Gap audit batch B027, in a browser window (F48-04 / F49-10): list entries that could only be
// added can now be corrected.
//  - Classes & locations: Show inactive lists inactive ones with Make Active; Edit renames a
//    class or location and moves a class under another one.
//  - Budgets: the selected budget or forecast can be renamed or deleted.
//  - Sales Tax Items: a tax agency can be renamed.
import * as React from 'react';
import TrackingPage from '@/app/tracking/page';
import BudgetsPage from '@/app/budgets/page';
import { SalesTaxItemsPanel } from '@/components/lists/SalesTaxItemsPanel';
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

const showInactiveBoxes = () =>
  $$<HTMLInputElement>('input[type="checkbox"]').filter((b) => textOf(b.closest('label')).includes('Show inactive'));

domTest('Classes & locations: Make Active brings back an inactive class and location; Edit renames and moves a class', async () => {
  const cls = [
    { id: 'c1', name: 'East', parentId: null, isActive: true, createdAt: '2026-01-01' },
    { id: 'c2', name: 'Markting', parentId: null, isActive: true, createdAt: '2026-01-01' },
    { id: 'c3', name: 'Closed Div', parentId: null, isActive: false, createdAt: '2026-01-01' },
  ];
  const locs = [{ id: 'l1', name: 'Old Depot', isActive: false, createdAt: '2026-01-01' }];
  const calls = stubFetch({
    'GET /api/classes': () => cls.filter((c) => c.isActive),
    'GET /api/classes?includeInactive=true': () => cls,
    'GET /api/locations': () => locs.filter((l) => l.isActive),
    'GET /api/locations?includeInactive=true': () => locs,
    'PUT /api/classes/c3': (call: { body: unknown }) => {
      Object.assign(cls[2], call.body as object);
      return cls[2];
    },
    'PUT /api/classes/c2': (call: { body: unknown }) => {
      Object.assign(cls[1], call.body as object);
      return cls[1];
    },
    'PUT /api/locations/l1': (call: { body: unknown }) => {
      Object.assign(locs[0], call.body as object);
      return locs[0];
    },
  });
  await mount(
    <>
      <Toaster />
      <TrackingPage />
    </>,
  );
  await until(() => textOf().includes('Markting'), 'the class list');
  check(!textOf().includes('Closed Div'), 'the inactive class is not listed until Show inactive');
  check(textOf().includes('Every location is inactive'), 'the location card says every location is inactive');

  // Make the inactive class active again.
  const [classBox, locationBox] = showInactiveBoxes();
  await click(classBox ?? null, 'Show inactive (classes)');
  await until(() => textOf().includes('Closed Div'), 'the inactive class under Show inactive');
  await click(await until(() => button('Make Closed Div active'), 'Make Active on the inactive class'), 'Make Active');
  await until(() => textOf().includes('"Closed Div" is active again'), 'the class confirmation');
  const activate = calls.filter((c) => c.method === 'PUT' && c.path === '/api/classes/c3');
  equal(JSON.stringify(activate.map((c) => c.body)), JSON.stringify([{ isActive: true }]), 'Make Active only makes the class active');

  // Rename a misspelt class and move it under East.
  await click(button('Edit Markting'), 'Edit on the misspelt class');
  const name = await until(() => $<HTMLInputElement>('#editClassName'), 'the class name field');
  await setValue(name, 'Marketing', 'the class name field');
  const parent = $<HTMLSelectElement>('#editClassParent');
  check(parent && !Array.from(parent.options).some((o) => o.value === 'c2'), 'a class is not offered as its own parent');
  await setValue(parent, 'c1', 'the parent picker');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Class saved'), 'the save confirmation');
  const edit = calls.filter((c) => c.method === 'PUT' && c.path === '/api/classes/c2');
  equal(JSON.stringify(edit.map((c) => c.body)), JSON.stringify([{ name: 'Marketing', parentId: 'c1' }]), 'Edit sends the new name and parent');
  await until(() => textOf().includes('Marketing'), 'the new name on the list');

  // Make the inactive location active again.
  await click(locationBox ?? null, 'Show inactive (locations)');
  await click(await until(() => button('Make Old Depot active'), 'Make Active on the inactive location'), 'Make Active');
  await until(() => textOf().includes('"Old Depot" is active again'), 'the location confirmation');
  const loc = calls.filter((c) => c.method === 'PUT' && c.path === '/api/locations/l1');
  equal(JSON.stringify(loc.map((c) => c.body)), JSON.stringify([{ isActive: true }]), 'Make Active only makes the location active');
});

domTest('Budgets: the selected budget can be renamed, then deleted after a confirmation', async () => {
  const budgets = [
    { id: 'b1', name: 'FY26 Opertaing', fiscalYear: 2026, kind: 'profit_loss', isForecast: false, createdAt: '2026-01-01' },
    { id: 'b2', name: 'FY26 Forecast', fiscalYear: 2026, kind: 'profit_loss', isForecast: true, createdAt: '2026-01-01' },
  ];
  const calls = stubFetch({
    'GET /api/budgets': () => budgets,
    'GET /api/budgets/b1': () => ({ ...budgets[0], lines: [] }),
    'GET /api/accounts': [],
    'GET /api/reports/filter-options': { customers: [], classes: [] },
    'GET /api/preferences': { company: {}, my: {} },
    'PUT /api/budgets/b1': (call: { body: unknown }) => {
      budgets[0].name = (call.body as { name: string }).name;
      return budgets[0];
    },
    'DELETE /api/budgets/b1': () => {
      budgets.splice(0, 1);
      return { deleted: true, id: 'b1', lines: 0 };
    },
  });
  await mount(
    <>
      <Toaster />
      <BudgetsPage />
    </>,
  );
  const listButton = (text: string) => $$<HTMLButtonElement>('button').find((b) => textOf(b).startsWith(text));
  await click(await until(() => listButton('FY26 Opertaing'), 'the budget in the list'), 'the budget');
  await click(await until(() => button(/Rename$/), 'Rename'), 'Rename');
  await setValue(await until(() => $<HTMLInputElement>('#budget-rename'), 'the rename field'), 'FY26 Operating', 'the rename field');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Budget renamed'), 'the rename confirmation');
  equal(
    JSON.stringify(calls.filter((c) => c.method === 'PUT').map((c) => [c.path, c.body])),
    JSON.stringify([['/api/budgets/b1', { name: 'FY26 Operating' }]]),
    'Rename sends only the new name',
  );
  check(listButton('FY26 Operating'), 'the list shows the new name');

  await click(button(/Delete$/), 'Delete');
  await until(() => textOf().includes('This cannot be undone'), 'the delete confirmation');
  check(!calls.some((c) => c.method === 'DELETE'), 'nothing is deleted before the confirmation');
  await click(button('Yes, Delete'), 'Yes, Delete');
  await until(() => textOf().includes('"FY26 Operating" deleted'), 'the delete message');
  equal(calls.filter((c) => c.method === 'DELETE').map((c) => c.path).join(), '/api/budgets/b1', 'one DELETE of that budget');
  check(!listButton('FY26 Operating'), 'the deleted budget is gone from the list');
  check(listButton('FY26 Forecast'), 'the other budget stays');
});

domTest('Sales Tax Items: a tax agency can be renamed', async () => {
  const agencies = [{ id: 'a1', name: 'State Dept of Revenu' }];
  const calls = stubFetch({
    'GET /api/tax-rates?includeInactive=true': [{ id: 't1', name: 'State Tax', rate: '0.062500', agencyId: 'a1', isActive: true }],
    'GET /api/tax-agencies': () => agencies,
    'PATCH /api/tax-agencies/a1': (call: { body: unknown }) => {
      agencies[0].name = (call.body as { name: string }).name;
      return agencies[0];
    },
  });
  await mount(
    <>
      <Toaster />
      <SalesTaxItemsPanel />
    </>,
  );
  // Edit on the agency renames it (gap F13-03 turned Rename into Edit, which also offers the account).
  await click(await until(() => button('Edit State Dept of Revenu'), 'Edit on the agency'), 'Edit');
  await setValue(await until(() => $<HTMLInputElement>('#sta-name'), 'the agency name field'), 'State Dept of Revenue', 'the agency name field');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Tax agency renamed'), 'the rename confirmation');
  equal(
    JSON.stringify(calls.filter((c) => c.method === 'PATCH').map((c) => [c.path, c.body])),
    JSON.stringify([['/api/tax-agencies/a1', { name: 'State Dept of Revenue' }]]),
    'Rename sends the new name',
  );
  await until(() => button('Edit State Dept of Revenue'), 'the agency under its new name');
});

runDomTests();
