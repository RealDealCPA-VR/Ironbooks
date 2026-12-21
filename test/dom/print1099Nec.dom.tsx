// Gap audit (B007): the 1099-NEC PDF (GET /api/reports/1099-pdf) was reachable only by an agent.
// The 1099 Worksheets now offer Print on each vendor that gets a 1099-NEC, and Print all 1099-NEC.
import * as React from 'react';
import Report1099Page from '@/app/reports/1099/page';
import { Toaster } from '@/components/ui';
import { $$, button, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

const row = (vendorId: string, vendorName: string, nec1: string, necEligible: boolean) => ({
  vendorId,
  vendorName,
  taxId: '12-3456789',
  nec1,
  misc1: '0.00',
  misc3: '0.00',
  total: nec1,
  necEligible,
  miscEligible: false,
});
const ROWS = [row('v-1', 'J. Doe Contracting', '700.00', true), row('v-2', 'Small Jobs Co', '150.00', false)];

function stub(rows: unknown[], me?: unknown) {
  return stubFetch({
    'GET /api/reports/1099': { year: 2025, mapped: false, threshold: '600.00', rows },
    'GET /api/reports/1099/mapping': { mapping: null, boxes: [] },
    'GET /api/accounts': [],
    'GET /api/preferences': { company: {}, my: {} },
    ...(me ? { 'GET /api/auth/me': me } : {}),
  });
}

async function withOpenSpy(fn: (opened: string[]) => Promise<void>) {
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  try {
    await fn(opened);
  } finally {
    window.open = realOpen;
  }
}

domTest('1099 Worksheets: Print opens that vendor\'s 1099-NEC, Print all opens every one', async () => {
  stub(ROWS);
  await withOpenSpy(async (opened) => {
    await mount(
      <>
        <Toaster />
        <Report1099Page />
      </>,
    );
    await until(() => textOf().includes('J. Doe Contracting'), 'the worksheet');
    const prints = $$('button[aria-label^="Print 1099-NEC for"]');
    equal(prints.length, 1, 'Print only on the vendor that gets a 1099-NEC (not the one under the threshold)');
    equal(prints[0].getAttribute('aria-label'), 'Print 1099-NEC for J. Doe Contracting', 'the button names the vendor');
    await click(prints[0], 'Print');
    equal(opened[0], '/api/reports/1099-pdf?vendorId=v-1&year=2025', 'the vendor\'s PDF for the worksheet year');
    const all = button('Print all 1099-NEC');
    check(all && !all.disabled, 'Print all 1099-NEC is offered');
    await click(all, 'Print all 1099-NEC');
    equal(opened[1], '/api/reports/1099-pdf?all=1&year=2025', 'every vendor in one PDF');
  });
});

domTest('1099 Worksheets: nothing to print when no vendor reaches the threshold', async () => {
  stub([row('v-2', 'Small Jobs Co', '150.00', false)]);
  await mount(<Report1099Page />);
  await until(() => textOf().includes('Small Jobs Co'), 'the worksheet');
  equal($$('button[aria-label^="Print 1099-NEC for"]').length, 0, 'no Print button');
  const all = button('Print all 1099-NEC');
  check(all?.disabled, 'Print all 1099-NEC is disabled');
});

domTest('1099 Worksheets: no Print for someone without Print on 1099 Reports', async () => {
  stub(ROWS, {
    id: 'u1',
    permissions: { reports_purchases: ['view'] },
    activities: { 'reports_purchases.tax_1099': ['view'] },
  });
  await mount(<Report1099Page />);
  await until(() => textOf().includes('J. Doe Contracting'), 'the worksheet');
  await until(() => (button('Print all 1099-NEC') ? null : true), 'Print all goes once the rights are known');
  equal($$('button[aria-label^="Print 1099-NEC for"]').length, 0, 'no Print button');
  check(button('Download CSV'), 'Download CSV is still there');
});

void runDomTests();
