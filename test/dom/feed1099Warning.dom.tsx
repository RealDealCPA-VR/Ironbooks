// Gap audit G16: the 1099 Worksheets say when the year has payments added in Bank Review, which
// record no vendor and so are in nobody's total.
import * as React from 'react';
import Report1099Page from '@/app/reports/1099/page';
import { Toaster } from '@/components/ui';
import { $, check, domTest, mount, runDomTests, stubFetch, textOf, until } from './kit';

const ROW = { vendorId: 'v1', vendorName: 'J. Doe Contracting', taxId: '12-3456789', nec1: '700.00', misc1: '0.00', misc3: '0.00', total: '700.00', necEligible: true, miscEligible: false };

function stub(feed: { count: number; total: string } | undefined) {
  return stubFetch({
    'GET /api/reports/1099': { year: 2025, mapped: false, threshold: '600.00', rows: [ROW], ...(feed ? { feedPaymentsWithoutVendor: feed } : {}) },
    'GET /api/reports/1099/mapping': { mapping: null, boxes: [] },
    'GET /api/accounts': [],
    'GET /api/preferences': { company: {}, my: {} },
  });
}

domTest('1099 Worksheets: payments added in Bank Review without a vendor are called out', async () => {
  stub({ count: 3, total: '1250.00' });
  await mount(
    <>
      <Toaster />
      <Report1099Page />
    </>,
  );
  await until(() => textOf().includes('J. Doe Contracting'), 'the worksheet');
  const box = await until(() => $('[data-feed-warning]'), 'the warning');
  const text = textOf(box);
  check(text.includes('3 payments added in Bank Review'), `the count (got "${text}")`);
  check(text.includes('$1,250.00'), `the total (got "${text}")`);
  check(text.includes('are not in these totals'), 'it says they are not counted');
  check(/check or an expense for that\s+vendor/.test(text), 'it says what to do');
});

domTest('1099 Worksheets: no warning when there are none (or an older answer has no figure)', async () => {
  stub({ count: 0, total: '0.00' });
  await mount(<Report1099Page />);
  await until(() => textOf().includes('J. Doe Contracting'), 'the worksheet');
  check(!$('[data-feed-warning]'), 'no warning with a count of 0');
  stub(undefined);
  await mount(<Report1099Page />);
  await until(() => textOf().includes('J. Doe Contracting'), 'the worksheet again');
  check(!$('[data-feed-warning]'), 'no warning when the figure is missing');
});

void runDomTests();
