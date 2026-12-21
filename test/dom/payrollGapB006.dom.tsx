// Gap audit 2026-12-20, batch B006, in a real browser (test/payrollGapB006.dom.test.ts):
//  - F26-03 / F39-09: Run Payroll on the Employees screen and Edit Paycheck offer Sick Pay and
//    Vacation Pay lines (their hours come off the leave balance), and Edit Paycheck keeps a Sick
//    Pay line as sick pay instead of turning it into Regular.
//  - F39-03: earning rows (Run Payroll, Edit Paycheck) and pay run lines can pick an earning
//    payroll item, which is sent with the line so the wages post to its expense account.
//  - F29-05: the Portal Access window shows the address employees sign in at, with Copy.
import * as React from 'react';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';
import { Toaster } from '@/components/ui';
import EmployeesPage from '@/app/employees/page';
import PayRunsPage from '@/app/pay-runs/page';
import { EditPaycheckModal } from '@/app/employees/EditPaycheckModal';

const ITEMS = [
  { id: 'pi-hourly', name: 'Hourly', kind: 'earning', pretax: false, taxTracking: null, expenseAccountId: 'a-6500', liabilityAccountId: null, calcBasis: 'fixed', defaultRate: null, isActive: true },
  { id: 'pi-officer', name: 'Officer Wages', kind: 'earning', pretax: false, taxTracking: null, expenseAccountId: 'a-6520', liabilityAccountId: null, calcBasis: 'fixed', defaultRate: null, isActive: true },
  { id: 'pi-old', name: 'Old Wage Item', kind: 'earning', pretax: false, taxTracking: null, expenseAccountId: 'a-6500', liabilityAccountId: null, calcBasis: 'fixed', defaultRate: null, isActive: false },
  { id: 'pi-401k', name: '401(k)', kind: 'deduction', pretax: true, taxTracking: '401k', expenseAccountId: null, liabilityAccountId: 'a-2300', calcBasis: 'fixed', defaultRate: '100.00', isActive: true },
];

const employee = (id: string, first: string, last: string, payType: string, payRate: string, email: string | null) => ({
  id, firstName: first, lastName: last, email, payType, payRate, ssnLast4: null, w4: null, address: null, isActive: true,
});
const EMPLOYEES = [
  employee('e1', 'Hana', 'Hourly', 'hourly', '25.00', 'hana@example.com'),
  employee('e2', 'Sal', 'Aried', 'salary', '52000.00', null),
];

const PREVIEW = {
  grossPay: '200.00', totalTaxes: '0.00', totalDeductions: '0.00', totalEmployerTaxes: '0.00', netPay: '200.00',
  wages: { gross: '200.00', incomeTaxWages: '200.00', ficaWages: '200.00' }, lines: [], notes: [],
};

function stubEmployeesPage() {
  return stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/payroll': [],
    'GET /api/payroll-items': ITEMS,
    'GET /api/accounts': [],
    'GET /api/payroll/workers-comp': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll/accruals': [
      { employeeId: 'e1', hasPolicy: true, asOf: '2026-01-01', sick: { rate: '0.05', starting: '10.00', accrued: '4.00', used: '0.00', balance: '14.00' }, vacation: { rate: '0.04', starting: '0.00', accrued: '3.20', used: '0.00', balance: '3.20' } },
    ],
    'POST /api/payroll?preview=true': PREVIEW,
    'POST /api/payroll': { id: 'pc-1' },
  });
}

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const rowOf = (name: string) => $$('tbody tr').find((r) => textOf(r).includes(name)) ?? null;
const optionValues = (sel: HTMLSelectElement | null) => Array.from(sel?.options ?? []).map((o) => o.value);

async function openEmployees() {
  await mount(
    <>
      <EmployeesPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf('Hana Hourly'), 'the employee list', 5000);
}

domTest('Run Payroll: a Sick Pay line with its hours and a wage item is sent to the server', async () => {
  stubEmployeesPage();
  await openEmployees();
  await click(button('Paycheck', rowOf('Hana Hourly')!), 'Paycheck');
  const dialog = await until(() => dialogWith('Post Paycheck'), 'the Run Payroll window');

  const type = $<HTMLSelectElement>('[aria-label="Earning type"]', dialog);
  check(optionValues(type).includes('sick') && optionValues(type).includes('vacation'), 'Sick Pay and Vacation Pay are offered');
  await setValue(type, 'sick', 'the earning type');
  await setValue($<HTMLInputElement>('[aria-label="Hours"]', dialog), '8', 'the hours');
  equal($<HTMLInputElement>('[aria-label="Amount"]', dialog)!.value, '200.00', 'hours x the pay rate');

  const item = $<HTMLSelectElement>('[aria-label="Wage item"]', dialog);
  equal(JSON.stringify(optionValues(item)), JSON.stringify(['', 'pi-hourly', 'pi-officer']), 'active earning items only');
  await setValue(item, 'pi-officer', 'the wage item');

  await until(() => (textOf(dialog).includes('Balance now: sick 14.00 hrs') ? true : null), 'the leave balance beside the line', 5000);
  const previewed = await until(
    () => fetchLog().find((c) => c.path === '/api/payroll?preview=true' && JSON.stringify(c.body).includes('pi-officer')) ?? null,
    'the server calculation',
    5000,
  );
  const line = (previewed.body as { earnings: unknown[] }).earnings[0];
  equal(JSON.stringify(line), JSON.stringify({ kind: 'sick', hours: '8', rate: '25.00', amount: '200.00', payrollItemId: 'pi-officer' }), 'the line as calculated');

  const post = await until(() => {
    const b = button('Post Paycheck', dialog);
    return b && !b.disabled ? b : null;
  }, 'Post Paycheck enabled', 5000);
  await click(post, 'Post Paycheck');
  const posted = await until(() => fetchLog().find((c) => c.method === 'POST' && c.path === '/api/payroll') ?? null, 'the paycheck');
  equal(JSON.stringify((posted.body as { earnings: unknown[] }).earnings), JSON.stringify([line]), 'the paycheck carries the sick line and its item');
});

domTest('Portal Access shows the sign-in address to give the employee, with Copy', async () => {
  const w = window as unknown as { bookkeeper?: unknown };
  w.bookkeeper = { hosting: { status: async () => ({ hosting: true, urls: ['https://books.tail1234.ts.net:8443/'] }) } };
  try {
    stubEmployeesPage();
    await openEmployees();
    await click(button('Portal', rowOf('Hana Hourly')!), 'Portal');
    const dialog = await until(() => dialogWith('Portal Access'), 'the Portal Access window');
    await until(() => (textOf(dialog).includes('https://books.tail1234.ts.net:8443/portal/login') ? true : null), 'the sign-in address', 5000);
    check(button('Copy https://books.tail1234.ts.net:8443/portal/login', dialog), 'a Copy button for it');
    check(!textOf(dialog).includes('only works on this computer'), 'no warning while hosting is on');
    check(!textOf(dialog).includes('no email address'), 'Hana has an email address');
    await click(button('Cancel', dialog), 'Cancel');

    // Not hosted: only this computer can open it, and the window says how to fix that.
    w.bookkeeper = { hosting: { status: async () => ({ hosting: false, urls: [] }) } };
    await click(button('Portal', rowOf('Sal Aried')!), 'Portal');
    const second = await until(() => dialogWith('Portal Access — Sal Aried'), 'the Portal Access window for Sal');
    await until(() => (textOf(second).includes('only works on this computer') ? true : null), 'the this-computer warning', 5000);
    check(textOf(second).includes('/portal/login'), 'the address is still shown');
    check(textOf(second).includes('multi-user hosting'), 'points to multi-user hosting');
    check(textOf(second).includes('no email address'), 'says Sal needs an email address to sign in');
  } finally {
    delete w.bookkeeper;
  }
});

domTest('Edit Paycheck keeps a Sick Pay line as sick pay and saves the wage items picked', async () => {
  stubFetch({
    'GET /api/payroll-items': ITEMS,
    'GET /api/payroll/pc-9': {
      id: 'pc-9',
      payDate: '2026-11-13T00:00:00.000Z',
      periodStart: null,
      periodEnd: null,
      lines: [
        { kind: 'earning', name: 'Regular (72.00 hrs @ 25.00)', amount: '1800.00', payrollItemId: null },
        { kind: 'earning', name: 'Sick Pay (8.00 hrs @ 25.00)', amount: '200.00', payrollItemId: 'pi-officer' },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
      ],
    },
    'PATCH /api/payroll/pc-9': { id: 'pc-9' },
  });
  await mount(
    <>
      <EditPaycheckModal paycheckId="pc-9" employeeName="Hana Hourly" onClose={() => {}} onSaved={() => {}} />
      <Toaster />
    </>,
  );
  await until(() => ($$('[aria-label="Earning type"]').length === 2 ? true : null), 'the two earning lines', 5000);
  equal(JSON.stringify($$<HTMLSelectElement>('[aria-label="Earning type"]').map((s) => s.value)), JSON.stringify(['regular', 'sick']), 'the sick line is read back as Sick Pay');
  await until(() => (optionValues($$<HTMLSelectElement>('[aria-label="Wage item"]')[0]).includes('pi-hourly') ? true : null), 'the wage items', 5000);
  const items = $$<HTMLSelectElement>('[aria-label="Wage item"]');
  equal(JSON.stringify(items.map((s) => s.value)), JSON.stringify(['', 'pi-officer']), 'each line shows its item');
  check(!optionValues(items[0]).includes('pi-old') && !optionValues(items[0]).includes('pi-401k'), 'only active earning items are offered');
  await setValue(items[0], 'pi-hourly', 'the wage item of the regular line');

  await click(button('Save changes'), 'Save changes');
  const patch = await until(() => fetchLog().find((c) => c.method === 'PATCH') ?? null, 'the save');
  equal(
    JSON.stringify((patch.body as { earnings: unknown[] }).earnings),
    JSON.stringify([
      { kind: 'regular', hours: '72.00', rate: '25.00', amount: '1800.00', payrollItemId: 'pi-hourly' },
      { kind: 'sick', hours: '8.00', rate: '25.00', amount: '200.00', payrollItemId: 'pi-officer' },
    ]),
    'saved as sick pay with its hours, each line with its item',
  );
});

domTest('Pay run: the wage item picked on an employee line is sent with it', async () => {
  stubFetch({
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '52000.00', isActive: true }],
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': ITEMS,
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/payroll/pay-runs': { results: [{ employeeId: 'e1', employeeName: 'Ana Ruiz', ok: true, paycheckId: 'pc-10', grossPay: '2000.00', netPay: '1500.00' }] },
  });
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  const item = await until(() => $<HTMLSelectElement>('[aria-label="Wage item, Ana Ruiz"]'), 'the wage item of the line', 5000);
  equal(JSON.stringify(optionValues(item)), JSON.stringify(['', 'pi-hourly', 'pi-officer']), 'active earning items only');
  await setValue(item, 'pi-officer', 'the wage item');
  await click(button(/Run Payroll/), 'Run Payroll');
  const dialog = await until(() => dialogWith('Run payroll?'), 'the confirmation');
  await click(button('Run Payroll', dialog), 'confirm');
  const sent = await until(() => fetchLog().find((c) => c.method === 'POST' && c.path === '/api/payroll/pay-runs') ?? null, 'the pay run');
  equal((sent.body as { employees: Array<{ payrollItemId?: string }> }).employees[0].payrollItemId, 'pi-officer', 'the line carries its wage item');
});

runDomTests();
