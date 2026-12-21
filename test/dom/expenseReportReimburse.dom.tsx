// Gap audit F37-02: Reimburse on the Expense Reports screen only asked "Reimburse report?" and sent
// { action: 'reimburse' }, so the server paid it from 1000 (or the first checking account) on
// today's date, and a wrong one could only be fixed by hand. The window now shows the bank account
// (starting on that usual one) and the date, and sends both.
import * as React from 'react';
import ExpenseReportsPage from '@/app/expense-reports/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const REPORT = { id: 'er-1', employeeId: 'e1', title: 'March trip', status: 'submitted', total: '42.50', submittedAt: '2026-03-10T00:00:00.000Z', postedEntryId: null, createdAt: '2026-03-09T00:00:00.000Z' };

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

domTest('Expense Reports: Reimburse asks for the bank account and the date, and sends them', async () => {
  stubFetch({
    'GET /api/expense-reports': [REPORT],
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', isActive: true }],
    'GET /api/accounts': [
      { id: 'a-1000', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
      { id: 'a-1020', code: '1020', name: 'Payroll Checking', type: 'asset', subtype: 'checking', isActive: true },
      { id: 'a-5100', code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses', isActive: true },
    ],
    'POST /api/expense-reports/er-1': { ...REPORT, status: 'reimbursed' },
  });
  await mount(
    <>
      <ExpenseReportsPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/Reimburse/), 'the Reimburse button', 5000), 'Reimburse');
  const dialog = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Reimburse report?')) ?? null, 'the window');
  check(textOf(dialog).includes('Ana Ruiz') && textOf(dialog).includes('$42.50'), 'names the employee and the amount');
  const account = $<HTMLSelectElement>('#rb-account', dialog);
  const date = $<HTMLInputElement>('#rb-date', dialog);
  check(account && date, 'the bank account and the date');
  equal(account.value, 'a-1000', 'starts on the usual account');
  check(!Array.from(account.options).some((o) => o.value === 'a-5100'), 'only bank accounts are offered');
  check(/^\d{4}-\d{2}-\d{2}$/.test(date.value), `starts on today (${date.value})`);

  await setValue(account, 'a-1020', 'the bank account');
  await setValue(date, '2026-03-15', 'the date');
  check(!fetchLog().some((c) => c.method === 'POST'), 'nothing is posted before Reimburse');
  await click(button('Reimburse', dialog), 'Reimburse in the window');
  const post = await until(() => fetchLog().find((c) => c.method === 'POST') ?? null, 'the reimbursement');
  equal(
    JSON.stringify(post.body),
    JSON.stringify({ action: 'reimburse', bankAccountId: 'a-1020', date: '2026-03-15' }),
    'the account and the date chosen are sent',
  );
});

runDomTests();
