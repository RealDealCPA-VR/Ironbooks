// Gap fix B242 (F52-03): the employee form has the 2027 Colorado DR 0004 Line 3 tax credit
// allowance. Before, the form had no field for it and every save dropped one set through the API.
import * as React from 'react';
import EmployeesPage from '@/app/employees/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

type Emp = Record<string, unknown> & { id: string; firstName: string; lastName: string };

const employee = (id: string, first: string, last: string, over: Record<string, unknown> = {}): Emp => ({
  id, firstName: first, lastName: last, email: null, payType: 'salary', payRate: '52000', ssnLast4: null, w4: null, address: null, isActive: true, ...over,
});

function stubEmployees(start: Emp[]) {
  let list = [...start];
  const patch = (c: FetchCall) => {
    const id = c.path.slice('/api/employees/'.length);
    list = list.map((e) => (e.id === id ? { ...e, ...(c.body as object) } : e));
    return list.find((e) => e.id === id);
  };
  return stubFetch({
    ...Object.fromEntries(['e1', 'e-new'].map((id) => [`PATCH /api/employees/${id}`, patch])),
    'GET /api/employees': () => list,
    'GET /api/payroll': [],
    'GET /api/payroll-items': [],
    'GET /api/accounts': [],
    'GET /api/payroll/workers-comp': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/payroll/accruals': [],
    'POST /api/employees': (c: FetchCall) => {
      const b = c.body as Record<string, string>;
      const made = employee('e-new', b.firstName, b.lastName, { payType: b.payType, payRate: b.payRate });
      list = [...list, made];
      return made;
    },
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
const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH' && c.path.startsWith('/api/employees/'));
const stateW4Of = (c: FetchCall) => ((c.body as Record<string, unknown>).w4 as Record<string, unknown>).stateW4;

async function openEmployees(firstRow: string) {
  await mount(
    <>
      <EmployeesPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf(firstRow), 'the employee list', 5000);
}

domTest('Edit Employee: a Colorado DR 0004 Line 3 allowance on file is shown and kept on save', async () => {
  const calls = stubEmployees([
    employee('e1', 'Cora', 'Colorado', {
      w4: {
        formYear: 2020, filingStatus: 'married', step2Checkbox: false, dependentsAmount: '0', otherIncome: '0', deductions: '0', extraWithholding: '0', exempt: false,
        stateW4: { annualAllowance: '14500', taxCreditAllowance: '260' },
      },
      address: { line1: '1 Main St', city: 'Denver', state: 'CO', zip: '80202' },
    }),
  ]);
  await openEmployees('Cora Colorado');

  await click(button('Edit', rowOf('Cora Colorado')!), 'Edit');
  const d = await until(() => dialogWith('Edit Cora Colorado'), 'the Edit Employee window');
  check(textOf(d).includes('Colorado withholding'), 'the Colorado section is shown');
  equal($<HTMLInputElement>('#stCoAllow', d)?.value, '14500', 'Line 2 on file');
  equal($<HTMLInputElement>('#stCoCredit', d)?.value, '260', 'Line 3 on file');

  await setValue($('#payRate', d), '54000', 'Pay Rate');
  await click(button('Save Changes', d), 'Save Changes');
  await until(() => textOf().includes('Employee updated'), 'the employee is saved');
  const sent = patches(calls);
  equal(sent.length, 1, 'one save');
  equal(JSON.stringify(stateW4Of(sent[0])), JSON.stringify({ annualAllowance: '14500', taxCreditAllowance: '260' }), 'Line 3 is sent back, not dropped');
});

domTest('Add Employee: the Line 3 allowance typed for a Colorado employee is saved', async () => {
  const calls = stubEmployees([employee('e1', 'Hana', 'Hourly')]);
  await openEmployees('Hana Hourly');

  await click(button('Add Employee'), 'Add Employee');
  const d = await until(() => dialogWith('Add Employee'), 'the Add Employee window');
  await setValue($('#firstName', d), 'Rita', 'First Name');
  await setValue($('#lastName', d), 'Reyes', 'Last Name');
  await setValue($('#payRate', d), '52000', 'Pay Rate');
  await setValue($('select[aria-label="State"]', d), 'CO', 'State');
  await until(() => $('#stCoCredit', d), 'the Colorado Line 3 field');
  check(textOf(d).includes('DR 0004 Line 3 tax credit allowance'), 'the field is labelled');
  await setValue($('#stCoCredit', d), ' 300 ', 'Line 3');

  await click(button('Create Employee', d), 'Create Employee');
  await until(() => textOf().includes('Employee created'), 'the employee is created');
  const sent = patches(calls);
  equal(sent.length, 1, 'one save of the payroll details');
  equal(JSON.stringify(stateW4Of(sent[0])), JSON.stringify({ taxCreditAllowance: '300' }), 'only Line 3, trimmed (Line 2 left blank)');
});

void runDomTests();
