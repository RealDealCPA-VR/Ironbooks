// Gap audit G4: a role that may enter time or mileage but may not open the Customer Center (the
// built-in Time Tracking and Payroll Processor roles) got "Failed to load": the refused customer
// lookup failed the whole first load, so its own entries never appeared.
import * as React from 'react';
import TimeTrackingPage from '@/app/time-tracking/page';
import MileagePage from '@/app/mileage/page';
import { Toaster } from '@/components/ui';
import { check, domTest, equal, mount, reply, runDomTests, stubFetch, textOf, until } from './kit';

const refused = reply(403, { error: 'Your role does not allow this.' });

domTest('Time Tracking lists the entries when the customer list is refused', async () => {
  const calls = stubFetch({
    'GET /api/time-entries': [
      { id: 't1', customerId: null, employeeId: null, jobId: null, serviceItemId: null, date: '2026-12-01T00:00:00.000Z', hours: '2.50', billable: false, rate: null, description: 'Shop cleanup', invoicedInvoiceId: null, createdAt: '2026-12-01T00:00:00.000Z' },
    ],
    'GET /api/customers': refused,
    'GET /api/employees': refused,
    'GET /api/items': refused,
  });
  await mount(
    <>
      <Toaster />
      <TimeTrackingPage />
    </>,
  );
  await until(() => textOf().includes('Shop cleanup'), 'the time entry on the page');
  check(!textOf().includes('Failed to load'), `no load failure is shown: ${textOf().slice(0, 200)}`);
  equal(calls.filter((c) => c.path === '/api/customers').length, 1, 'the customer list was asked for once');
});

domTest('Mileage lists the trips when the customer list is refused', async () => {
  stubFetch({
    'GET /api/mileage': [
      { id: 'm1', customerId: null, jobId: null, date: '2026-12-02T00:00:00.000Z', miles: '12.0', ratePerMile: '0.70', amount: '8.40', purpose: 'Bank run', billable: false, customerName: null, jobName: null },
    ],
    'GET /api/mileage?summary=true': { totalMiles: '12.0', totalAmount: '8.40', groups: [] },
    'GET /api/customers': refused,
    'GET /api/lists/vehicles': { entries: [] },
  });
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Bank run'), 'the trip on the page');
  check(!textOf().includes('Failed to load'), `no load failure is shown: ${textOf().slice(0, 200)}`);
});

runDomTests();
