// Gap audit batch B223 (F56-08): Time by Job / Name / Item Detail, Mileage by Job / Vehicle Detail
// and Unbilled Costs by Job rows opened the whole Time Tracking or Mileage list. They now link to
// /time-tracking?focus=<entry id> and /mileage?focus=<trip id>, and those pages highlight the
// entry and open it (invoiced time only highlights: it cannot be changed).
import * as React from 'react';
import TimeTrackingPage from '@/app/time-tracking/page';
import MileagePage from '@/app/mileage/page';
import { Toaster } from '@/components/ui';
import { $, check, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

function withUrl(search: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${search}`);
}

const dialog = () => $('[role="dialog"]');
const FOCUSED = 'bg-electric/10';

// ---- Time Tracking ----

const T_BASE = { customerId: 'c1', jobId: null, serviceItemId: 'i1', billable: true, rate: null, vendorId: null, otherNameId: null, createdAt: '2026-12-01T00:00:00.000Z' };
const ENTRIES = [
  { ...T_BASE, id: 't1', employeeId: 'e1', date: '2026-12-01T00:00:00.000Z', hours: '2.00', description: 'Wiring', invoicedInvoiceId: null, billingRate: '60.00', billingAmount: '120.00', rateSource: 'item_price', rateLevelName: null },
  { ...T_BASE, id: 't2', employeeId: 'e1', date: '2026-12-02T00:00:00.000Z', hours: '3.50', description: 'Panel swap', invoicedInvoiceId: null, billingRate: '60.00', billingAmount: '210.00', rateSource: 'item_price', rateLevelName: null },
  { ...T_BASE, id: 't3', employeeId: 'e1', date: '2026-12-03T00:00:00.000Z', hours: '1.00', description: 'Billed work', invoicedInvoiceId: 'inv1', billingRate: '60.00', billingAmount: '60.00', rateSource: 'item_price', rateLevelName: null },
];

function timeRoutes() {
  return {
    'GET /api/time-entries': ENTRIES,
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }],
    'GET /api/employees': [{ id: 'e1', firstName: 'Pat', lastName: 'Lee', isActive: true }],
    'GET /api/vendors': [],
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/jobs': [],
    'GET /api/items': { items: [{ id: 'i1', name: 'Install', type: 'service', isActive: true }] },
    'GET /api/billing-rate-levels/resolve': { rate: '60.0000', source: 'item_price', levelName: null },
  };
}

const timeRow = (id: string) => $(`tr[data-time-entry="${id}"]`);

async function openTime(search: string) {
  stubFetch(timeRoutes());
  withUrl(search);
  await mount(
    <>
      <Toaster />
      <TimeTrackingPage />
    </>,
  );
  await until(() => textOf().includes('Billed work'), 'the time entries');
}

domTest('Time Tracking: ?focus=<entry id> highlights the entry and opens it in the Edit form', async () => {
  try {
    await openTime('?focus=t2');
    await until(() => dialog() && textOf(dialog()).includes('Edit Time Entry'), 'the Edit Time Entry form');
    equal($<HTMLInputElement>('#time-hours')?.value, '3.50', 'it is the focused entry');
    check(timeRow('t2')?.className.includes(FOCUSED), 'the entry is highlighted');
    check(!timeRow('t1')?.className.includes(FOCUSED), 'another entry is not');
  } finally {
    withUrl('');
  }
});

domTest('Time Tracking: invoiced time is highlighted but not opened (it cannot be changed)', async () => {
  try {
    await openTime('?focus=t3');
    await until(() => timeRow('t3')?.className.includes(FOCUSED), 'the invoiced entry is highlighted');
    await settle();
    check(!dialog(), 'no form opens for invoiced time');
  } finally {
    withUrl('');
  }
});

domTest('Time Tracking: with no ?focus nothing opens or is highlighted', async () => {
  try {
    await openTime('');
    await settle();
    check(!dialog(), 'no form opens');
    check(!document.querySelector(`tr.${CSS.escape(FOCUSED)}`), 'no row is highlighted');
  } finally {
    withUrl('');
  }
});

// ---- Mileage ----

const M_BASE = { employeeId: null, customerId: 'c1', jobId: null, ratePerMile: '0.7600', billable: false, customerName: 'Acme', jobName: null, billedInvoiceId: null };
const TRIPS = [
  { ...M_BASE, id: 'm1', date: '2026-12-02T00:00:00.000Z', miles: '12.0', amount: '9.12', purpose: 'Site visit' },
  { ...M_BASE, id: 'm2', date: '2026-12-03T00:00:00.000Z', miles: '40.0', amount: '30.40', purpose: 'Supply run' },
];

function mileageRoutes() {
  return {
    'GET /api/mileage': TRIPS,
    'GET /api/mileage?summary=true': { totalMiles: '52.0', totalAmount: '39.52', groups: [] },
    'GET /api/customers': [{ id: 'c1', displayName: 'Acme' }],
    'GET /api/jobs': [],
    'GET /api/employees?includeInactive=true': [],
    'GET /api/lists/vehicles': { entries: [] },
    'GET /api/items?includeInactive=true': { items: [] },
  };
}

const tripRow = (id: string) => $(`tr[data-mileage-row="${id}"]`);

async function openMileage(search: string) {
  stubFetch(mileageRoutes());
  withUrl(search);
  await mount(
    <>
      <Toaster />
      <MileagePage />
    </>,
  );
  await until(() => textOf().includes('Supply run'), 'the trips');
}

domTest('Mileage: ?focus=<trip id> highlights the trip and opens it in the Edit Trip form', async () => {
  try {
    await openMileage('?focus=m2');
    await until(() => dialog() && textOf(dialog()).includes('Edit Trip'), 'the Edit Trip form');
    equal($<HTMLInputElement>('#ml-purpose')?.value, 'Supply run', 'it is the focused trip');
    check(tripRow('m2')?.className.includes(FOCUSED), 'the trip is highlighted');
    check(!tripRow('m1')?.className.includes(FOCUSED), 'another trip is not');
  } finally {
    withUrl('');
  }
});

domTest('Mileage: with no ?focus nothing opens or is highlighted', async () => {
  try {
    await openMileage('');
    await settle();
    check(!dialog(), 'no form opens');
    check(!document.querySelector(`tr.${CSS.escape(FOCUSED)}`), 'no row is highlighted');
  } finally {
    withUrl('');
  }
});

runDomTests();
