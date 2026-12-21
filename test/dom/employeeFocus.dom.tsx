// Gap audit (B202, bug 54): a search hit (Ctrl+K) for an employee went to the bare Employee
// Center. The hit now links to /employees?focus=<id>, and the page opens that employee in Edit
// Employee, as the Customer and Vendor lists open theirs. Search finds inactive employees too, so
// the list then shows inactive rows as well.
import * as React from 'react';
import EmployeesPage from '@/app/employees/page';
import { Toaster } from '@/components/ui';
import { $, $$, check, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const employee = (id: string, first: string, last: string, isActive = true) => ({
  id, firstName: first, lastName: last, email: null, payType: 'hourly', payRate: '25.00', ssnLast4: null, w4: null, address: null, isActive,
});
const EMPLOYEES = [
  employee('e1', 'Hana', 'Hourly'),
  employee('e2', 'Sal', 'Aried'),
  employee('e3', 'Ina', 'Gone', false),
];

function stub() {
  stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/payroll': [],
    'GET /api/payroll-items': [],
    'GET /api/accounts': [],
    'GET /api/payroll/workers-comp': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll/accruals': [],
  });
}

function withUrl(search: string) {
  window.history.replaceState(null, '', `${window.location.pathname}${search}`);
}

const dialog = () => $('[role="dialog"]');
const rowOf = (name: string) => $$('tbody tr').find((r) => textOf(r).includes(name)) ?? null;
const showInactive = () => $$<HTMLInputElement>('input[type="checkbox"]').find((c) => textOf(c.closest('label')).includes('Show inactive')) ?? null;

async function open() {
  await mount(
    <>
      <EmployeesPage />
      <Toaster />
    </>,
  );
}

domTest('Employee Center: ?focus=<id> opens that employee in Edit Employee', async () => {
  stub();
  withUrl('?focus=e2');
  try {
    await open();
    const d = await until(dialog, 'Edit Employee opens', 5000);
    check(textOf(d).includes('Edit Sal Aried'), `it is the employee searched for (got "${textOf(d).slice(0, 80)}")`);
    equal($<HTMLInputElement>('#firstName', d)?.value, 'Sal', 'with their first name');
    equal($<HTMLInputElement>('#lastName', d)?.value, 'Aried', 'and last name');
    check(
      fetchLog().some((c) => c.path === '/api/payroll/accruals?employeeId=e2'),
      'their leave balances are loaded, as when Edit is clicked',
    );
    check(!showInactive()?.checked, 'an active employee leaves "Show inactive" off');
  } finally {
    withUrl('');
  }
});

domTest('Employee Center: an inactive employee opens too, with inactive rows shown', async () => {
  stub();
  withUrl('?focus=e3');
  try {
    await open();
    const d = await until(dialog, 'Edit Employee opens', 5000);
    check(textOf(d).includes('Edit Ina Gone'), `the inactive employee (got "${textOf(d).slice(0, 80)}")`);
    check(showInactive()?.checked, '"Show inactive" is turned on');
    check(rowOf('Ina Gone'), 'so their row is in the list behind the window');
  } finally {
    withUrl('');
  }
});

domTest('Employee Center: no ?focus opens nothing', async () => {
  stub();
  await open();
  await until(() => rowOf('Hana Hourly'), 'the employee list', 5000);
  await settle(80);
  check(!dialog(), 'no dialog without ?focus');
  check(!rowOf('Ina Gone'), 'inactive employees stay hidden');
});

void runDomTests();
