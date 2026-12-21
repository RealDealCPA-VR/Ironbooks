// Deductions on the Pay Runs screen (app/pay-runs/page.tsx), in a real browser
// (test/keyboardDom.test.ts): a deduction picked from the payroll items goes out with the pay run
// carrying its payroll item (which is what takes it out before tax), "Same as last paycheck"
// copies the last check's deductions, a half-typed deduction stops the run, and Edit Paycheck
// (app/employees/EditPaycheckModal.tsx) saves a deduction with the item picked for it and keeps a
// percent-of-gross deduction on the pay as edited.
import * as React from 'react';
import { domTest, mount, typeText, equal, check, until, runDomTests, $, $$, button, click, focus, settle, stubFetch, fetchLog, textOf, reply } from './kit';
import { Toaster } from '@/components/ui';
import PayRunsPage from '@/app/pay-runs/page';
import { EditPaycheckModal } from '@/app/employees/EditPaycheckModal';

const EMPLOYEES = [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', payType: 'salary', payRate: '52000.00', isActive: true }];
const ITEMS = [
  { id: 'pi-401k', name: '401(k)', kind: 'deduction', pretax: true, taxTracking: '401k', calcBasis: 'fixed', defaultRate: '100.00', isActive: true },
  { id: 'pi-union', name: 'Union dues', kind: 'deduction', pretax: false, taxTracking: null, calcBasis: null, defaultRate: null, isActive: true },
  { id: 'pi-salary', name: 'Salary', kind: 'earning', pretax: false, isActive: true },
];

function stubPage() {
  return stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': ITEMS,
    'GET /api/preferences': { company: {}, my: {} },
    // The newest paycheck first, then its lines.
    'GET /api/payroll': [{ id: 'pc-9' }],
    'GET /api/payroll/pc-9': {
      lines: [
        { kind: 'earning', name: 'Salary', amount: '2000.00', payrollItemId: 'pi-salary' },
        { kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' },
        { kind: 'deduction', name: 'Union dues', amount: '15.00', payrollItemId: 'pi-union' },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
      ],
    },
    'POST /api/payroll/pay-runs': { results: [{ employeeId: 'e1', employeeName: 'Ana Ruiz', ok: true, paycheckId: 'pc-10', grossPay: '2000.00', netPay: '1500.00' }] },
  });
}

const sent = () => fetchLog().filter((c) => c.method === 'POST' && c.path === '/api/payroll/pay-runs').map((c) => c.body as { employees: Array<{ employeeId: string; deductions?: unknown[] }> });
const field = (label: string) => $<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}, Ana Ruiz"]`);
const fields = (label: string) => $$<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}, Ana Ruiz"]`);

async function open() {
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  await until(() => $('[aria-label="Deductions, Ana Ruiz"]'), 'the employee line', 5000);
}

async function choose(sel: HTMLSelectElement | null, v: string, what: string) {
  check(sel, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(sel, v);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

async function run() {
  await click(button(/Run Payroll/), 'Run Payroll');
  const dialog = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Run payroll?')) ?? null, 'the confirmation');
  return dialog;
}

domTest('a deduction picked from the payroll items is sent with its item, so it comes out before tax', async () => {
  stubPage();
  await open();
  await click($('[aria-label="Deductions, Ana Ruiz"]'), 'Deductions');
  await click(button('+ Add deduction'), 'Add deduction');
  const item = await until(() => field('Deduction item') as HTMLSelectElement | null, 'the deduction line');
  check(!textOf(item).includes('Salary'), 'only deduction items are offered');
  await choose(item, 'pi-401k', 'the payroll item');
  equal(field('Deduction name')!.value, '401(k)', 'the name comes from the item');
  equal(field('Deduction amount')!.value, '100.00', "the item's fixed amount");
  check(textOf().includes('before tax'), 'says it comes out before tax');

  const dialog = await run();
  check(textOf(dialog).includes('deductions $100.00'), 'the confirmation names the deductions');
  await click(button('Run Payroll', dialog), 'confirm');
  const [body] = await until(() => (sent().length ? sent() : null), 'the pay run');
  equal(
    JSON.stringify(body.employees[0].deductions),
    JSON.stringify([{ kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' }]),
    'the deduction goes with its payroll item',
  );
});

domTest('"Same as last paycheck" copies the deductions of the last check, not its pay or taxes', async () => {
  stubPage();
  await open();
  await click($('[aria-label="Deductions, Ana Ruiz"]'), 'Deductions');
  await click(button('Same as last paycheck'), 'Same as last paycheck');
  await until(() => (fields('Deduction item').length === 2 ? true : null), 'two deductions', 5000);
  equal(JSON.stringify(fields('Deduction name').map((f) => f.value)), JSON.stringify(['401(k)', 'Union dues']), 'the names');
  equal(JSON.stringify(fields('Deduction amount').map((f) => f.value)), JSON.stringify(['100.00', '15.00']), 'the amounts');

  const dialog = await run();
  await click(button('Run Payroll', dialog), 'confirm');
  const [body] = await until(() => (sent().length ? sent() : null), 'the pay run');
  equal(
    JSON.stringify(body.employees[0].deductions),
    JSON.stringify([
      { kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' },
      { kind: 'deduction', name: 'Union dues', amount: '15.00', payrollItemId: 'pi-union' },
    ]),
    'both deductions, each with its item',
  );
});

domTest('"Same as last paycheck" skips a check dated after the run and a bonus check that had no deductions', async () => {
  const lines = (...deductions: Array<[string, string, string | null]>) => ({
    lines: [
      { kind: 'earning', name: 'Salary', amount: '2000.00', payrollItemId: 'pi-salary' },
      ...deductions.map(([name, amount, payrollItemId]) => ({ kind: 'deduction', name, amount, payrollItemId })),
    ],
  });
  stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': ITEMS,
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll': [
      // Entered ahead of time: dated long after this run, so it is not "the last paycheck".
      { id: 'pc-future', payDate: '2099-01-15T00:00:00.000Z', entryType: 'paycheck' },
      // A bonus check: no deductions were taken from it.
      { id: 'pc-bonus', payDate: '2020-12-15T00:00:00.000Z', entryType: 'paycheck' },
      { id: 'pc-regular', payDate: '2020-12-01T00:00:00.000Z', entryType: 'paycheck' },
    ],
    'GET /api/payroll/pc-future': lines(['Union dues', '99.00', 'pi-union']),
    'GET /api/payroll/pc-bonus': lines(),
    'GET /api/payroll/pc-regular': lines(['401(k)', '100.00', 'pi-401k']),
  });
  await open();
  await click($('[aria-label="Deductions, Ana Ruiz"]'), 'Deductions');
  await click(button('Same as last paycheck'), 'Same as last paycheck');
  await until(() => (fields('Deduction item').length === 1 ? true : null), 'one deduction', 5000);
  equal(JSON.stringify(fields('Deduction name').map((f) => f.value)), JSON.stringify(['401(k)']), 'the regular check before the bonus');
  check(!fetchLog().some((c) => c.path === '/api/payroll/pc-future'), 'the later-dated check was not read');
});

domTest('a deduction with a name and no amount stops the run before anything is posted', async () => {
  stubPage();
  await open();
  await click($('[aria-label="Deductions, Ana Ruiz"]'), 'Deductions');
  await click(button('+ Add deduction'), 'Add deduction');
  await focus(await until(() => field('Deduction name'), 'the deduction line'), 'the name');
  await typeText('Uniform');
  await click(button(/Run Payroll/), 'Run Payroll');
  await until(() => (textOf().includes('Ana Ruiz:') ? true : null), 'the message', 5000);
  check(!$$('[role="dialog"]').some((d) => textOf(d).includes('Run payroll?')), 'no confirmation opens');
  check(sent().length === 0, 'nothing is posted');
});

domTest('after a run with one failure, running again pays only the employee who was not paid', async () => {
  // Two employees: Ana is paid, Ben fails the first time.
  let call = 0;
  stubFetch({
    'GET /api/employees': [
      ...EMPLOYEES,
      { id: 'e2', firstName: 'Ben', lastName: 'Cole', payType: 'salary', payRate: '26000.00', isActive: true },
    ],
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': ITEMS,
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/payroll/pay-runs': () => {
      call += 1;
      return call === 1
        ? {
            results: [
              { employeeId: 'e1', employeeName: 'Ana Ruiz', ok: true, paycheckId: 'pc-10', grossPay: '2000.00', netPay: '1500.00' },
              { employeeId: 'e2', employeeName: 'Ben Cole', ok: false, error: 'No pay amount.' },
            ],
          }
        : { results: [{ employeeId: 'e2', employeeName: 'Ben Cole', ok: true, paycheckId: 'pc-11', grossPay: '1000.00', netPay: '800.00' }] };
    },
  });
  await open();
  const rowOf = (name: string) => $$('tbody tr').find((r) => textOf(r).includes(name)) ?? null;
  const boxOf = (name: string) => rowOf(name)?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
  let dialog = await run();
  check(textOf(dialog).includes('Post 2 paychecks'), 'two checks the first time');
  await click(button('Run Payroll', dialog), 'confirm');
  await until(() => (sent().length === 1 ? true : null), 'the first run');
  await until(() => (textOf(rowOf('Ana Ruiz')).includes('Paid') ? true : null), 'Ana marked paid', 5000);
  equal(boxOf('Ana Ruiz')!.checked, false, 'the paid employee is no longer ticked');
  equal(boxOf('Ben Cole')!.checked, true, 'the one who failed still is');

  dialog = await run();
  check(textOf(dialog).includes('Post 1 paycheck '), 'one check the second time');
  await click(button('Run Payroll', dialog), 'confirm');
  await until(() => (sent().length === 2 ? true : null), 'the second run');
  equal(JSON.stringify(sent()[1].employees.map((e) => e.employeeId)), JSON.stringify(['e2']), 'only the unpaid employee is paid');
});

domTest('Edit Paycheck: a custom deduction switched to its payroll item is saved with that item', async () => {
  // An old check whose 401(k) was typed as a custom line (so it came out after tax).
  stubFetch({
    'GET /api/payroll-items': ITEMS,
    'GET /api/payroll/pc-9': {
      id: 'pc-9',
      payDate: '2026-11-13T00:00:00.000Z',
      periodStart: null,
      periodEnd: null,
      lines: [
        { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
        { kind: 'deduction', name: '401k', amount: '100.00', payrollItemId: null },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
      ],
    },
    'PATCH /api/payroll/pc-9': { id: 'pc-9' },
  });
  await mount(
    <>
      <EditPaycheckModal paycheckId="pc-9" employeeName="Ana Ruiz" onClose={() => {}} onSaved={() => {}} />
      <Toaster />
    </>,
  );
  const item = (await until(() => field('Deduction item'), 'the deduction line', 5000)) as HTMLSelectElement;
  equal(item.value, '', 'a custom line');
  check(textOf().includes('after tax'), 'shown as after tax');
  await choose(item, 'pi-401k', 'the payroll item');
  equal(field('Deduction amount')!.value, '100.00', 'the amount already typed is kept');
  await click(button('Save changes'), 'Save changes');
  const patch = await until(() => fetchLog().find((c) => c.method === 'PATCH') ?? null, 'the save');
  equal(
    JSON.stringify((patch.body as { deductions: unknown[] }).deductions),
    JSON.stringify([{ kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' }]),
    'saved with the payroll item, so it comes out before tax',
  );
});

domTest('Edit Paycheck: when the payroll items cannot be loaded, an item deduction is not shown as custom, and is saved with its item', async () => {
  stubFetch({
    'GET /api/payroll-items': reply(500, { error: 'The list could not be read.' }),
    'GET /api/payroll/pc-10': {
      id: 'pc-10',
      payDate: '2026-11-13T00:00:00.000Z',
      periodStart: null,
      periodEnd: null,
      lines: [
        { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
        { kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
      ],
    },
    'PATCH /api/payroll/pc-10': { id: 'pc-10' },
  });
  await mount(
    <>
      <EditPaycheckModal paycheckId="pc-10" employeeName="Ana Ruiz" onClose={() => {}} onSaved={() => {}} />
      <Toaster />
    </>,
  );
  const item = (await until(() => field('Deduction item'), 'the deduction line', 5000)) as HTMLSelectElement;
  // The line keeps its payroll item. It used to show "Custom (after tax)" with an "after tax" badge.
  equal(item.value, 'pi-401k', 'the line still has its payroll item');
  const shown = item.selectedOptions[0]?.textContent ?? '';
  check(!/Custom/.test(shown), `not shown as custom (shown: ${shown})`);
  check(/401\(k\)/.test(shown), `named after the line (shown: ${shown})`);
  // (The words "after tax" stay on the page in the Custom choice of the list; the line's own badge is what matters.)
  check(textOf().includes('set by its item'), 'the badge says the item decides, not "after tax"');
  await until(() => textOf().includes('payroll items could not be loaded'), 'the person is told the list did not load');
  await click(button('Save changes'), 'Save changes');
  const patch = await until(() => fetchLog().find((c) => c.method === 'PATCH') ?? null, 'the save');
  equal(
    JSON.stringify((patch.body as { deductions: unknown[] }).deductions),
    JSON.stringify([{ kind: 'deduction', name: '401(k)', amount: '100.00', payrollItemId: 'pi-401k' }]),
    'saved with its payroll item',
  );
});

domTest('Edit Paycheck: the taxes on the check are kept unless Recalculate is ticked, and the net pay is shown', async () => {
  stubFetch({
    'GET /api/payroll-items': ITEMS,
    'GET /api/payroll/pc-11': {
      id: 'pc-11',
      payDate: '2026-11-13T00:00:00.000Z',
      periodStart: null,
      periodEnd: null,
      lines: [
        { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
        { kind: 'deduction', name: '401k', amount: '100.00', payrollItemId: null },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
        { kind: 'employer_contribution', name: 'Employer Social Security', amount: '124.00', payrollItemId: null },
      ],
    },
    'PATCH /api/payroll/pc-11': { id: 'pc-11' },
  });
  await mount(
    <>
      <EditPaycheckModal paycheckId="pc-11" employeeName="Ana Ruiz" onClose={() => {}} onSaved={() => {}} />
      <Toaster />
    </>,
  );
  const item = (await until(() => field('Deduction item'), 'the deduction line', 5000)) as HTMLSelectElement;
  const recalc = () => $$<HTMLInputElement>('input[type="checkbox"]').find((c) => (c.closest('label')?.textContent ?? '').includes('Recalculate')) ?? null;
  check(recalc(), 'the Recalculate box');
  check(!recalc()!.checked, 'Recalculate is not ticked to begin with');
  // 2,000.00 gross less 180.00 tax and the 100.00 deduction.
  check(textOf().includes('Net pay $1,720.00'), `the net pay is shown (${textOf().slice(-200)})`);
  check(!textOf().includes('still the ones on the original check'), 'nothing to warn about before a change');

  // Saved as it is (a date fix, say): the taxes go back exactly as they were on the check.
  await click(button('Save changes'), 'Save changes');
  const patches = () => fetchLog().filter((c) => c.method === 'PATCH');
  const first = (await until(() => patches()[0] ?? null, 'the save')).body as { taxes?: Array<{ name: string; amount: string }>; employerTaxes?: Array<{ amount: string }> };
  equal(JSON.stringify(first.taxes?.map((t) => [t.name, t.amount])), JSON.stringify([['Federal Withholding', '180.00']]), 'the tax on the check is kept');
  equal(first.employerTaxes?.[0]?.amount, '124.00', 'and the employer tax');

  // The deduction now comes out before tax: the person is told the taxes shown are the old ones.
  await choose(item, 'pi-401k', 'the payroll item');
  await until(() => textOf().includes('still the ones on the original check'), 'the note that the taxes were not worked out again');
  await click(recalc(), 'Recalculate');
  await until(() => textOf().includes('Net pay is worked out again when you save'), 'what happens to the net pay');
  check(!textOf().includes('still the ones on the original check'), 'the note goes once Recalculate is ticked');
  await click(button('Save changes'), 'Save changes');
  const second = (await until(() => patches()[1] ?? null, 'the second save')).body as { taxes?: unknown };
  check(second.taxes === undefined, 'no tax amounts are sent, so the server works them out');
});

/** Put a value in a text box as typing does (React reads the input event). */
async function fill(el: HTMLInputElement | null, v: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

domTest('Edit Paycheck: a percent-of-gross deduction follows the pay when it is changed; an amount typed over it stays', async () => {
  const items = [
    ...ITEMS,
    { id: 'pi-401k-pct', name: '401(k) 5%', kind: 'deduction', pretax: true, taxTracking: '401k', calcBasis: 'percent', defaultRate: '5', isActive: true },
    { id: 'pi-hsa-pct', name: 'HSA 2%', kind: 'deduction', pretax: true, taxTracking: null, calcBasis: 'percent', defaultRate: '2', isActive: true },
  ];
  stubFetch({
    'GET /api/payroll-items': items,
    'GET /api/payroll/pc-12': {
      id: 'pc-12',
      payDate: '2026-11-13T00:00:00.000Z',
      periodStart: null,
      periodEnd: null,
      lines: [
        { kind: 'earning', name: 'Regular', amount: '2000.00', payrollItemId: null },
        // 5% of 2,000.00, as the item works it out.
        { kind: 'deduction', name: '401(k) 5%', amount: '100.00', payrollItemId: 'pi-401k-pct' },
        // Typed over: 2% would be 40.00.
        { kind: 'deduction', name: 'HSA 2%', amount: '25.00', payrollItemId: 'pi-hsa-pct' },
        { kind: 'tax', name: 'Federal Withholding', amount: '180.00', payrollItemId: null },
      ],
    },
    'PATCH /api/payroll/pc-12': { id: 'pc-12' },
  });
  await mount(
    <>
      <EditPaycheckModal paycheckId="pc-12" employeeName="Ana Ruiz" onClose={() => {}} onSaved={() => {}} />
      <Toaster />
    </>,
  );
  await until(() => (fields('Deduction amount').length === 2 ? true : null), 'the two deductions', 5000);
  await until(() => ($$('option').some((o) => (o as HTMLOptionElement).value === 'pi-hsa-pct') ? true : null), 'the payroll items');
  const pay = $<HTMLInputElement>('[aria-label="Amount"]');
  const amounts = () => JSON.stringify(fields('Deduction amount').map((f) => f.value));

  await fill(pay, '3000.00', 'the earning amount');
  equal(amounts(), JSON.stringify(['150.00', '25.00']), '5% of the new 3,000.00; the typed amount stays');

  // Cleared on the way to a new amount: the deduction does not stick at the cleared value.
  await fill(pay, '', 'the earning amount');
  await fill(pay, '2600.00', 'the earning amount');
  equal(amounts(), JSON.stringify(['130.00', '25.00']), '5% of 2,600.00 after the box was cleared');
  check(textOf().includes('still the ones on the original check'), 'the person is told the taxes were not worked out again');

  await click(button('Save changes'), 'Save changes');
  const patch = await until(() => fetchLog().find((c) => c.method === 'PATCH') ?? null, 'the save');
  equal(
    JSON.stringify((patch.body as { deductions: Array<{ amount: string }> }).deductions.map((d) => d.amount)),
    JSON.stringify(['130.00', '25.00']),
    'saved with the deduction on the new pay',
  );
});

runDomTests();
