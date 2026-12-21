// Gap audit batch B024, driven in a browser window (test/gapfixB024.dom.test.ts):
//  - Banking (app/banking/page.tsx): each bank account shows its balance and opens its register;
//    Unlink asks first and removes the link, and a refusal is shown (F38-09, F38-08); the Add Bank
//    Account box shows each account's type (F38-08); lines the import refused are listed with
//    the reason (F38-05); the rules card edits a rule in the full rule editor, deletes one after
//    asking, and links to Bank Rules (F38-10).
//  - Screens changed in the review with no screen test (F23-05): Pay Liabilities asks "Record
//    this payment anyway?" when a payment is more than is owed (lump sum and by item), and Write
//    Checks memorizes the check with its item line and the line's job.
import * as React from 'react';
import BankingPage from '@/app/banking/page';
import PayLiabilitiesPage from '@/app/pay-liabilities/page';
import ExpensesPage from '@/app/expenses/page';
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

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;

/** Answer window.confirm with `answer` (recording each question) until the returned function runs. */
function answerConfirm(answer: () => boolean): { asked: string[]; restore: () => void } {
  const real = window.confirm;
  const asked: string[] = [];
  window.confirm = (message?: string) => {
    asked.push(String(message ?? ''));
    return answer();
  };
  return { asked, restore: () => (window.confirm = real) };
}

// ---------------------------------------------------------------------------
// Banking
// ---------------------------------------------------------------------------

const BA = 'ba-1';
const BA2 = 'ba-2';
const bankAccount = (over: Record<string, unknown> = {}) => ({
  id: BA,
  accountId: 'gl-1',
  bankName: 'First Bank',
  accountNumber: '123456789',
  glAccountName: 'Checking',
  glAccountCode: '1000',
  lastReconciledDate: null,
  lastReconciledBalance: null,
  balance: '1234.50',
  ...over,
});
const card = bankAccount({
  id: BA2,
  accountId: 'gl-2',
  bankName: 'Card Co',
  accountNumber: '4444',
  glAccountName: 'Credit Card',
  glAccountCode: '2100',
  // A role without View Balance: the server blanks the balances and says so.
  balance: null,
  balanceHidden: true,
});
const ACCOUNTS = [
  { id: 'gl-1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: 'gl-2', code: '2100', name: 'Credit Card', type: 'liability', subtype: 'credit_card' },
  { id: 'gl-fuel', code: '6200', name: 'Fuel', type: 'expense', subtype: 'operating_expenses' },
];
const RULE = {
  id: 'r-1',
  name: 'Fuel',
  matchField: 'description',
  matchOperator: 'contains',
  matchValue: 'SHELL',
  moreConditions: null,
  conditionJoin: 'all',
  bankAccountId: null,
  direction: 'any',
  amountMin: null,
  amountMax: null,
  setAccountId: 'gl-fuel',
  setClassId: null,
  setPayee: null,
  setMemo: null,
  splits: null,
  mode: 'suggest',
  enabled: true,
  learned: false,
  priority: 0,
  appliedCount: 0,
  lastAppliedAt: null,
  updatedAt: '2026-12-01T10:00:00.000Z',
  isActive: true,
};

function bankingRoutes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/bank-accounts': [bankAccount()],
    'GET /api/rules': [],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/currencies': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': [],
    ...extra,
  };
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

domTest('Banking: each account shows its balance and opens its register; Unlink asks, unlinks, or says why not', async () => {
  let list = [bankAccount(), card];
  const calls = stubFetch(
    bankingRoutes({
      'GET /api/bank-accounts': () => list,
      [`DELETE /api/bank-accounts/${BA}`]: () => {
        list = list.filter((b) => b.id !== BA);
        return { id: BA, deleted: true };
      },
      [`DELETE /api/bank-accounts/${BA2}`]: reply(409, {
        error: '"Card Co" cannot be unlinked: it has 3 imported bank lines. Imported lines and reconciliations stay with the bank account they belong to, so it stays linked.',
        code: 'CONFLICT',
        details: { bankTransactions: 3 },
      }),
    }),
  );
  await mountBanking();
  const first = await until(() => rowOf('First Bank'), 'the First Bank row');
  check(textOf(first).includes('1,234.50'), `the balance of the account is shown (row: ${textOf(first)})`);
  const reg = $<HTMLAnchorElement>('a[href="/registers/gl-1"]', first);
  check(reg && textOf(reg).includes('Checking'), 'the GL account opens its register');
  check(textOf(rowOf('Card Co')).includes('Hidden'), 'a balance the role may not see says Hidden');

  // Unlink asks first; Cancel unlinks nothing.
  const deletes = () => calls.filter((c) => c.method === 'DELETE');
  await click($('[aria-label="Unlink First Bank"]'), 'Unlink First Bank');
  const asked = await until(() => dialogWith('Unlink bank account?'), 'the question');
  check(textOf(asked).includes('1000 Checking stays in the chart of accounts with all its transactions'), 'it says the chart account stays');
  await click(button('Cancel', asked), 'Cancel');
  await until(() => !dialogWith('Unlink bank account?'), 'the question closes');
  equal(deletes().length, 0, 'Cancel unlinks nothing');

  // Unlink: the link goes and the list is read again.
  await click($('[aria-label="Unlink First Bank"]'), 'Unlink First Bank again');
  await click(button('Unlink', await until(() => dialogWith('Unlink bank account?'), 'asked again')), 'confirm Unlink');
  await until(() => deletes().some((c) => c.path === `/api/bank-accounts/${BA}`), 'the link is removed');
  await until(() => textOf().includes('First Bank is unlinked.'), 'it says so');
  await until(() => !rowOf('First Bank'), 'the account leaves the list');

  // A link the server keeps: its reason is shown and the row stays.
  await click($('[aria-label="Unlink Card Co"]'), 'Unlink Card Co');
  await click(button('Unlink', await until(() => dialogWith('Unlink bank account?'), 'the question for Card Co')), 'confirm Unlink');
  await until(() => textOf().includes('"Card Co" cannot be unlinked: it has 3 imported bank lines.'), 'the reason it stays');
  await until(() => !dialogWith('Unlink bank account?'), 'the question closes');
  check(rowOf('Card Co'), 'Card Co is still listed');
  await unmount();
});

domTest('Banking: the Add Bank Account box shows each account with its type', async () => {
  stubFetch(bankingRoutes());
  await mountBanking();
  await until(() => rowOf('First Bank'), 'the list');
  await click(button(/Add Bank Account/), 'Add Bank Account');
  await until(() => dialogWith('Add Bank Account'), 'the box');
  const options = $$<HTMLOptionElement>('#ba-gl-account option').map((o) => textOf(o));
  check(options.includes('1000 — Checking (Bank)'), `a checking account is a Bank account (${options.join(' | ')})`);
  check(options.includes('2100 — Credit Card (Credit Card)'), 'a card is a Credit Card account');
  await unmount();
});

const OFX = `OFXHEADER:100
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-42.10<FITID>A1<NAME>SHELL OIL</STMTTRN>
<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261106<TRNAMT>99999999999999.00<FITID>A2<NAME>DEPOSIT</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

domTest('Banking: lines the import refused are listed with the reason', async () => {
  const reason = 'That amount is too large: the result would exceed the largest amount the ledger can hold (9,999,999,999,999.99).';
  stubFetch(
    bankingRoutes({
      'POST /api/import': {
        fileImportId: 'fi-1',
        imported: 1,
        skippedDupes: 0,
        parsed: 2,
        errors: 1,
        errorRows: [{ line: 2, date: '2026-11-06', description: 'DEPOSIT', amount: '99999999999999.00', error: reason }],
      },
    }),
  );
  await mountBanking();
  await until(() => $<HTMLSelectElement>('#import-bank-account')?.value === BA, 'the account is picked for the import');
  const content = $<HTMLTextAreaElement>('#import-content');
  check(content, 'the file content box');
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(content, OFX);
  content.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
  await click(button('Import'), 'Import');
  await until(() => textOf().includes('1 not imported (listed below)'), 'the message says some lines were not imported');
  const list = await until(() => $('[aria-label="Lines not imported"]'), 'the list of refused lines');
  check(textOf(list).includes('1 line was not imported.'), 'how many');
  const row = $$('tbody tr', list)[0];
  check(row, 'the refused line');
  const cells = $$('td', row).map((td) => textOf(td));
  equal(cells[0], '2', 'its place in the file');
  equal(cells[2], 'DEPOSIT', 'its description');
  equal(cells[3], '99999999999999.00', 'its amount as read');
  equal(cells[4], reason, 'the reason');
  await unmount();
});

domTest('Banking: a rule on the card is edited in the rule editor, deleted after asking, and Bank Rules is linked', async () => {
  let rules = [RULE];
  const calls = stubFetch(
    bankingRoutes({
      'GET /api/rules': () => rules,
      'GET /api/classes': [{ id: 'cl-1', name: 'Field' }],
      [`PUT /api/bank-rules/${RULE.id}`]: (call: FetchCall) => {
        const b = call.body as Record<string, unknown>;
        rules = [{ ...RULE, name: String(b.name), updatedAt: '2026-12-02T10:00:00.000Z' }];
        return rules[0];
      },
      [`DELETE /api/bank-rules/${RULE.id}`]: () => {
        rules = [];
        return { ok: true };
      },
    }),
  );
  await mountBanking();
  const row = await until(() => rowOf('SHELL'), 'the rule on the card');
  check(textOf(row).includes('6200') && textOf(row).includes('Fuel'), 'with its account');
  const manage = $<HTMLAnchorElement>('a[href="/bank-rules"]');
  check(manage && textOf(manage).includes('Manage all in Bank Rules'), 'a link to Bank Rules');

  // Edit: the full rule editor opens with the rule; Save sends it to Bank Rules' route.
  await click($('[aria-label="Edit rule Fuel"]'), 'Edit rule Fuel');
  const editor = await until(() => dialogWith('Edit bank rule'), 'the rule editor');
  equal($<HTMLInputElement>('#rule-name', editor)?.value, 'Fuel', 'the rule name');
  await until(() => calls.some((c) => c.method === 'GET' && c.path === '/api/classes'), 'the classes are read for the editor');
  await setValue($<HTMLInputElement>('#rule-name', editor), 'Fuel and gas', 'the rule name');
  const readsBefore = calls.filter((c) => c.method === 'GET' && c.path === '/api/rules').length;
  await click(button('Save rule', editor), 'Save rule');
  const put = await until(() => calls.find((c) => c.method === 'PUT' && c.path === `/api/bank-rules/${RULE.id}`), 'the rule is saved');
  const b = put.body as Record<string, unknown>;
  equal(b.name, 'Fuel and gas', 'the new name');
  equal(b.matchValue, 'SHELL', 'the condition kept');
  equal(b.setAccountId, 'gl-fuel', 'the account kept');
  equal(b.expectedUpdatedAt, RULE.updatedAt, 'checked against the version shown');
  await until(() => !dialogWith('Edit bank rule'), 'the editor closes');
  await until(() => calls.filter((c) => c.method === 'GET' && c.path === '/api/rules').length > readsBefore, 'the card reads the rules again');
  await until(() => textOf(rowOf('SHELL')).includes('Fuel and gas'), 'the card shows the new name');

  // Delete asks first, then deletes as Bank Rules does.
  await click($('[aria-label="Delete rule Fuel and gas"]'), 'Delete rule');
  const asked = await until(() => dialogWith('Delete rule?'), 'the question');
  check(textOf(asked).includes('"Fuel and gas" will no longer be used.'), 'it names the rule');
  await click(button('Delete rule', asked), 'confirm Delete rule');
  await until(() => calls.some((c) => c.method === 'DELETE' && c.path === `/api/bank-rules/${RULE.id}`), 'the rule is deleted');
  await until(() => textOf().includes('No rules yet'), 'the card is empty');
  await unmount();
});

// ---------------------------------------------------------------------------
// Pay Liabilities: the overpayment question (liabilityPayments.ts assertNotOverpaying)
// ---------------------------------------------------------------------------

const OVERPAID = 'This payment of 600.00 is more than the 500.00 Payroll Liabilities shows owed. It may already be paid.';

function liabilityRoutes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/pay-liabilities': { payrollLiabilitiesDue: '500.00' },
    'GET /api/accounts': [{ id: 'a1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/pay-liabilities/by-item': {
      asOf: '2026-12-20',
      items: [{ name: 'Federal Withholding', kind: 'tax', accrued: '100.00', paid: '0.00', balance: '100.00' }],
      totalAccrued: '100.00',
      totalPaid: '0.00',
      balance: '100.00',
    },
    'GET /api/pay-liabilities/checks': { items: [] },
    ...extra,
  };
}
/** Refused as more than is owed unless allowOverpayment is true. */
const overpayOr = (ok: unknown) => (call: FetchCall) =>
  (call.body as { allowOverpayment?: boolean }).allowOverpayment === true
    ? ok
    : reply(409, { error: OVERPAID, code: 'CONFLICT', details: { overpayment: { owed: '500.00', paying: '600.00' } } });

domTest('Pay Liabilities: a payment larger than what is owed asks "Record this payment anyway?"', async () => {
  let answer = false;
  const confirm = answerConfirm(() => answer);
  try {
    const calls = stubFetch(liabilityRoutes({ 'POST /api/pay-liabilities': overpayOr({ id: 'p-1' }) }));
    await mount(
      <>
        <Toaster />
        <PayLiabilitiesPage />
      </>,
    );
    await click(await until(() => button('Pay Now'), 'the lump-sum Pay Now button'), 'Pay Now');
    await until(() => dialogWith('Record Payment'), 'the payment window');
    await setValue($<HTMLInputElement>('#amount'), '600', 'the amount');
    await setValue($<HTMLSelectElement>('#payAccount'), 'a1', 'the bank account');
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/pay-liabilities');

    // Asked; "Cancel" records nothing and keeps the window.
    await click(button('Record Payment'), 'Record Payment');
    await until(() => confirm.asked.length === 1, 'the question');
    check(confirm.asked[0].startsWith(OVERPAID) && confirm.asked[0].endsWith('Record this payment anyway?'), `the server's reason and the question (${confirm.asked[0]})`);
    await settle(100);
    equal(posts().length, 1, 'not sent again after Cancel');
    equal((posts()[0].body as Record<string, unknown>).allowOverpayment, false, 'the first try does not allow an overpayment');
    check(dialogWith('Record Payment'), 'the window stays open');

    // Asked again; OK sends it again allowing the overpayment.
    answer = true;
    await click(button('Record Payment'), 'Record Payment again');
    await until(() => posts().length === 3, 'sent again after OK');
    const last = posts()[2].body as Record<string, unknown>;
    equal(last.allowOverpayment, true, 'allowing the overpayment');
    equal(last.amount, '600.00', 'for the amount typed');
    await until(() => textOf().includes('Payroll liability payment recorded.'), 'recorded');
  } finally {
    confirm.restore();
  }
  await unmount();
});

domTest('Pay Liabilities by item: the same question, and the items are sent again as they were', async () => {
  const confirm = answerConfirm(() => true);
  try {
    const calls = stubFetch(liabilityRoutes({ 'POST /api/pay-liabilities/by-item': overpayOr({ id: 'p-2' }) }));
    await mount(
      <>
        <Toaster />
        <PayLiabilitiesPage />
      </>,
    );
    const tick = await until(() => $<HTMLInputElement>('[aria-label="Pay Federal Withholding (Withheld Tax)"]'), 'the item to pay');
    await click(tick, 'tick Federal Withholding');
    await setValue($<HTMLSelectElement>('#itemPayAccount'), 'a1', 'the bank account');
    await click(await until(() => button(/^Pay Selected/), 'Pay Selected'), 'Pay Selected');
    const posts = () => calls.filter((c) => c.method === 'POST' && c.path === '/api/pay-liabilities/by-item');
    await until(() => posts().length === 2, 'asked, then sent again');
    equal(confirm.asked.length, 1, 'asked once');
    const [first, second] = posts().map((c) => c.body as { allowOverpayment: boolean; items: unknown[] });
    equal(first.allowOverpayment, false, 'the first try does not allow it');
    equal(second.allowOverpayment, true, 'the second does');
    equal(JSON.stringify(second.items), JSON.stringify([{ name: 'Federal Withholding', kind: 'tax', amount: '100.00' }]), 'the same items');
    await until(() => textOf().includes('Payroll liability payment recorded.'), 'recorded');
  } finally {
    confirm.restore();
  }
  await unmount();
});

// ---------------------------------------------------------------------------
// Write Checks: Memorize (review item C3: the template is the Save body less one check's things)
// ---------------------------------------------------------------------------

domTest('Write Checks: Memorize keeps the item line and the line’s job, and leaves the check number out', async () => {
  const CHK = 'chk-m';
  const check1 = {
    id: CHK,
    vendorId: 'v-1',
    vendorName: 'Shell Oil',
    otherNameId: null,
    otherName: null,
    payeeName: null,
    date: '2026-11-10T00:00:00.000Z',
    method: 'check',
    reference: '3001',
    paymentAccountId: 'acct-bank',
    paymentAccountName: 'Checking',
    total: '82.50',
    memo: 'Truck',
    toPrint: false,
    voidedAt: null,
    currency: null,
    exchangeRate: null,
  };
  const calls = stubFetch({
    'GET /api/expenses': { expenses: [check1] },
    [`GET /api/expenses/${CHK}`]: {
      ...check1,
      lines: [
        { accountId: 'acct-fuel', itemId: null, quantity: null, unitCost: null, description: 'Diesel', amount: '45.00', classId: null, customerId: 'c-1', jobId: 'job-1', billedInvoiceId: null },
        { accountId: 'acct-parts', itemId: 'item-1', quantity: '3', unitCost: '12.50', description: 'Oil filter', amount: '37.50', classId: null, customerId: null, jobId: null, billedInvoiceId: null },
      ],
    },
    'GET /api/vendors': [{ id: 'v-1', displayName: 'Shell Oil', isActive: true }],
    'GET /api/accounts': [
      { id: 'acct-bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
      { id: 'acct-fuel', code: '6200', name: 'Fuel', type: 'expense', subtype: 'operating_expenses' },
      { id: 'acct-parts', code: '6300', name: 'Parts', type: 'expense', subtype: 'operating_expenses' },
    ],
    'GET /api/classes': [],
    'GET /api/customers': [{ id: 'c-1', displayName: 'Acme' }],
    'GET /api/items': { items: [{ id: 'item-1', name: 'Oil filter', type: 'non_inventory', purchaseCost: '12.50' }] },
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/smart-defaults/expenses': { nextCheckNumber: '3002', recallEnabled: false, source: null },
    'POST /api/recurring': { id: 'mem-1' },
  });
  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );
  const edit = await until(() => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes('3001'));
    return row ? button(/Edit/, row) : null;
  }, 'the check in the list');
  await click(edit, 'Edit');
  await until(() => $<HTMLInputElement>('#exp-checkno')?.value === '3001', 'the check is in the form');
  await until(() => $('[aria-label="Line 2 item"]'), 'the item line');

  await click(button(/Memorize/), 'Memorize');
  const box = await until(() => dialogWith('Memorize Transaction'), 'the Memorize window');
  equal($<HTMLInputElement>('#mem-name', box)?.value, 'Shell Oil', 'named after the payee');
  await click(button('Memorize', box), 'Memorize in the window');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/recurring'), 'the memorized transaction is saved');
  const body = sent.body as { docType: string; template: Record<string, unknown> };
  equal(body.docType, 'check', 'as a check');
  const t = body.template;
  equal(t.vendorId, 'v-1', 'the payee');
  equal(t.paymentAccountId, 'acct-bank', 'the bank account');
  equal(t.memo, 'Truck', 'the memo');
  check(!('reference' in t), `the check number is left out (each check gets its own): ${JSON.stringify(t)}`);
  const lines = t.lines as Array<Record<string, unknown>>;
  equal(lines.length, 2, 'both lines');
  equal(lines[0].accountId, 'acct-fuel', 'the expense line');
  equal(lines[0].jobId, 'job-1', 'with its job');
  equal(lines[0].customerId, 'c-1', 'and its customer');
  equal(lines[1].itemId, 'item-1', 'the item line');
  equal(String(lines[1].quantity), '3', 'with its quantity');
  equal(String(lines[1].amount), '37.50', 'and its amount');
  await until(() => textOf().includes('Memorized "Shell Oil".'), 'memorized');
  await unmount();
});

void runDomTests();
