// Gap audit batch B303, in a browser window (test/timeTrackingNames.gf-B303.dom.test.ts):
//  - F49-06: Time Tracking's Name field offers vendors (subcontractors) and other names as well as
//    employees, so their billing rate level prices their billable hours. The list shows whose time
//    each entry is, the rate hint asks the server for that person's level, and an edit sends the
//    one name chosen (the other two as null).
import * as React from 'react';
import TimeTrackingPage from '@/app/time-tracking/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialog = () => $('[role="dialog"]');
const calls = (all: FetchCall[], method: string, prefix: string) => all.filter((c) => c.method === method && c.path.startsWith(prefix));
const row = (id: string) => $(`tr[data-time-entry="${id}"]`);

const BASE = { customerId: 'c1', jobId: null, serviceItemId: 'i1', billable: true, rate: null, invoicedInvoiceId: null, createdAt: '2026-12-01T00:00:00.000Z' };
const ENTRIES = [
  { ...BASE, id: 't1', employeeId: 'e1', vendorId: null, otherNameId: null, date: '2026-12-01T00:00:00.000Z', hours: '2.00', description: 'Wiring', billingRate: '60.00', billingAmount: '120.00', rateSource: 'item_price', rateLevelName: null },
  { ...BASE, id: 't2', employeeId: null, vendorId: 'v1', otherNameId: null, date: '2026-12-02T00:00:00.000Z', hours: '3.00', description: 'Panel', billingRate: '110.00', billingAmount: '330.00', rateSource: 'billing_rate_level', rateLevelName: 'Sub' },
  { ...BASE, id: 't3', employeeId: null, vendorId: null, otherNameId: 'o1', date: '2026-12-03T00:00:00.000Z', hours: '1.00', description: 'Cleanup', billingRate: '75.00', billingAmount: '75.00', rateSource: 'billing_rate_level', rateLevelName: 'Helper' },
];

function routes() {
  return {
    'GET /api/time-entries': ENTRIES,
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }],
    'GET /api/employees': [{ id: 'e1', firstName: 'Pat', lastName: 'Lee', isActive: true }],
    'GET /api/vendors': [
      { id: 'v1', displayName: 'Sparks Electric', isActive: true },
      { id: 'v2', displayName: 'Gone Plumbing', isActive: false },
    ],
    'GET /api/lists/other-names': { entries: [{ id: 'o1', name: 'Cousin Sam', isActive: true }] },
    'GET /api/jobs': [],
    'GET /api/items': { items: [{ id: 'i1', name: 'Install', type: 'service', isActive: true }] },
    'GET /api/billing-rate-levels/resolve': (c: FetchCall) =>
      c.path.includes('vendorId=v1')
        ? { rate: '110.0000', source: 'billing_rate_level', levelName: 'Sub' }
        : c.path.includes('otherNameId=o1')
          ? { rate: '75.0000', source: 'billing_rate_level', levelName: 'Helper' }
          : { rate: '60.0000', source: 'item_price', levelName: null },
    'PATCH /api/time-entries/t1': {},
    'PATCH /api/time-entries/t2': {},
    'POST /api/time-entries': { __status: 201, body: {} },
  };
}

async function open() {
  const log = stubFetch(routes());
  await mount(
    <>
      <Toaster />
      <TimeTrackingPage />
    </>,
  );
  await until(() => textOf().includes('Cleanup') && textOf().includes('Sparks Electric'), 'the entries with their names');
  return log;
}

domTest('Time Tracking: the list says whose time each entry is', async () => {
  await open();
  check(textOf(row('t1')!).includes('Pat Lee'), 'the employee');
  check(textOf(row('t2')!).includes('Sparks Electric'), 'the vendor');
  check(textOf(row('t3')!).includes('Cousin Sam'), 'the other name');
  check(textOf(row('t2')!).includes('Sub rate'), "the vendor's level prices the hours");
});

domTest("Time Tracking: Log Time for a subcontractor sends the vendor and shows their level's rate", async () => {
  const log = await open();
  await click(button('Log Time'), 'Log Time');
  await until(() => dialog() && $('#time-employee'), 'the Log Time form');
  const name = $<HTMLSelectElement>('#time-employee')!;
  const groups = [...name.querySelectorAll('optgroup')].map((g) => g.label);
  equal(groups.join(' | '), 'Employees | Vendors (subcontractors) | Other names', 'the three kinds of name');
  const offered = [...name.options].map((o) => o.textContent?.trim());
  check(offered.includes('Sparks Electric') && offered.includes('Cousin Sam'), `vendors and other names are offered: ${offered.join(' | ')}`);
  check(!offered.includes('Gone Plumbing'), 'an inactive vendor is not offered for new time');

  await setValue(name, 'vendor:v1', 'the Name');
  await setValue($<HTMLSelectElement>('#time-item'), 'i1', 'the service item');
  await until(() => textOf(dialog()).includes('Sub rate'), "the vendor's level rate");
  check(calls(log, 'GET', '/api/billing-rate-levels/resolve').some((c) => c.path.includes('vendorId=v1')), 'the rate is asked for the vendor');
  check(textOf(dialog()).includes('Payroll never pays them'), 'the form says payroll does not pay a vendor');
  await setValue($<HTMLInputElement>('#time-hours'), '4', 'the hours');
  await click(button('Log Time', dialog()!), 'Log Time in the form');
  const post = await until(() => calls(log, 'POST', '/api/time-entries')[0], 'the new entry');
  const body = post.body as Record<string, unknown>;
  equal(body.vendorId, 'v1', 'the vendor is sent');
  equal(body.employeeId, null, 'no employee');
  equal(body.otherNameId, null, 'no other name');
});

domTest('Time Tracking: Edit shows the saved name and can move the time to an other name', async () => {
  const log = await open();
  await click(button('Edit', row('t2')!), 'Edit on the vendor entry');
  await until(() => dialog() && textOf(dialog()).includes('Edit Time Entry'), 'the Edit form');
  equal($<HTMLSelectElement>('#time-employee')?.value, 'vendor:v1', 'the vendor is picked');
  await setValue($<HTMLSelectElement>('#time-employee'), 'other:o1', 'the Name');
  await click(button('Save', dialog()!), 'Save');
  const patch = await until(() => calls(log, 'PATCH', '/api/time-entries/t2')[0], 'the PATCH');
  const body = patch.body as Record<string, unknown>;
  equal(body.otherNameId, 'o1', 'the other name is sent');
  equal(body.vendorId, null, 'the vendor is cleared');
  equal(body.employeeId, null, 'no employee');

  await until(() => !dialog(), 'the form closes');
  await click(button('Edit', row('t1')!), 'Edit on the employee entry');
  await until(() => dialog() && textOf(dialog()).includes('Edit Time Entry'), 'the Edit form again');
  equal($<HTMLSelectElement>('#time-employee')?.value, 'employee:e1', 'the employee is picked');
  check(textOf(dialog()).includes('Pull time'), 'an employee can be paid in a pay run');
});

runDomTests();
