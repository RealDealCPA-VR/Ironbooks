// Gap audit F31-07: Payroll Setup loaded its five lists in one go, so a role with Payroll Set-up
// but not Adjust Payroll Liabilities (or the other way round) got "You don't have permission"
// and an empty page: one refused list failed them all. Each list now loads on its own, a refused
// one stays empty without a message, and any other failure is still shown.
import * as React from 'react';
import PayrollSetupPage from '@/app/employees/setup/page';
import { Toaster } from '@/components/ui';
import { button, check, click, domTest, mount, reply, runDomTests, settle, stubFetch, textOf, until } from './kit';

const refused = reply(403, { error: 'Your role does not allow this.' });

const EMPLOYEES = [{ id: 'e1', firstName: 'Dana', lastName: 'Reyes', isActive: true }];
const ADJUSTMENT = {
  id: 'a1',
  employeeId: 'e1',
  employeeName: 'Dana Reyes',
  entryType: 'ytd_adjustment',
  payDate: '2026-03-31',
  grossPay: '5000.00',
  netPay: '4000.00',
  memo: 'First quarter before Ironbooks',
  affectsAccounts: false,
  isVoid: false,
  lines: [{ kind: 'earning', name: 'Regular', amount: '5000.00' }],
};
const STATE_ROW = {
  id: 's1',
  state: 'CA',
  year: 2026,
  suiRate: '0.034',
  suiWageBase: '7000',
  sdiRate: '0.012',
  sdiWageBase: '0',
  accountNumber: null,
};

domTest('Adjust Payroll Liabilities without Payroll Set-up: the year-to-date entries are listed', async () => {
  stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/accounts': [],
    'GET /api/payroll/adjustments': [ADJUSTMENT],
    'GET /api/payroll/state-settings': refused,
    'GET /api/payroll/workers-comp': refused,
  });
  await mount(
    <>
      <Toaster />
      <PayrollSetupPage />
    </>,
  );
  await until(() => textOf().includes('First quarter before Ironbooks'), 'the year-to-date entry on the page');
  check(textOf().includes('Dana Reyes'), 'the employee is named');
  await settle(100);
  check(!textOf().includes('does not allow'), `no refusal message for the lists the role may not see: ${textOf().slice(0, 300)}`);
});

domTest('Payroll Set-up without Adjust Payroll Liabilities: the state rates are listed', async () => {
  stubFetch({
    'GET /api/employees': refused,
    'GET /api/accounts': [],
    'GET /api/payroll/adjustments': refused,
    'GET /api/payroll/state-settings': [STATE_ROW],
    'GET /api/payroll/workers-comp': [{ id: 'w1', code: '8810', description: 'Clerical office', ratePer100: '0.25', isActive: true }],
  });
  await mount(
    <>
      <Toaster />
      <PayrollSetupPage />
    </>,
  );
  await click(await until(() => button('State payroll taxes'), 'the State payroll taxes tab'), 'State payroll taxes');
  await until(() => textOf().includes('3.4%'), 'the California unemployment rate');
  check(textOf().includes('CA'), 'the state row is listed');
  await click(button("Workers' comp"), "Workers' comp");
  await until(() => textOf().includes('Clerical office'), "the workers' comp class code");
  check(!textOf().includes('does not allow'), `no refusal message: ${textOf().slice(0, 300)}`);
});

domTest('Payroll Setup still shows a list that failed for another reason', async () => {
  stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/accounts': [],
    'GET /api/payroll/adjustments': [ADJUSTMENT],
    'GET /api/payroll/state-settings': reply(500, { error: 'The company file is busy. Try again.' }),
    'GET /api/payroll/workers-comp': [],
  });
  await mount(
    <>
      <Toaster />
      <PayrollSetupPage />
    </>,
  );
  await until(() => textOf().includes('The company file is busy'), 'the failure is shown');
  check(textOf().includes('First quarter before Ironbooks'), 'the lists that loaded are still on the page');
});

runDomTests();
