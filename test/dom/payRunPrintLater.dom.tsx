// Gap audit batch B221 (F11-06 and the same gap seen as F14-04, F26-08, F34-08, F37-12), in a
// browser window (test/payRunPrintLater.dom.test.ts): Pay Runs and the Run Payroll window on
// Employees offer "Print later", so paychecks go straight to the Print Checks queue
// (lib/services/payroll.ts runPaycheck sets paychecks.toPrint).
//  - Pay Runs: the box is off by default; ticked, the run is sent with toPrint, the confirmation
//    says the checks wait in Print Checks, and the results mark the queued checks and link there.
//  - Run Payroll: ticked, the post carries toPrint; the preview (the calculation) never does, and
//    ticking the box does not ask the server to calculate the check again.
import * as React from 'react';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';
import { Toaster } from '@/components/ui';
import EmployeesPage from '@/app/employees/page';
import PayRunsPage from '@/app/pay-runs/page';

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const rowOf = (name: string) => $$('tbody tr').find((r) => textOf(r).includes(name)) ?? null;
const boxLabelled = (text: string, scope: ParentNode = document) =>
  $$('label', scope).find((l) => textOf(l).includes(text))?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;

async function setValue(el: HTMLInputElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

// ---------------------------------------------------------------------------
// Pay Runs
// ---------------------------------------------------------------------------

function stubPayRuns() {
  return stubFetch({
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '52000.00', isActive: true }],
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': [],
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/payroll/pay-runs': (call: { body: unknown }) => ({
      payRun: { id: 'run-1' },
      results: [
        {
          employeeId: 'e1',
          employeeName: 'Ana Ruiz',
          ok: true,
          paycheckId: 'pc-1',
          grossPay: '2000.00',
          netPay: '1500.00',
          ...((call.body as { toPrint?: boolean }).toPrint ? { toPrint: true } : {}),
        },
      ],
    }),
  });
}

const payRunsSent = () =>
  fetchLog()
    .filter((c) => c.method === 'POST' && c.path === '/api/payroll/pay-runs')
    .map((c) => c.body as { toPrint?: boolean });

async function openPayRuns() {
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf('Ana Ruiz'), 'the employee line', 5000);
}

domTest('Pay Runs: Print paychecks later sends the run to the print queue and says so', async () => {
  stubPayRuns();
  await openPayRuns();
  const box = boxLabelled('Print paychecks later');
  check(box, 'the Print paychecks later box');
  equal(box.checked, false, 'off by default');
  await click(box, 'Print paychecks later');
  equal(boxLabelled('Print paychecks later')!.checked, true, 'ticked');

  await click(button(/Run Payroll/), 'Run Payroll');
  const dialog = await until(() => dialogWith('Run payroll?'), 'the confirmation');
  check(textOf(dialog).includes('The checks wait in Print Checks to be printed'), `the confirmation names the queue: ${textOf(dialog)}`);
  await click(button('Run Payroll', dialog), 'confirm');
  const [body] = await until(() => (payRunsSent().length ? payRunsSent() : null), 'the pay run');
  equal(body.toPrint, true, 'the run is sent with toPrint');

  await until(() => (textOf().includes('Run Results') ? true : null), 'the run results', 5000);
  check($$('span').some((s) => textOf(s) === 'To print'), 'the queued check is marked To print');
  const link = $<HTMLAnchorElement>('a[href="/print-checks"]');
  check(link && textOf(link) === 'Print Checks', 'the results link to Print Checks');
  await unmount();
});

domTest('Pay Runs: without the box the run is sent as before and nothing mentions Print Checks', async () => {
  stubPayRuns();
  await openPayRuns();
  await click(button(/Run Payroll/), 'Run Payroll');
  const dialog = await until(() => dialogWith('Run payroll?'), 'the confirmation');
  check(!textOf(dialog).includes('Print Checks'), 'the confirmation does not name the queue');
  await click(button('Run Payroll', dialog), 'confirm');
  const [body] = await until(() => (payRunsSent().length ? payRunsSent() : null), 'the pay run');
  check(!('toPrint' in body), 'no toPrint is sent');
  await until(() => (textOf().includes('Run Results') ? true : null), 'the run results', 5000);
  check(!$('a[href="/print-checks"]'), 'no link to Print Checks');
  await unmount();
});

// ---------------------------------------------------------------------------
// Run Payroll on Employees
// ---------------------------------------------------------------------------

domTest('Run Payroll: Print paycheck later goes with the post only, not with the calculation', async () => {
  stubFetch({
    'GET /api/employees': [
      { id: 'e1', firstName: 'Hana', lastName: 'Hourly', email: null, payType: 'hourly', payRate: '25.00', ssnLast4: null, w4: null, address: null, isActive: true },
    ],
    'GET /api/payroll': [],
    'GET /api/payroll-items': [],
    'GET /api/accounts': [],
    'GET /api/payroll/workers-comp': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll/accruals': [],
    'POST /api/payroll?preview=true': {
      grossPay: '200.00', totalTaxes: '0.00', totalDeductions: '0.00', totalEmployerTaxes: '0.00', netPay: '200.00',
      wages: { gross: '200.00', incomeTaxWages: '200.00', ficaWages: '200.00' }, lines: [], notes: [],
    },
    'POST /api/payroll': { id: 'pc-2', toPrint: true },
  });
  await mount(
    <>
      <EmployeesPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf('Hana Hourly'), 'the employee list', 5000);
  await click(button('Paycheck', rowOf('Hana Hourly')!), 'Paycheck');
  const dialog = await until(() => dialogWith('Post Paycheck'), 'the Run Payroll window');
  const box = boxLabelled('Print paycheck later', dialog);
  check(box, 'the Print paycheck later box');
  equal(box.checked, false, 'off by default');

  await setValue($<HTMLInputElement>('[aria-label="Hours"]', dialog), '8', 'the hours');
  const previews = () => fetchLog().filter((c) => c.method === 'POST' && c.path === '/api/payroll?preview=true');
  await until(() => {
    const b = button('Post Paycheck', dialog);
    return b && !b.disabled ? b : null;
  }, 'Post Paycheck enabled', 5000);
  const before = previews().length;

  await click(boxLabelled('Print paycheck later', dialog), 'Print paycheck later');
  equal(boxLabelled('Print paycheck later', dialog)!.checked, true, 'ticked');
  await settle(500);
  equal(previews().length, before, 'ticking the box does not calculate the check again');
  check(previews().every((c) => !('toPrint' in (c.body as object))), 'the calculation is never sent toPrint');

  const post = await until(() => {
    const b = button('Post Paycheck', dialog);
    return b && !b.disabled ? b : null;
  }, 'Post Paycheck enabled', 5000);
  await click(post, 'Post Paycheck');
  const sent = await until(() => fetchLog().find((c) => c.method === 'POST' && c.path === '/api/payroll') ?? null, 'the paycheck');
  equal((sent.body as { toPrint?: boolean }).toPrint, true, 'the post carries toPrint');
  await until(() => (textOf().includes('print it from Print Checks') ? true : null), 'the toast names Print Checks', 5000);
  await unmount();
});

domTest('Run Payroll: the box starts off again each time the window opens', async () => {
  stubFetch({
    'GET /api/employees': [
      { id: 'e1', firstName: 'Hana', lastName: 'Hourly', email: null, payType: 'hourly', payRate: '25.00', ssnLast4: null, w4: null, address: null, isActive: true },
    ],
    'GET /api/payroll': [],
    'GET /api/payroll-items': [],
    'GET /api/accounts': [],
    'GET /api/payroll/workers-comp': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll/accruals': [],
    'POST /api/payroll?preview=true': {
      grossPay: '200.00', totalTaxes: '0.00', totalDeductions: '0.00', totalEmployerTaxes: '0.00', netPay: '200.00',
      wages: { gross: '200.00', incomeTaxWages: '200.00', ficaWages: '200.00' }, lines: [], notes: [],
    },
  });
  await mount(<EmployeesPage />);
  await until(() => rowOf('Hana Hourly'), 'the employee list', 5000);
  await click(button('Paycheck', rowOf('Hana Hourly')!), 'Paycheck');
  let dialog = await until(() => dialogWith('Post Paycheck'), 'the Run Payroll window');
  await click(boxLabelled('Print paycheck later', dialog), 'Print paycheck later');
  await click(button('Cancel', dialog), 'Cancel');
  await until(() => (dialogWith('Post Paycheck') ? null : true), 'the window closes');
  await click(button('Paycheck', rowOf('Hana Hourly')!), 'Paycheck');
  dialog = await until(() => dialogWith('Post Paycheck'), 'the Run Payroll window again');
  equal(boxLabelled('Print paycheck later', dialog)!.checked, false, 'off again');
  await unmount();
});

runDomTests();
