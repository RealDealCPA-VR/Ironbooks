// Gap audit F33-06 (batch B044): Banking had screen tests for editing a bank account and for
// imports, but not for Add Bank Account, the save that links a register to a bank. Driven here in
// a browser window (test/bankAccountAdd.dom.test.ts): the account picked, the bank name (trimmed)
// and the number are sent, the list is loaded again, a missing bank name is refused on the screen,
// and the server's refusal is shown with the box left open.
import * as React from 'react';
import BankingPage from '@/app/banking/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, reply, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const linked = (id: string, accountId: string, bankName: string, glAccountName: string, glAccountCode: string) => ({
  id, accountId, bankName, accountNumber: '1111', glAccountName, glAccountCode, lastReconciledDate: null, lastReconciledBalance: null, balance: '0.00',
});
const ACCOUNTS = [
  { id: 'gl-1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: 'gl-2', code: '1010', name: 'Savings', type: 'asset', subtype: 'savings' },
  { id: 'gl-fuel', code: '6200', name: 'Fuel', type: 'expense', subtype: 'operating_expenses' },
];

function stubBanking(postAnswer?: (c: FetchCall) => unknown) {
  let list = [linked('ba-1', 'gl-1', 'First Bank', 'Checking', '1000')];
  return stubFetch({
    'GET /api/bank-accounts': () => list,
    'GET /api/rules': [],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/currencies': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': [],
    'POST /api/bank-accounts': (c: FetchCall) => {
      const answer = postAnswer?.(c);
      if (answer !== undefined) return answer;
      const b = c.body as { accountId: string; bankName: string };
      list = [...list, linked('ba-2', b.accountId, b.bankName, 'Savings', '1010')];
      return list[list.length - 1];
    },
  });
}

async function mountBanking() {
  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );
}
const rowOf = (text: string) => $$('table tbody tr').find((r) => textOf(r).includes(text)) ?? null;
const addBox = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Add Bank Account')) ?? null;
const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/bank-accounts');

domTest('Banking: Add Bank Account links the account picked to the bank and lists it', async () => {
  const calls = stubBanking();
  await mountBanking();
  await until(() => rowOf('First Bank'), 'the list');
  const listLoads = () => calls.filter((c) => c.method === 'GET' && c.path === '/api/bank-accounts').length;
  const loadsBefore = listLoads();

  await click(button(/Add Bank Account/), 'Add Bank Account');
  const box = await until(addBox, 'the Add Bank Account box');
  const options = $$<HTMLOptionElement>('#ba-gl-account option', box).map((o) => o.value);
  check(!options.includes('gl-fuel'), 'an expense account is not offered');

  // The bank name is required: refused on the screen, nothing sent.
  await setValue($('#ba-gl-account', box), 'gl-2', 'GL Account');
  await click(button('Add Account', box), 'Add Account');
  await until(() => textOf().includes('GL account and bank name are required.'), 'a missing bank name is refused');
  equal(posts(calls).length, 0, 'nothing was sent');

  await setValue($('#ba-bank-name', box), '  Credit Union  ', 'Bank Name');
  await setValue($('#ba-account-number', box), '4321', 'Account Number');
  await click(button('Add Account', box), 'Add Account');
  await until(() => textOf().includes('Bank account added.'), 'the account is added');
  equal(posts(calls).length, 1, 'one save');
  equal(
    JSON.stringify(posts(calls)[0].body),
    JSON.stringify({ accountId: 'gl-2', bankName: 'Credit Union', accountNumber: '4321' }),
    'the account picked, the bank name trimmed and the number',
  );
  await until(() => !addBox(), 'the box closes');
  await until(() => rowOf('Credit Union'), 'the new link is listed');
  check(listLoads() > loadsBefore, 'the list was loaded again');
  await unmount();
});

domTest('Banking: Add Bank Account shows why the server refused and keeps the box open', async () => {
  const calls = stubBanking(() => reply(409, { error: 'Account 1010 Savings is already linked to a bank account.' }));
  await mountBanking();
  await until(() => rowOf('First Bank'), 'the list');
  await click(button(/Add Bank Account/), 'Add Bank Account');
  const box = await until(addBox, 'the Add Bank Account box');
  await setValue($('#ba-gl-account', box), 'gl-2', 'GL Account');
  await setValue($('#ba-bank-name', box), 'Credit Union', 'Bank Name');
  await click(button('Add Account', box), 'Add Account');
  await until(() => textOf().includes('Account 1010 Savings is already linked to a bank account.'), 'the refusal is shown');
  equal(posts(calls).length, 1, 'it was sent once');
  check(addBox(), 'the box stays open to fix it');
  equal($<HTMLInputElement>('#ba-bank-name', addBox()!)?.value, 'Credit Union', 'with what was typed');
  check(!rowOf('Credit Union'), 'nothing new is listed');
  await unmount();
});

void runDomTests();
