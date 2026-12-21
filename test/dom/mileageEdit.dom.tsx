// Gap audit 2026-12-20, batch B025. F48-07: the Log Miles form could not name the trip's job or
// driver (the service took both, the form never sent them), so the Mileage by Job report never
// showed a real job. F52-07: the rate help called the newest IRS rate "the rate for the trip's
// year" even for a 2027 trip, before Ironbooks has the 2027 rate.
import * as React from 'react';
import MileagePage from '@/app/mileage/page';
import { Toaster } from '@/components/ui';
import { $, $$, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const TRIP = {
  id: 'm1',
  employeeId: 'e1',
  customerId: 'c1',
  jobId: 'j1',
  date: '2026-12-02T00:00:00.000Z',
  miles: '12.0',
  ratePerMile: '0.76',
  amount: '9.12',
  purpose: 'Site visit',
  billable: true,
  customerName: 'Acme',
  jobName: 'Remodel',
};

function routes() {
  return {
    'GET /api/mileage': [TRIP],
    'GET /api/mileage?summary=true': { totalMiles: '12.0', totalAmount: '9.12', groups: [] },
    'GET /api/customers': [
      { id: 'c1', displayName: 'Acme' },
      { id: 'c2', displayName: 'Beta' },
    ],
    'GET /api/jobs': [
      { id: 'j1', name: 'Remodel', customerId: 'c1' },
      { id: 'j2', name: 'Roof', customerId: 'c2' },
      // A job of no customer goes with any customer.
      { id: 'j3', name: 'Shop', customerId: null },
    ],
    'GET /api/employees?includeInactive=true': [
      { id: 'e1', firstName: 'Pat', lastName: 'Lee', isActive: true },
      { id: 'e2', firstName: 'Old', lastName: 'Hand', isActive: false },
    ],
    'GET /api/lists/vehicles': { entries: [] },
    'POST /api/mileage': (c: { body: unknown }) => ({ ...TRIP, id: 'm2', ...(c.body as object) }),
  };
}

async function setField(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `the ${what} field`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const options = (sel: string) => $$<HTMLOptionElement>(`${sel} option`).map((o) => o.textContent ?? '');
const hint = () => textOf($('[data-mileage-rate-hint]'));

async function openLogMiles() {
  await click(await until(() => $('button[data-shortcut="new"]'), 'the Log Miles button'), 'Log Miles');
  await until(() => $('#ml-job'), 'the Log Miles form');
}

domTest('Log Miles names the job and the driver, and the trip list shows the driver', async () => {
  const calls = stubFetch(routes());
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Site visit'), 'the trip on the page');
  await until(() => textOf().includes('Pat Lee'), "the trip's driver in the list");

  await openLogMiles();
  // No customer yet: every job, under its customer. Inactive employees are not offered.
  await until(() => options('#ml-job').includes('Acme: Remodel'), 'the jobs under their customers');
  check(options('#ml-job').includes('Beta: Roof'), `every job is offered (got ${options('#ml-job').join(', ')})`);
  check(options('#ml-employee').includes('Pat Lee'), `the driver is offered (got ${options('#ml-employee').join(', ')})`);
  check(!options('#ml-employee').includes('Old Hand'), 'an inactive employee is not offered');

  // A customer narrows the jobs to its own (and the jobs of no customer).
  await setField($<HTMLSelectElement>('#ml-customer'), 'c1', 'customer');
  equal(options('#ml-job').join('|'), '-- None --|Remodel|Shop', "only Acme's jobs and the job of no customer");
  await setField($<HTMLSelectElement>('#ml-job'), 'j1', 'job');
  await setField($<HTMLSelectElement>('#ml-employee'), 'e1', 'driver');
  await setField($<HTMLInputElement>('#ml-miles'), '12', 'miles');
  await click($('button[data-shortcut="save"]'), 'the Log Miles save button');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/mileage'), 'the trip was saved');
  const body = post.body as Record<string, unknown>;
  equal(body.customerId, 'c1', 'the customer was sent');
  equal(body.jobId, 'j1', 'the job was sent');
  equal(body.employeeId, 'e1', 'the driver was sent');
});

domTest('a job picked with no customer brings its customer; changing the customer drops a job that is not theirs', async () => {
  stubFetch(routes());
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Site visit'), 'the trip on the page');
  await openLogMiles();
  await until(() => options('#ml-job').includes('Beta: Roof'), 'the jobs');
  await setField($<HTMLSelectElement>('#ml-job'), 'j2', 'job');
  equal($<HTMLSelectElement>('#ml-customer')?.value, 'c2', "the job's customer is filled in");
  await setField($<HTMLSelectElement>('#ml-customer'), 'c1', 'customer');
  equal($<HTMLSelectElement>('#ml-job')?.value, '', "Beta's job is cleared for Acme");
});

domTest("the rate help names the newest IRS rate and says when it is not the trip year's", async () => {
  stubFetch(routes());
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Site visit'), 'the trip on the page');
  await openLogMiles();
  await setField($<HTMLInputElement>('#ml-date'), '2026-08-03', 'date');
  check(hint().includes('IRS business rate') && hint().includes('$0.76/mi'), `the July 2026 rate (got "${hint()}")`);
  check(!hint().includes('does not have'), 'a 2026 trip has its own rate');
  equal($<HTMLInputElement>('#ml-rate')?.placeholder, '0.76', 'the placeholder is the rate a blank field stores');

  await setField($<HTMLInputElement>('#ml-date'), '2027-01-04', 'date');
  check(hint().includes('does not have the IRS business rate for 2027 yet'), `a 2027 trip says so (got "${hint()}")`);
  check(hint().includes('$0.76/mi') && hint().includes('type the 2027 rate'), `it names the rate used and what to do (got "${hint()}")`);

  await setField($<HTMLInputElement>('#ml-date'), '2026-03-10', 'date');
  check(hint().includes('$0.725/mi'), `the first half of 2026 (got "${hint()}")`);
  check(textOf($('[data-mileage-billable-hint]')).includes('Add billable time & costs'), 'the Billable box says where a billable trip goes');
  check(!textOf($('[data-mileage-billable-hint]')).includes('does not add mileage to invoices'), 'the old stopgap note is gone');
});

// Gap audit B301 (F48-05 / F49-05, migration 0102): a billable trip names the item it is billed as
// and reaches the invoice's Add billable time & costs; a billed trip says so and can't be deleted.
domTest('a billable trip picks its item and sends it; a billed trip shows its invoice and has no Delete', async () => {
  const BILLED = { ...TRIP, id: 'm9', purpose: 'Billed visit', itemId: 'i1', itemName: 'Mileage', billedInvoiceId: 'inv1', billedInvoiceNumber: '1042' };
  const calls = stubFetch({
    ...routes(),
    'GET /api/mileage': [TRIP, BILLED],
    'GET /api/items': {
      items: [
        { id: 'i1', name: 'Mileage', type: 'service', salesPrice: '0.85', isActive: true },
        { id: 'i2', name: 'Widget', type: 'inventory', salesPrice: '10.00', isActive: true },
        { id: 'i3', name: 'Travel charge', type: 'other_charge', salesPrice: null, isActive: true },
      ],
    },
  });
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Billed visit'), 'the billed trip on the page');
  check(textOf($('[data-mileage-billing="m9"]')).includes('Billed on invoice 1042'), `the billed trip names its invoice (got "${textOf($('[data-mileage-billing="m9"]'))}")`);
  const rowOf = (purpose: string) => $$<HTMLTableRowElement>('tr').find((r) => (r.textContent ?? '').includes(purpose));
  const deleteOf = (purpose: string) =>
    [...(rowOf(purpose)?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((b) => (b.textContent ?? '').includes('Delete'));
  check(deleteOf('Billed visit')?.disabled === true, 'a billed trip cannot be deleted from the list');
  check(deleteOf('Site visit')?.disabled === false, 'an unbilled trip can still be deleted');

  await openLogMiles();
  check(!$('#ml-item'), 'no item picker until the trip is billable');
  const billable = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => (b.parentElement?.textContent ?? '').includes('Billable to customer'));
  check(billable, 'the Billable box');
  await click(billable!, 'Billable to customer');
  await until(() => $('#ml-item'), 'the item picker');
  equal(options('#ml-item').join('|'), '-- Pick the item it is billed as --|Mileage ($0.85/mi)|Travel charge', 'services, other charges and non-inventory parts only');
  await setField($<HTMLSelectElement>('#ml-customer'), 'c1', 'customer');
  await setField($<HTMLInputElement>('#ml-miles'), '20', 'miles');
  // No item yet: refused before anything is sent.
  await click($('button[data-shortcut="save"]'), 'the Log Miles save button');
  await settle();
  check(!calls.some((c) => c.method === 'POST' && c.path === '/api/mileage'), 'a billable trip with no item is not sent');
  await setField($<HTMLSelectElement>('#ml-item'), 'i1', 'item');
  await click($('button[data-shortcut="save"]'), 'the Log Miles save button');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/mileage'), 'the trip was saved');
  const body = post.body as Record<string, unknown>;
  equal(body.billable, true, 'billable was sent');
  equal(body.itemId, 'i1', 'the item was sent');
});

// Gap audit B204 (F48-07): a wrong trip had to be deleted and logged again. Each row now has Edit,
// which opens the Log Miles form filled in and saves with PATCH /api/mileage/:id.
const ITEMS = {
  items: [
    { id: 'i1', name: 'Mileage', type: 'service', salesPrice: '0.85', isActive: true },
    { id: 'i4', name: 'Old mileage', type: 'service', salesPrice: '0.60', isActive: false },
  ],
};

async function editRow(id: string) {
  await click(await until(() => $(`button[data-mileage-edit="${id}"]`), `the Edit button of trip ${id}`), 'Edit');
  await until(() => textOf().includes('Edit Trip'), 'the Edit Trip form');
}

domTest('Edit fills the form from the trip and saves every field with PATCH, a blank IRS rate as null', async () => {
  const TYPED = { ...TRIP, id: 'm3', purpose: 'Bank run', billable: false, ratePerMile: '0.5000', amount: '6.00', jobId: null, jobName: null, vehicleId: null, odometerStart: '100.0', odometerEnd: '112.0' };
  const calls = stubFetch({
    ...routes(),
    'GET /api/mileage': [TRIP, TYPED],
    'GET /api/items': ITEMS,
    'PATCH /api/mileage/m1': (c: { body: unknown }) => ({ ...TRIP, ...(c.body as object) }),
    'PATCH /api/mileage/m3': (c: { body: unknown }) => ({ ...TYPED, ...(c.body as object) }),
  });
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Bank run'), 'the trips on the page');
  check(textOf($('[data-mileage-billing="m1"]')).includes('Billable, no item'), 'the billable trip with no item is marked');

  // A typed rate stays as typed; odometer readings come back too.
  await editRow('m3');
  equal($<HTMLInputElement>('#ml-rate')?.value, '0.5', 'the typed rate is shown');
  equal($<HTMLInputElement>('#ml-odo-start')?.value, '100', 'the starting odometer reading');
  equal($<HTMLInputElement>('#ml-odo-end')?.value, '112', 'the ending odometer reading');
  equal($<HTMLInputElement>('#ml-date')?.value, '2026-12-02', 'the trip date');
  equal(textOf($('button[data-shortcut="save"]')), 'Save', 'the button saves the trip');
  await setField($<HTMLInputElement>('#ml-purpose'), 'Bank run and post office', 'purpose');
  await click($('button[data-shortcut="save"]'), 'Save');
  const typed = await until(() => calls.find((c) => c.method === 'PATCH' && c.path === '/api/mileage/m3'), 'the edit was saved');
  const tb = typed.body as Record<string, unknown>;
  equal(tb.purpose, 'Bank run and post office', 'the new purpose');
  equal(tb.ratePerMile, 0.5, 'the typed rate is kept');
  equal(tb.miles, 12, 'the miles');
  equal(tb.jobId, null, 'no job is sent as null');
  equal(tb.itemId, null, 'a trip that is not billable has no item');
  equal(tb.odometerStart, '100', 'the odometer readings are sent');
  check(!calls.some((c) => c.method === 'POST' && c.path === '/api/mileage'), 'Edit does not log a new trip');
  await until(() => !$('#ml-miles'), 'the form closes after saving');
  await settle();

  // The trip at the IRS rate for its date shows a blank rate, so a new date takes that date's rate.
  await editRow('m1');
  equal($<HTMLInputElement>('#ml-miles')?.value, '12', 'the miles');
  equal($<HTMLInputElement>('#ml-rate')?.value, '', 'the IRS rate shows blank');
  equal($<HTMLSelectElement>('#ml-customer')?.value, 'c1', 'the customer');
  equal($<HTMLSelectElement>('#ml-job')?.value, 'j1', 'the job');
  equal($<HTMLSelectElement>('#ml-employee')?.value, 'e1', 'the driver');
  equal($<HTMLInputElement>('#ml-purpose')?.value, 'Site visit', 'the purpose');
  // Billable with no item: the item picker asks for one, and the inactive item is not offered.
  await until(() => $('#ml-item'), 'the item picker');
  equal(options('#ml-item').join('|'), '-- Pick the item it is billed as --|Mileage ($0.85/mi)', 'active trip items only');
  await setField($<HTMLInputElement>('#ml-miles'), '15', 'miles');
  await setField($<HTMLSelectElement>('#ml-job'), '', 'job');
  await setField($<HTMLInputElement>('#ml-date'), '2026-03-10', 'date');
  await click($('button[data-shortcut="save"]'), 'Save');
  await settle();
  check(!calls.some((c) => c.method === 'PATCH' && c.path === '/api/mileage/m1'), 'a billable trip with no item is not saved');
  await setField($<HTMLSelectElement>('#ml-item'), 'i1', 'item');
  await click($('button[data-shortcut="save"]'), 'Save');
  const saved = await until(() => calls.find((c) => c.method === 'PATCH' && c.path === '/api/mileage/m1'), 'the edit was saved');
  const b = saved.body as Record<string, unknown>;
  equal(b.miles, 15, 'the new miles');
  equal(b.jobId, null, 'the cleared job is sent as null');
  equal(b.customerId, 'c1', 'the customer');
  equal(b.employeeId, 'e1', 'the driver');
  equal(b.date, '2026-03-10', 'the new date');
  equal(b.ratePerMile, null, 'a blank rate is the IRS rate for the new date');
  equal(b.billable, true, 'still billable');
  equal(b.itemId, 'i1', 'the item picked');
});

domTest('a billed trip can be edited, with its billing fields locked and not sent', async () => {
  const BILLED = {
    ...TRIP,
    id: 'm9',
    purpose: 'Billed visit',
    itemId: 'i4',
    itemName: 'Old mileage',
    billedInvoiceId: 'inv1',
    billedInvoiceNumber: '1042',
    vehicleId: 'v9',
    vehicleName: 'Old van',
  };
  const calls = stubFetch({
    ...routes(),
    'GET /api/mileage': [BILLED],
    'GET /api/items': ITEMS,
    'PATCH /api/mileage/m9': (c: { body: unknown }) => ({ ...BILLED, ...(c.body as object) }),
  });
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Billed visit'), 'the billed trip on the page');
  await editRow('m9');
  check(textOf($('[data-mileage-billed-lock]')).includes('billed on invoice 1042'), `the form says why fields are locked (got "${textOf($('[data-mileage-billed-lock]'))}")`);
  for (const sel of ['#ml-miles', '#ml-customer', '#ml-job', '#ml-item']) {
    check($<HTMLInputElement | HTMLSelectElement>(sel)?.disabled === true, `${sel} is locked`);
  }
  check($<HTMLInputElement>('#ml-purpose')?.disabled === false, 'the purpose can still change');
  // Its item and vehicle are inactive now, and still shown as the trip's own.
  equal($<HTMLSelectElement>('#ml-item')?.value, 'i4', "the trip's inactive item is shown");
  check(options('#ml-item').some((o) => o.includes('Old mileage') && o.includes('(inactive)')), `the inactive item is labelled (got ${options('#ml-item').join(', ')})`);
  equal($<HTMLSelectElement>('#ml-vehicle')?.value, 'v9', "the trip's inactive vehicle is shown");
  check(options('#ml-vehicle').includes('Old van (inactive)'), `the inactive vehicle is labelled (got ${options('#ml-vehicle').join(', ')})`);
  // The items come with the inactive ones, so the server sends the trip's own (stubs ignore the query).
  check(calls.some((c) => c.method === 'GET' && c.path === '/api/items?includeInactive=true'), 'the items are asked for with the inactive ones');
  await setField($<HTMLInputElement>('#ml-purpose'), 'Billed visit, corrected', 'purpose');
  await click($('button[data-shortcut="save"]'), 'Save');
  const saved = await until(() => calls.find((c) => c.method === 'PATCH' && c.path === '/api/mileage/m9'), 'the edit was saved');
  const b = saved.body as Record<string, unknown>;
  equal(b.purpose, 'Billed visit, corrected', 'the new purpose');
  equal(b.vehicleId, 'v9', 'the vehicle is kept');
  for (const k of ['miles', 'customerId', 'jobId', 'billable', 'itemId']) check(!(k in b), `${k} is not sent for a billed trip`);
});

// Check of B204: a role that cannot read the Vehicle list still sees the trip's vehicle on Edit,
// by name, and it is not called inactive (nothing says it is).
domTest("without the Vehicle list, Edit shows the trip's vehicle by name, not as inactive", async () => {
  const VANNED = { ...TRIP, id: 'm5', purpose: 'Van trip', billable: false, vehicleId: 'v1', vehicleName: 'Work van' };
  const calls = stubFetch({
    ...routes(),
    'GET /api/mileage': [VANNED],
    'GET /api/lists/vehicles': { __status: 403, body: { error: 'No access to lists' } },
    'PATCH /api/mileage/m5': (c: { body: unknown }) => ({ ...VANNED, ...(c.body as object) }),
  });
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Van trip'), 'the trip on the page');
  await editRow('m5');
  equal($<HTMLSelectElement>('#ml-vehicle')?.value, 'v1', "the trip's vehicle is shown");
  equal(options('#ml-vehicle').join('|'), '-- None --|Work van', 'the vehicle by name, not called inactive');
  await click($('button[data-shortcut="save"]'), 'Save');
  const saved = await until(() => calls.find((c) => c.method === 'PATCH' && c.path === '/api/mileage/m5'), 'the edit was saved');
  equal((saved.body as Record<string, unknown>).vehicleId, 'v1', 'the vehicle is kept');
});

runDomTests();
