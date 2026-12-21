// Gap audit F02-07 / F33-02 / F37-09: Write Checks (app/expenses/page.tsx) had no screen test, so
// three review fixes on it were type-checked only. Driven here in a browser window
// (test/writeChecks.dom.test.ts):
//  - a new check typed and saved from the keyboard is sent, and the cursor goes back to the payee
//    field for the next check (it used to be nowhere after a keyboard save);
//  - Edit in the list and Cancel edit ask before throwing away a check that was typed (C4);
//  - Void says so when a line of the check was already billed to a customer (U3).
import * as React from 'react';
import ExpensesPage from '@/app/expenses/page';
import KeyboardBase from '@/components/KeyboardBase';
import FormShortcuts from '@/components/FormShortcuts';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, focus, mount, press, runDomTests, settle, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

const VENDOR = 'v-1';
const BANK = 'acct-bank';
const FUEL = 'acct-fuel';
const CUST = 'c-1';
const INV = 'inv-1';

const ACCOUNTS = [
  { id: BANK, code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' },
  { id: FUEL, code: '6200', name: 'Fuel', type: 'expense', subtype: 'operating_expenses' },
];

const expense = (id: string, reference: string, total: string) => ({
  id,
  vendorId: VENDOR,
  vendorName: 'Shell Oil',
  otherNameId: null,
  otherName: null,
  payeeName: null,
  date: '2026-11-10T00:00:00.000Z',
  method: 'check',
  reference,
  paymentAccountId: BANK,
  paymentAccountName: 'Checking',
  total,
  memo: null,
  toPrint: false,
  voidedAt: null,
  currency: null,
  exchangeRate: null,
});
const detail = (id: string, reference: string, total: string, billedInvoiceId: string | null) => ({
  ...expense(id, reference, total),
  lines: [
    { accountId: FUEL, itemId: null, quantity: null, unitCost: null, description: 'Diesel', amount: total, classId: null, customerId: billedInvoiceId ? CUST : null, jobId: null, billedInvoiceId },
  ],
});

/** The lists Write Checks reads when it opens. */
function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/expenses': { expenses: [] },
    'GET /api/vendors': [{ id: VENDOR, displayName: 'Shell Oil', isActive: true }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/customers': [{ id: CUST, displayName: 'Acme' }],
    'GET /api/items': { items: [] },
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': { company: {}, my: {} },
    // Smart defaults: the next check number for the bank account; nothing to recall.
    'GET /api/smart-defaults/expenses': { nextCheckNumber: '1005', recallEnabled: false, source: null },
    ...extra,
  };
}

const posts = (calls: FetchCall[]) => calls.filter((c) => c.method === 'POST' && c.path === '/api/expenses');

/** Type into a field as on a keyboard, then Tab out of it (a picker takes the entry then). */
async function typeInto(el: Element | null, text: string, what: string) {
  await focus(el, what);
  await typeText(text);
  await press('Tab');
}

domTest('Write Checks: a check saved from the keyboard is sent and the cursor goes back to the payee', async () => {
  const calls = stubFetch(routes({ 'POST /api/expenses': { id: 'new-check' } }));
  await mount(
    <>
      <KeyboardBase />
      <FormShortcuts />
      <ExpensesPage />
      <Toaster />
    </>,
  );
  await until(() => textOf().includes('No checks or expenses yet'), 'the empty list');
  await typeInto($('#exp-payee'), 'Shell Oil', 'the payee');
  await typeInto($('#exp-account'), '1000', 'the bank account');
  await until(() => $<HTMLInputElement>('#exp-checkno')?.value === '1005', 'the next check number is suggested');
  await typeInto($('[aria-label="Line 1 account"]'), '6200', 'the line account');
  await typeInto($('[aria-label="Line 1 amount"]'), '45', 'the line amount');
  // Enter in the memo records the check, as in QuickBooks.
  await focus($('#exp-memo'), 'the memo');
  await typeText('Fuel run');
  await press('Enter');

  const sent = await until(() => posts(calls)[0], 'the check is saved');
  const b = sent.body as Record<string, unknown>;
  equal(b.vendorId, VENDOR, 'to the payee typed');
  equal(b.paymentAccountId, BANK, 'from the bank account typed');
  equal(b.method, 'check', 'a check');
  equal(b.memo, 'Fuel run', 'with its memo');
  check(!('reference' in b) || b.reference === undefined, 'an untouched suggested number is left to the server');
  const lines = b.lines as Array<Record<string, unknown>>;
  equal(lines.length, 1, 'one line');
  equal(lines[0].accountId, FUEL, 'to the account typed');
  check(Number(lines[0].amount) === 45, `for the amount typed (got ${String(lines[0].amount)})`);

  await until(() => textOf().includes('Check recorded.'), 'the check is recorded');
  // The form is blank again and the cursor is in the payee field, ready for the next check.
  await until(() => document.activeElement?.id === 'exp-payee', `the cursor goes back to the payee (it is on ${document.activeElement?.id || document.activeElement?.tagName})`);
  equal($<HTMLInputElement>('#exp-payee')?.value, '', 'the payee is cleared for the next check');
  equal($<HTMLInputElement>('#exp-memo')?.value, '', 'the memo is cleared');
  await unmount();
});

const discardQuestion = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Discard your changes?')) ?? null;

domTest('Write Checks: Edit in the list and Cancel edit ask before throwing away a typed check', async () => {
  const CHK = 'chk-7';
  const calls = stubFetch(
    routes({
      'GET /api/expenses': { expenses: [expense(CHK, '1007', '80.00')] },
      [`GET /api/expenses/${CHK}`]: detail(CHK, '1007', '80.00', null),
    }),
  );
  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );
  const edit = () => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes('1007'));
    return row ? button(/Edit/, row) : null;
  };
  await until(edit, 'the check in the list');
  const opened = () => calls.filter((c) => c.method === 'GET' && c.path === `/api/expenses/${CHK}`).length;

  // An untouched form: Edit opens the check at once.
  await click(edit(), 'Edit on an untouched form');
  await until(() => textOf().includes('Edit Transaction'), 'the check opens');
  check(!discardQuestion(), 'no question on an untouched form');
  equal($<HTMLInputElement>('#exp-checkno')?.value, '1007', 'the check is in the form');

  // Typed into, then Cancel edit: asked first; Cancel keeps what was typed.
  await focus($('#exp-memo'), 'the memo');
  await typeText('Changed');
  await click(button('Cancel edit'), 'Cancel edit');
  const asked = await until(discardQuestion, 'the discard question for Cancel edit');
  await click(button('Cancel', asked), 'Cancel');
  await until(() => !discardQuestion(), 'the question closes');
  check(textOf().includes('Edit Transaction'), 'still editing the check');
  equal($<HTMLInputElement>('#exp-memo')?.value, 'Changed', 'what was typed is kept');

  // Discard changes: the form goes back to a new, blank check.
  await click(button('Cancel edit'), 'Cancel edit again');
  await click(button('Discard changes', await until(discardQuestion, 'asked again')), 'Discard changes');
  await until(() => textOf().includes('New Transaction'), 'a new check after Discard changes');
  equal($<HTMLInputElement>('#exp-memo')?.value, '', 'the typed memo is gone');

  // A new check typed, then Edit in the list: asked first, nothing opened until the answer.
  const before = opened();
  await focus($('#exp-memo'), 'the memo');
  await typeText('Half typed');
  await click(edit(), 'Edit with a typed check');
  const again = await until(discardQuestion, 'the discard question for Edit');
  equal(opened(), before, 'the saved check is not opened before the answer');
  await click(button('Cancel', again), 'Cancel');
  await until(() => !discardQuestion(), 'the question closes');
  check(textOf().includes('New Transaction'), 'still on the new check');
  equal($<HTMLInputElement>('#exp-memo')?.value, 'Half typed', 'the typed check is kept');
  await unmount();
});

domTest('Write Checks: Void says so when a line was already billed to a customer', async () => {
  const BILLED = 'chk-billed';
  const PLAIN = 'chk-plain';
  const calls = stubFetch(
    routes({
      'GET /api/expenses': { expenses: [expense(BILLED, '2001', '120.00'), expense(PLAIN, '2002', '60.00')] },
      [`GET /api/expenses/${BILLED}`]: detail(BILLED, '2001', '120.00', INV),
      [`GET /api/expenses/${PLAIN}`]: detail(PLAIN, '2002', '60.00', null),
      [`DELETE /api/expenses/${PLAIN}`]: { ok: true },
    }),
  );
  await mount(
    <>
      <ExpensesPage />
      <Toaster />
    </>,
  );
  const voidOf = (ref: string) => {
    const row = $$('table tbody tr').find((r) => textOf(r).includes(ref));
    return row ? button(/Void/, row) : null;
  };
  const question = () => $$('[role="dialog"]').find((d) => textOf(d).includes('Void transaction?')) ?? null;

  await click(await until(() => voidOf('2001'), 'the Void button of check 2001'), 'Void 2001');
  const asked = await until(question, 'the Void question');
  await until(() => textOf(asked).includes('1 line of this transaction was already billed to a customer on an invoice'), 'the billed-line warning');
  check(textOf(asked).includes('Voiding the transaction does not change that invoice'), 'it says the invoice stays');
  await click(button('Cancel', asked), 'Cancel');
  await until(() => !question(), 'the question closes');
  check(!calls.some((c) => c.method === 'DELETE'), 'Cancel voids nothing');

  // A check with nothing billed: the plain question, and Void voids it.
  await click(await until(() => voidOf('2002'), 'the Void button of check 2002'), 'Void 2002');
  const plain = await until(question, 'the Void question again');
  await settle(200);
  check(!textOf(plain).includes('already billed to a customer'), 'no warning for a check with nothing billed');
  await click(button('Void', plain), 'confirm Void');
  await until(() => calls.some((c) => c.method === 'DELETE' && c.path === `/api/expenses/${PLAIN}`), 'the check is voided');
  await unmount();
});

runDomTests();
