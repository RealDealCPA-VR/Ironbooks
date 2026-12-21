// Gap audit F31-09 (found by the page-lookup test in lib/permissions/model.test.ts): the built-in
// A/R Clerk and Payroll Processor may open Write Checks (Banking) but not the vendor list, and the
// refused vendor lookup failed the whole first load ("Failed to load data"), so not even the
// checks already written appeared. The vendor list is optional now, like the classes and customers.
import * as React from 'react';
import ExpensesPage from '@/app/expenses/page';
import { Toaster } from '@/components/ui';
import { check, domTest, mount, reply, runDomTests, stubFetch, textOf, until } from './kit';

const refused = reply(403, { error: 'Your role does not allow this.' });

domTest('Write Checks lists the checks when the vendor list is refused', async () => {
  stubFetch({
    'GET /api/expenses': {
      expenses: [
        {
          id: 'x1',
          vendorId: null,
          vendorName: null,
          otherNameId: null,
          otherName: null,
          payeeName: 'Petty cash refill',
          date: '2026-12-01T00:00:00.000Z',
          method: 'check',
          reference: '1042',
          paymentAccountId: 'a-1000',
          paymentAccountName: 'Checking',
          total: '75.00',
          memo: 'Front desk float',
          toPrint: false,
          voidedAt: null,
        },
      ],
    },
    'GET /api/vendors': refused,
    'GET /api/accounts': [{ id: 'a-1000', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true }],
    'GET /api/classes': refused,
    'GET /api/customers': refused,
    'GET /api/items': refused,
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': { company: {}, my: {} },
  });
  await mount(
    <>
      <Toaster />
      <ExpensesPage />
    </>,
  );
  await until(() => textOf().includes('Petty cash refill'), 'the check on the page', 5000);
  check(!textOf().includes('Failed to load data'), `no load failure is shown: ${textOf().slice(0, 200)}`);
});

runDomTests();
