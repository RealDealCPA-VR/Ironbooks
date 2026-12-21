// Gap audit F18-03 / F37-03: a row on Expense Reports only had View / Submit / Reimburse, so a
// report entered by mistake stayed for good. A report that was not reimbursed now has Edit and
// Delete (and Reject while submitted); a reimbursed one has Void.
import * as React from 'react';
import ExpenseReportsPage from '@/app/expense-reports/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const base = { employeeId: 'e1', submittedAt: null, postedEntryId: null, createdAt: '2026-03-09T00:00:00.000Z' };
const DRAFT = { ...base, id: 'er-d', title: 'Draft trip', status: 'draft', total: '10.00' };
const SUBMITTED = { ...base, id: 'er-s', title: 'Submitted trip', status: 'submitted', total: '20.00', submittedAt: '2026-03-10T00:00:00.000Z' };
const PAID = { ...base, id: 'er-r', title: 'Paid trip', status: 'reimbursed', total: '42.50', postedEntryId: 'je-1' };
const VOIDED = { ...base, id: 'er-v', title: 'Voided trip', status: 'void', total: '5.00', postedEntryId: 'je-2' };

const ACCOUNTS = [
  { id: 'a-1000', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
  { id: 'a-5100', code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses', isActive: true },
  { id: 'a-5200', code: '5200', name: 'Meals', type: 'expense', subtype: 'operating_expenses', isActive: true },
];

function setup() {
  stubFetch({
    'GET /api/expense-reports': [DRAFT, SUBMITTED, PAID, VOIDED],
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', isActive: true }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/expense-reports/er-d': {
      ...DRAFT,
      lines: [{ id: 'l1', accountId: 'a-5100', date: '2026-03-08T00:00:00.000Z', description: 'Taxi', amount: '10.00' }],
    },
    'PATCH /api/expense-reports/er-d': { ...DRAFT, total: '12.00' },
    'POST /api/expense-reports/er-s': { ...SUBMITTED, status: 'rejected' },
    'DELETE /api/expense-reports/er-d': { action: 'delete', id: 'er-d', deleted: true },
    'DELETE /api/expense-reports/er-r': { action: 'void', report: { ...PAID, status: 'void' } },
  });
}

async function mountPage() {
  await mount(
    <>
      <ExpenseReportsPage />
      <Toaster />
    </>,
  );
  await until(() => rowOf('Voided trip'), 'the report rows', 5000);
}

function rowOf(title: string): HTMLTableRowElement | null {
  return $$<HTMLTableRowElement>('tbody tr').find((r) => textOf(r).includes(title)) ?? null;
}

function actions(title: string): string[] {
  const row = rowOf(title);
  check(row, `the row of ${title}`);
  return $$<HTMLButtonElement>('button', row).map((b) => textOf(b));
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

domTest('Expense Reports: each row offers what its status allows', async () => {
  setup();
  await mountPage();
  equal(actions('Draft trip').join(','), 'View,Submit,Edit,Delete', 'a draft');
  equal(actions('Submitted trip').join(','), 'View,Reimburse,Reject,Edit,Delete', 'a submitted report');
  equal(actions('Paid trip').join(','), 'View,Void', 'a reimbursed report');
  equal(actions('Voided trip').join(','), 'View', 'a voided report');
  check(textOf(rowOf('Voided trip')).includes('Void'), 'the voided report shows its status');
});

domTest('Expense Reports: Edit opens the report filled in and saves it with PATCH', async () => {
  setup();
  await mountPage();
  await click(button('Edit', rowOf('Draft trip')!), 'Edit on the draft');
  const dialog = await until(() => dialogWith('Edit Expense Report'), 'the edit window');
  const amount = $<HTMLInputElement>('#nr-amt-0', dialog);
  check(amount, 'the amount of the line');
  equal(amount.value, '10.00', 'starts from the saved amount');
  equal($<HTMLSelectElement>('#nr-acc-0', dialog)!.value, 'a-5100', 'starts from the saved account');
  equal($<HTMLInputElement>('#nr-date-0', dialog)!.value, '2026-03-08', 'starts from the saved date');
  equal($<HTMLInputElement>('#nr-title', dialog)!.value, 'Draft trip', 'starts from the saved title');
  await setValue(amount, '12.00', 'the amount');
  await click(button('Save Changes', dialog), 'Save Changes');
  const patch = await until(() => fetchLog().find((c) => c.method === 'PATCH') ?? null, 'the save');
  equal(patch.path, '/api/expense-reports/er-d', 'saves that report');
  equal(
    JSON.stringify(patch.body),
    JSON.stringify({ employeeId: 'e1', title: 'Draft trip', lines: [{ accountId: 'a-5100', date: '2026-03-08', description: 'Taxi', amount: '12.00' }] }),
    'sends the whole report as the window shows it',
  );
  check(!fetchLog().some((c) => c.method === 'POST'), 'no new report is created');
});

domTest('Expense Reports: Reject sends a submitted report back', async () => {
  setup();
  await mountPage();
  await click(button('Reject', rowOf('Submitted trip')!), 'Reject');
  const post = await until(() => fetchLog().find((c) => c.method === 'POST') ?? null, 'the reject');
  equal(post.path, '/api/expense-reports/er-s', 'that report');
  equal(JSON.stringify(post.body), JSON.stringify({ action: 'reject' }), 'the reject action');
});

domTest('Expense Reports: Delete asks first, then deletes the report', async () => {
  setup();
  await mountPage();
  await click(button('Delete', rowOf('Draft trip')!), 'Delete on the draft');
  const dialog = await until(() => dialogWith('Delete report?'), 'the question');
  check(textOf(dialog).includes('Nothing was posted'), 'says nothing was posted');
  check(!fetchLog().some((c) => c.method === 'DELETE'), 'nothing is deleted before the answer');
  await click(button('Delete', dialog), 'Delete in the question');
  const del = await until(() => fetchLog().find((c) => c.method === 'DELETE') ?? null, 'the delete');
  equal(del.path, '/api/expense-reports/er-d', 'that report');
});

domTest('Expense Reports: Void asks first, then voids the reimbursed report', async () => {
  setup();
  await mountPage();
  await click(button('Void', rowOf('Paid trip')!), 'Void on the reimbursed report');
  const dialog = await until(() => dialogWith('Void report?'), 'the question');
  check(textOf(dialog).includes('$42.50') && textOf(dialog).includes('Ana Ruiz'), 'names the amount and the employee');
  check(textOf(dialog).includes('reversed'), 'says the entry is reversed');
  await click(button('Void', dialog), 'Void in the question');
  const del = await until(() => fetchLog().find((c) => c.method === 'DELETE') ?? null, 'the void');
  equal(del.path, '/api/expense-reports/er-r', 'that report');
});

runDomTests();
