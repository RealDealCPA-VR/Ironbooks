// Gap audit 2026-12-20, batch B050, in a browser window (test/gapfixB050.dom.test.ts):
//  - F02-04: Run Payroll on the Employees screen says so in a box when the server answers that
//    the employee already had a paycheck for that pay date (lib/services/payroll.ts).
//  - F11-05: Pay Runs shows the next pay date and period of the schedule (the pay frequency
//    carried on from the last run), whether it is due, and "Use these dates" fills them in.
//  - F19-11: Previous / Next on the Receive Payment form go to the payments the server names
//    (GET /api/payments/[id]/adjacent), also ones the list page on screen does not hold; from a
//    new form, Previous opens the latest payment.
//  - F48-08: the employee portal's sign-in box promises pay stubs only, which is all it has.
import * as React from 'react';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';
import { Toaster } from '@/components/ui';
import EmployeesPage from '@/app/employees/page';
import PayRunsPage from '@/app/pay-runs/page';
import PaymentsPage from '@/app/payments/page';
import PortalLoginPage from '@/app/portal/login/page';
import { todayISO } from '@/lib/dates';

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

/** 'YYYY-MM-DD' this many days from today (the screen's own today). */
function dayFromToday(n: number): string {
  const [y, m, d] = todayISO().split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// F02-04: a second paycheck for the same pay date is said on Run Payroll
// ---------------------------------------------------------------------------

domTest('Run Payroll: the server warning about a second paycheck for the pay date is shown', async () => {
  const WARNING =
    "This employee already had a paycheck dated 2026-12-18 (net pay 900.00), so this is a second paycheck for the same pay date. If it was not meant, void it from the employee's paychecks under Employees & payroll.";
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
    'POST /api/payroll': { id: 'pc-2', warning: WARNING },
  });
  const alerts: string[] = [];
  const realAlert = window.alert;
  window.alert = (m?: unknown) => {
    alerts.push(String(m));
  };
  try {
    await mount(
      <>
        <EmployeesPage />
        <Toaster />
      </>,
    );
    await until(() => rowOf('Hana Hourly'), 'the employee list', 5000);
    await click(button('Paycheck', rowOf('Hana Hourly')!), 'Paycheck');
    const dialog = await until(() => dialogWith('Post Paycheck'), 'the Run Payroll window');
    await setValue($<HTMLInputElement>('[aria-label="Hours"]', dialog), '8', 'the hours');
    const post = await until(() => {
      const b = button('Post Paycheck', dialog);
      return b && !b.disabled ? b : null;
    }, 'Post Paycheck enabled', 5000);
    await click(post, 'Post Paycheck');
    await until(() => fetchLog().find((c) => c.method === 'POST' && c.path === '/api/payroll') ?? null, 'the paycheck');
    await until(() => (alerts.length ? true : null), 'the warning box', 5000);
    equal(alerts[0], WARNING, 'the server warning, word for word');
  } finally {
    window.alert = realAlert;
    await unmount();
  }
});

// ---------------------------------------------------------------------------
// F11-05: the next pay run of the schedule on Pay Runs
// ---------------------------------------------------------------------------

function payRun(id: string, payDate: string, periodStart: string | null, periodEnd: string | null, isVoid = false) {
  return {
    id,
    payDate: `${payDate}T00:00:00.000Z`,
    periodStart: periodStart ? `${periodStart}T00:00:00.000Z` : null,
    periodEnd: periodEnd ? `${periodEnd}T00:00:00.000Z` : null,
    memo: null,
    createdAt: `${payDate}T09:00:00.000Z`,
    paychecks: [{ id: `pc-${id}`, employeeId: 'e1', employeeName: 'Ana Ruiz', grossPay: '2000.00', netPay: '1500.00', isVoid }],
    totalGross: isVoid ? '0.00' : '2000.00',
    totalNet: isVoid ? '0.00' : '1500.00',
  };
}

function stubPayRuns(runs: unknown[]) {
  return stubFetch({
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '52000.00', isActive: true }],
    'GET /api/payroll/pay-runs': runs,
    'GET /api/payroll-items': [],
    // No pay period saved: biweekly, the default.
    'GET /api/preferences': { company: {}, my: {} },
  });
}

const nextLine = () => $('[aria-label="Next pay run"]');

domTest('Pay Runs: the next pay date of the schedule is shown, due today, and Use these dates fills it in', async () => {
  // Biweekly: paid 14 days ago for the two weeks that ended then, so the next run is today.
  stubPayRuns([payRun('r1', dayFromToday(-28), dayFromToday(-41), dayFromToday(-28)), payRun('r2', dayFromToday(-14), dayFromToday(-27), dayFromToday(-14))]);
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  const line = await until(() => nextLine(), 'the next pay run line', 5000);
  check(textOf(line).includes('Due today'), `due today: ${textOf(line)}`);
  check(textOf(line).includes('Biweekly after the pay run of'), 'says which frequency and run it follows');
  // The form starts on today with no period, as before; nothing is filled in by itself.
  equal($<HTMLInputElement>('#runPeriodStart')!.value, '', 'the period is not filled in by itself');
  await click(button('Use these dates', line), 'Use these dates');
  equal($<HTMLInputElement>('#runPayDate')!.value, dayFromToday(0), 'the pay date');
  equal($<HTMLInputElement>('#runPeriodStart')!.value, dayFromToday(-13), 'the period starts the day after the last one ended');
  equal($<HTMLInputElement>('#runPeriodEnd')!.value, dayFromToday(0), 'and runs two weeks');
  check(!button('Use these dates', nextLine()!), 'the button goes once the dates are in');
  await unmount();
});

domTest('Pay Runs: a pay date that has passed is overdue; a run whose checks were all voided does not count', async () => {
  stubPayRuns([payRun('r1', dayFromToday(-20), null, null), payRun('r2', dayFromToday(-3), null, null, true)]);
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  const line = await until(() => nextLine(), 'the next pay run line', 5000);
  check(textOf(line).includes('Overdue by 6 days'), `overdue: ${textOf(line)}`);
  check(!textOf(line).includes('for the period'), 'no period when the last run had none');
  await unmount();

  // No pay run yet: no schedule to show.
  stubPayRuns([]);
  await mount(<PayRunsPage />);
  await until(() => (textOf().includes('New Pay Run') ? true : null), 'the Pay Runs screen', 5000);
  await settle(200);
  check(!nextLine(), 'no next pay run before the first one');
  await unmount();
});

// ---------------------------------------------------------------------------
// F19-11: Previous / Next on Receive Payments ask the server
// ---------------------------------------------------------------------------

const CUST = 'c-1';
const listed = (id: string, ref: string, date = '2026-11-20T00:00:00.000Z') => ({
  id,
  date,
  customerId: CUST,
  customerName: 'Acme Corp',
  method: 'check',
  amount: '100.00',
  unapplied: '0.00',
  reference: ref,
  voidedAt: null,
  bouncedAt: null,
  currency: null,
  exchangeRate: null,
  canBounce: false,
  deposited: false,
  refunded: false,
});
const detail = (id: string, ref: string, date?: string) => ({
  ...listed(id, ref, date),
  depositAccountId: null,
  discountAccountId: null,
  memo: `Memo of ${ref}`,
  applications: [],
  credits: [],
  journalApplications: [],
  journalOffsets: [],
  deposit: null,
});

function stubPayments() {
  return stubFetch({
    // The list page holds only 502 and 501; 401 is an older payment on a later page.
    'GET /api/payments': { payments: [listed('p-2', '502'), listed('p-1', '501')], total: 51 },
    'GET /api/payments?limit=1': { payments: [listed('p-2', '502')], total: 51 },
    'GET /api/customers': [{ id: CUST, displayName: 'Acme Corp' }],
    'GET /api/accounts': [
      { id: 'bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
      { id: 'uf', code: '1050', name: 'Undeposited Funds', type: 'asset', subtype: 'undeposited_funds' },
    ],
    'GET /api/currencies': [{ code: 'USD', rateToBase: '1', isBase: true }],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/lists/payment-methods': { entries: [] },
    'GET /api/invoices': [],
    'GET /api/payments/credits': { credits: [] },
    'GET /api/payments/journal-items': { charges: [], credits: [] },
    'GET /api/payments/discounts': { discounts: [] },
    'GET /api/payments/p-2': detail('p-2', '502'),
    'GET /api/payments/p-1': detail('p-1', '501'),
    'GET /api/payments/p-old': detail('p-old', '401', '2026-09-01T00:00:00.000Z'),
    'GET /api/payments/p-2/adjacent': { previous: { id: 'p-1', date: '2026-11-20T00:00:00.000Z' }, next: null },
    'GET /api/payments/p-1/adjacent': { previous: { id: 'p-old', date: '2026-09-01T00:00:00.000Z' }, next: { id: 'p-2', date: '2026-11-20T00:00:00.000Z' } },
    'GET /api/payments/p-old/adjacent': { previous: null, next: { id: 'p-1', date: '2026-11-20T00:00:00.000Z' } },
  });
}

const navButton = (which: 'prev' | 'next') => $<HTMLButtonElement>(`[role="dialog"] [data-shortcut="${which}"]`);

/** Press Previous / Next once it is on; a "Discard your changes?" question (none expected) is answered. */
async function pressNav(which: 'prev' | 'next') {
  const b = await until(() => {
    const el = navButton(which);
    return el && !el.disabled ? el : null;
  }, `${which === 'prev' ? 'Previous' : 'Next'} is on`, 5000);
  await click(b, which);
  await settle(100);
  const discard = button('Discard changes');
  if (discard) await click(discard, 'Discard changes');
}

const refShown = () => $<HTMLInputElement>('#pm-ref')?.value ?? null;

domTest('Receive Payments: Previous goes past the list page to an older payment the server names', async () => {
  stubPayments();
  await mount(
    <>
      <Toaster />
      <PaymentsPage />
    </>,
  );
  const editOf = (ref: string) => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes(ref));
    return row ? button('Edit', row) : null;
  };
  await click(await until(() => editOf('501'), 'the Edit button of 501'), 'Edit 501');
  await until(() => (refShown() === '501' ? true : null), 'payment 501 opens');
  await until(() => fetchLog().find((c) => c.path === '/api/payments/p-1/adjacent') ?? null, 'its neighbours are asked of the server');

  // 501 is the last row of the page; Previous used to be off here.
  await pressNav('prev');
  await until(() => (refShown() === '401' ? true : null), 'payment 401 (not on the list page) opens');
  await until(() => (navButton('prev')?.disabled ? true : null), 'Previous is off at the oldest payment');
  check(!navButton('next')!.disabled, 'Next is on');

  await pressNav('next');
  await until(() => (refShown() === '501' ? true : null), 'Next comes back to 501');
  await pressNav('next');
  await until(() => (refShown() === '502' ? true : null), 'and on to 502');
  await until(() => (navButton('next')?.disabled ? true : null), 'Next is off at the newest payment');
  await unmount();
});

domTest('Receive Payments: from a new payment, Previous opens the latest payment', async () => {
  stubPayments();
  await mount(
    <>
      <Toaster />
      <PaymentsPage />
    </>,
  );
  await until(() => $$('table tbody tr').length === 2 || null, 'the list');
  await click(button('Receive Payment'), 'Receive Payment');
  await until(() => $('#pm-customer'), 'the new payment form');
  check(navButton('next')?.disabled === true, 'Next is off on a new payment');
  await pressNav('prev');
  await until(() => (refShown() === '502' ? true : null), 'the latest payment opens');
  check(fetchLog().some((c) => c.path === '/api/payments?limit=1'), 'the latest payment is asked of the server');
  await unmount();
});

// ---------------------------------------------------------------------------
// F48-08: the portal sign-in promises what the portal has
// ---------------------------------------------------------------------------

domTest('Employee portal sign-in promises pay stubs only (the portal has no tax forms)', async () => {
  stubFetch({});
  await mount(<PortalLoginPage />);
  await until(() => (textOf().includes('Employee Portal') ? true : null), 'the portal sign-in');
  check(textOf().includes('View your pay stubs'), 'pay stubs are promised');
  check(!/tax form|W-2/i.test(textOf()), 'no tax forms are promised');
  await unmount();
});

runDomTests();
