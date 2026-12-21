// Gap audit F33-06 (batch B044): the Employee Center had screen tests for Run Payroll and for
// opening an employee, but none for saving the employee record itself. These drive Add Employee
// (create, then the payroll details), the refusal of those details (the employee is not created a
// second time), and Edit Employee (an SSN left blank keeps the one on file) in a browser window.
import * as React from 'react';
import EmployeesPage from '@/app/employees/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';

type Emp = Record<string, unknown> & { id: string; firstName: string; lastName: string };

const employee = (id: string, first: string, last: string, over: Record<string, unknown> = {}): Emp => ({
  id, firstName: first, lastName: last, email: null, payType: 'hourly', payRate: '25.00', ssnLast4: null, w4: null, address: null, isActive: true, ...over,
});

/**
 * The Employees page's routes, with a list that the POST and PATCH stubs change as a server would.
 * `patchAnswer` may answer a PATCH itself (a refusal); otherwise the PATCH is saved onto the list.
 */
function stubEmployees(start: Emp[], patchAnswer?: (c: FetchCall) => unknown) {
  let list = [...start];
  const patch = (c: FetchCall) => {
    const answer = patchAnswer?.(c);
    if (answer !== undefined) return answer;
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
      const made = employee('e-new', b.firstName, b.lastName, { email: b.email ?? null, payType: b.payType, payRate: b.payRate });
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
const sent = (calls: FetchCall[], method: string, prefix: string) => calls.filter((c) => c.method === method && c.path.startsWith(prefix));

async function openEmployees(firstRow: string) {
  await mount(
    <>
      <EmployeesPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf(firstRow), 'the employee list', 5000);
}

domTest('Add Employee: the new employee is created, then their W-4, SSN, hire date and address are saved', async () => {
  const calls = stubEmployees([employee('e1', 'Hana', 'Hourly')]);
  await openEmployees('Hana Hourly');

  await click(button('Add Employee'), 'Add Employee');
  const d = await until(() => dialogWith('Add Employee'), 'the Add Employee window');
  await setValue($('#firstName', d), ' Rita ', 'First Name');
  await setValue($('#lastName', d), 'Reyes', 'Last Name');
  await setValue($('#empEmail', d), 'rita@example.com', 'Email');
  await setValue($('#payType', d), 'hourly', 'Pay Type');
  await setValue($('#payRate', d), '22.50', 'Pay Rate');
  await setValue($('#empSsn', d), '123-45-6789', 'SSN');
  await setValue($('#empHire', d), '2026-03-02', 'Hire date');
  await setValue($('#empFiling', d), 'married', 'Filing status');
  const step2 = $$<HTMLInputElement>('input[type="checkbox"]', d).find((c) => textOf(c.closest('label')).includes('Step 2'));
  await click(step2 ?? null, 'the Step 2 box');
  await setValue($('#empDepAmt', d), '2000', 'Step 3 dependents');
  await setValue($('input[placeholder="Street address"]', d), '12 Elm St', 'Street address');
  await setValue($('input[placeholder="City"]', d), 'Austin', 'City');
  await setValue($('select[aria-label="State"]', d), 'TX', 'State');
  await setValue($('input[placeholder="ZIP"]', d), '78701', 'ZIP');
  check(textOf(d).includes('Texas has no state income tax on wages'), 'the address state sets the state tax section');

  await click(button('Create Employee', d), 'Create Employee');
  await until(() => textOf().includes('Employee created'), 'the employee is created');

  const posts = sent(calls, 'POST', '/api/employees');
  equal(posts.length, 1, 'one create');
  equal(
    JSON.stringify(posts[0].body),
    JSON.stringify({ firstName: 'Rita', lastName: 'Reyes', email: 'rita@example.com', payType: 'hourly', payRate: '22.50' }),
    'the name, email and pay are created (the name trimmed)',
  );
  const patches = sent(calls, 'PATCH', '/api/employees/');
  equal(patches.length, 1, 'then one save of the payroll details');
  equal(patches[0].path, '/api/employees/e-new', 'onto the employee just created');
  const body = patches[0].body as Record<string, unknown>;
  equal(body.ssn, '123-45-6789', 'the SSN typed');
  equal(body.hireDate, '2026-03-02', 'the hire date');
  const w4 = body.w4 as Record<string, unknown>;
  equal(
    `${w4.formYear}|${w4.filingStatus}|${w4.step2Checkbox}|${w4.dependentsAmount}|${w4.otherIncome}|${w4.extraWithholding}|${w4.exempt}|${w4.stateW4}`,
    '2020|married|true|2000|0|0|false|null',
    'the federal W-4 as typed, blanks sent as 0, no state W-4 for Texas',
  );
  equal(JSON.stringify(body.address), JSON.stringify({ line1: '12 Elm St', city: 'Austin', state: 'TX', zip: '78701' }), 'the address');

  await until(() => !dialogWith('Add Employee'), 'the window closes');
  await until(() => rowOf('Rita Reyes'), 'the new employee is listed (the list is loaded again)');
  check(sent(calls, 'GET', '/api/employees').length >= 2, 'the list was asked for again after the save');
});

domTest('Add Employee: refused payroll details leave the employee in Edit with what was typed, not created twice', async () => {
  // The server refuses the first save of the details (the SSN), and takes the second.
  let patches = 0;
  const calls = stubEmployees([employee('e1', 'Hana', 'Hourly')], () => (patches++ === 0 ? reply(400, { error: 'SSN must be 9 digits' }) : undefined));
  await openEmployees('Hana Hourly');

  await click(button('Add Employee'), 'Add Employee');
  const d = await until(() => dialogWith('Add Employee'), 'the Add Employee window');
  await setValue($('#firstName', d), 'Sam', 'First Name');
  await setValue($('#lastName', d), 'Short', 'Last Name');
  await setValue($('#payRate', d), '50000', 'Pay Rate');
  await setValue($('#empSsn', d), '123', 'SSN');
  await click(button('Create Employee', d), 'Create Employee');

  await until(() => textOf().includes('Sam Short was added, but the payroll details were not saved: SSN must be 9 digits'), 'what happened is said');
  const edit = await until(() => dialogWith('Edit Sam Short'), 'Edit Employee opens on the new employee', 5000);
  check(!dialogWith('Add Employee'), 'Add Employee is closed');
  equal($<HTMLInputElement>('#empSsn', edit)?.value, '123', 'what was typed is kept');
  equal($<HTMLInputElement>('#payRate', edit)?.value, '50000', 'the pay rate too');

  // Saving again from Edit patches the same employee: there is no second create.
  await setValue($('#empSsn', edit), '123-45-6789', 'SSN');
  await click(button('Save Changes', edit), 'Save Changes');
  await until(() => textOf().includes('Employee updated'), 'the details are saved the second time');
  equal(sent(calls, 'POST', '/api/employees').length, 1, 'the employee was created once');
  const sentPatches = sent(calls, 'PATCH', '/api/employees/');
  equal(sentPatches.length, 2, 'the details were sent again');
  equal(sentPatches[1].path, '/api/employees/e-new', 'to the employee already created');
  equal((sentPatches[1].body as Record<string, unknown>).ssn, '123-45-6789', 'with the SSN corrected');
});

domTest('Edit Employee: Save Changes sends the change; a blank SSN keeps the one on file; a blank name is refused', async () => {
  const calls = stubEmployees([
    employee('e1', 'Hana', 'Hourly', {
      ssnLast4: '6789',
      hireDate: '2025-01-06',
      w4: { formYear: 2020, filingStatus: 'single', step2Checkbox: false, dependentsAmount: '0', otherIncome: '0', deductions: '0', extraWithholding: '0', exempt: false },
      address: { line1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' },
    }),
  ]);
  await openEmployees('Hana Hourly');

  await click(button('Edit', rowOf('Hana Hourly')!), 'Edit');
  const d = await until(() => dialogWith('Edit Hana Hourly'), 'the Edit Employee window');
  equal($<HTMLInputElement>('#empSsn', d)?.value, '', 'the SSN on file is not shown');
  check(($<HTMLInputElement>('#empSsn', d)?.placeholder ?? '').includes('6789'), 'its last four are');

  // A blank first name is refused on the screen and nothing is sent.
  await setValue($('#firstName', d), '  ', 'First Name');
  await click(button('Save Changes', d), 'Save Changes');
  await until(() => textOf().includes('First name is required'), 'the blank name is refused');
  equal(sent(calls, 'PATCH', '/api/employees/').length, 0, 'nothing was sent');

  await setValue($('#firstName', d), 'Hana', 'First Name');
  await setValue($('#payRate', d), '27.25', 'Pay Rate');
  await setValue($('#empExtraWh', d), '15.00', 'Extra withholding');
  await click(button('Save Changes', d), 'Save Changes');
  await until(() => textOf().includes('Employee updated'), 'the employee is saved');

  const patches = sent(calls, 'PATCH', '/api/employees/');
  equal(patches.length, 1, 'one save');
  equal(patches[0].path, '/api/employees/e1', 'of this employee');
  const body = patches[0].body as Record<string, unknown>;
  equal(body.payRate, '27.25', 'the new pay rate');
  check(!('ssn' in body), 'no SSN is sent, so the one on file stays');
  equal(body.hireDate, '2025-01-06', 'the hire date on file is kept');
  equal((body.w4 as Record<string, unknown>).extraWithholding, '15.00', 'the extra withholding typed');
  equal(JSON.stringify(body.address), JSON.stringify({ line1: '1 Main St', city: 'Austin', state: 'TX', zip: '78701' }), 'the address on file is kept');
  await until(() => !dialogWith('Edit Hana Hourly'), 'the window closes');
  await until(() => textOf(rowOf('Hana Hourly')).includes('27.25'), 'the list shows the new rate');
});

void runDomTests();
