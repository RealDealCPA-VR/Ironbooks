// Gap audit F39-12 (batch B100), in a browser window (test/payRunPreview.gf-B100.dom.test.ts):
// Pay Runs had no tax preview. "Preview taxes" asks the server to work out each selected check
// (POST /api/payroll?preview=true, which saves nothing) with the earning line the run itself
// builds (lib/payRunPreview.ts), and shows gross, taxes, deductions, net pay and employer taxes.
//  - a commission check with no amount is not sent: it shows the run's reason instead;
//  - a change to the run after the preview hides the old figures until it is previewed again;
//  - a check the server cannot work out shows the server's reason, the others still show;
//  - running payroll clears the preview.
import * as React from 'react';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, reply, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';
import { Toaster } from '@/components/ui';
import PayRunsPage from '@/app/pay-runs/page';

const rowOf = (name: string) => $$('tbody tr').find((r) => textOf(r).includes(name)) ?? null;
const previewSection = () => $('section[aria-label="Paycheck preview"]');
const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;

async function setValue(el: HTMLInputElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const EMPLOYEES = [
  { id: 'e1', firstName: 'Hana', lastName: 'Hourly', payType: 'hourly', payRate: '25.00', isActive: true },
  { id: 'e2', firstName: 'Ana', lastName: 'Salaried', payType: 'salary', payRate: '52000.00', isActive: true },
  { id: 'e3', firstName: 'Cole', lastName: 'Commission', payType: 'commission', payRate: '0.00', isActive: true },
];

type PreviewBody = { employeeId: string; payDate: string; periodsPerYear: number; earnings: unknown[]; deductions: unknown[] };

function figuresFor(body: PreviewBody) {
  if (body.employeeId === 'e1') {
    return { grossPay: '1000.00', totalTaxes: '150.00', totalDeductions: '0.00', totalEmployerTaxes: '80.00', netPay: '850.00', notes: ['Hana state note'] };
  }
  return { grossPay: '2000.00', totalTaxes: '400.00', totalDeductions: '0.00', totalEmployerTaxes: '160.00', netPay: '1600.00', notes: [] };
}

function stub(opts: { failAna?: boolean } = {}) {
  return stubFetch({
    'GET /api/employees': EMPLOYEES,
    'GET /api/payroll/pay-runs': [],
    'GET /api/payroll-items': [],
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/payroll?preview=true': (call: { body: unknown }) => {
      const body = call.body as PreviewBody;
      if (opts.failAna && body.employeeId === 'e2') return reply(400, { error: 'Set up the state withholding for Ana first.' });
      return figuresFor(body);
    },
    'POST /api/payroll/pay-runs': {
      payRun: { id: 'run-1' },
      results: [{ employeeId: 'e1', employeeName: 'Hana Hourly', ok: true, paycheckId: 'pc-1', grossPay: '1000.00', netPay: '850.00' }],
    },
  });
}

const previewsSent = () =>
  fetchLog()
    .filter((c) => c.method === 'POST' && c.path === '/api/payroll?preview=true')
    .map((c) => c.body as PreviewBody);

async function open() {
  await mount(
    <>
      <PayRunsPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf('Hana Hourly'), 'the employee lines', 5000);
}

const hoursOf = (name: string) => rowOf(name)?.querySelector<HTMLInputElement>('input[type="number"]') ?? null;

domTest('Preview taxes works out each selected check on the server and saves nothing', async () => {
  stub();
  await open();
  await setValue(hoursOf('Hana Hourly'), '40', "Hana's hours");
  await click(button('Preview taxes'), 'Preview taxes');
  const section = await until(() => (previewSection() && textOf(previewSection()).includes('850.00') ? previewSection() : null), 'the preview', 5000);

  const sent = previewsSent();
  equal(sent.length, 2, 'Hana and Ana are worked out; Cole (commission, no amount) is not sent');
  const hana = sent.find((b) => b.employeeId === 'e1')!;
  const ana = sent.find((b) => b.employeeId === 'e2')!;
  equal(JSON.stringify(hana.earnings), JSON.stringify([{ kind: 'regular', hours: '40.00', rate: '25.00' }]), "Hana's hours at her rate");
  equal(JSON.stringify(ana.earnings), JSON.stringify([{ kind: 'regular', amount: '2000.00' }]), "Ana's salary for one of 26 periods");
  equal(hana.periodsPerYear, 26, 'the run frequency');
  check(/^\d{4}-\d{2}-\d{2}$/.test(hana.payDate), `the pay date is sent: ${hana.payDate}`);

  const text = textOf(section);
  check(text.includes('Hana state note'), 'the calculation notes are shown');
  check(text.includes('1,600.00'), "Ana's net pay is shown");
  const cole = $$('tr', section).find((r) => textOf(r).includes('Cole Commission'));
  check(cole && textOf(cole).includes('Commission employees need an explicit amount.'), 'Cole shows why his check cannot be worked out');
  const total = $$('tr', section).find((r) => textOf(r).startsWith('Total'));
  check(total && textOf(total).includes('3,000.00') && textOf(total).includes('2,450.00'), `the totals add the two checks: ${total ? textOf(total) : ''}`);
  check(text.includes('Nothing was saved.'), 'the preview says nothing was saved');
  check(!fetchLog().some((c) => c.method === 'POST' && c.path === '/api/payroll/pay-runs'), 'no pay run was sent');

  // Running payroll clears the preview.
  await click(rowOf('Ana Salaried')!.querySelector('input[type="checkbox"]'), "untick Ana");
  await click(rowOf('Cole Commission')!.querySelector('input[type="checkbox"]'), 'untick Cole');
  await click(button(/Run Payroll/), 'Run Payroll');
  const dialog = await until(() => dialogWith('Run payroll?'), 'the confirmation');
  await click(button('Run Payroll', dialog), 'confirm');
  await until(() => (textOf().includes('Run Results') ? true : null), 'the run results', 5000);
  check(!previewSection(), 'the preview is gone after the run');
  await unmount();
});

domTest('A change after the preview hides the old figures; previewing again sends the new hours', async () => {
  stub();
  await open();
  await setValue(hoursOf('Hana Hourly'), '40', "Hana's hours");
  await click(button('Preview taxes'), 'Preview taxes');
  await until(() => (previewSection() && textOf(previewSection()).includes('850.00') ? true : null), 'the preview', 5000);

  await setValue(hoursOf('Hana Hourly'), '30', "Hana's new hours");
  const section = previewSection();
  check(section && textOf(section).includes('The pay run was changed after the preview'), 'the preview says it is out of date');
  check(!textOf(section).includes('850.00'), 'the old figures are not shown');

  const before = previewsSent().length;
  await click(button('Preview taxes'), 'Preview taxes again');
  await until(() => (previewsSent().length >= before + 2 ? true : null), 'the second preview', 5000);
  const hana = previewsSent().slice(before).find((b) => b.employeeId === 'e1')!;
  equal(JSON.stringify(hana.earnings), JSON.stringify([{ kind: 'regular', hours: '30.00', rate: '25.00' }]), 'the new hours are sent');
  await until(() => (previewSection() && textOf(previewSection()).includes('850.00') ? true : null), 'the new figures', 5000);
  await unmount();
});

domTest("A check the server cannot work out shows the server's reason; the others still show", async () => {
  stub({ failAna: true });
  await open();
  await setValue(hoursOf('Hana Hourly'), '40', "Hana's hours");
  await click(button('Preview taxes'), 'Preview taxes');
  const section = await until(() => (previewSection() && textOf(previewSection()).includes('850.00') ? previewSection() : null), 'the preview', 5000);
  const ana = $$('tr', section).find((r) => textOf(r).includes('Ana Salaried'));
  check(ana && textOf(ana).includes('Set up the state withholding for Ana first.'), "Ana's line gives the server's reason");
  check(textOf(section).includes('The total leaves out the checks that could not be worked out.'), 'the total says what it leaves out');
  await unmount();
});

runDomTests();
