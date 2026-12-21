// "Accept selected" on the bank review screen (app/bank-review/page.tsx), in a real browser
// (test/bankReviewRule.dom.test.ts): a ticked line set to Match is matched to the transaction
// already entered, never added a second time; a line the user set to Add themself is added.
import * as React from 'react';
import { domTest, mount, equal, check, until, runDomTests, $$, button, click, focus, press, typeText, stubFetch, fetchLog, reply, textOf, type FetchCall } from './kit';
import { Toaster } from '@/components/ui';
import BankReviewPage from '@/app/bank-review/page';

const ACCOUNTS = [
  { id: 'a-rent', code: '6000', name: 'Rent', type: 'expense', isActive: true },
  { id: 'a-office', code: '6300', name: 'Office Supplies', type: 'expense', isActive: true },
];

const line = (id: string, description: string, amount: string) => ({
  id, date: '2026-11-20T12:00:00.000Z', description, payee: null, amount, matched: false, matchedEntryId: null, excluded: false, suggestedAccountId: null,
});
const LINES = [line('t-check', 'CHECK 1042', '-250.00'), line('t-staples', 'STAPLES 0042 AUSTIN TX', '-18.40')];

const none = { accountId: null, accountName: null, classId: null, payee: null, memo: null, splits: null, confidence: 0, reason: '', source: null, ruleId: null, ruleName: null };
const SUGGESTIONS = [
  // Both rows come pre-filled with an account, as a rule or your history fills them in.
  { ...none, bankTransactionId: 't-check', pattern: 'CHECK', accountId: 'a-rent', accountName: 'Rent', confidence: 80, reason: 'You chose this 3 times', source: 'history' },
  { ...none, bankTransactionId: 't-staples', pattern: 'STAPLES', accountId: 'a-office', accountName: 'Office Supplies', confidence: 80, reason: 'You chose this 3 times', source: 'history' },
];
// The check is already in the books: one high-confidence match.
const MATCHES = {
  't-check': [
    { entryId: 'e-1042', entryNumber: 77, date: '2026-11-19T12:00:00.000Z', description: 'Check 1042 — Landlord', reference: '1042', sourceRef: null, amount: '250.00', dateDiffDays: 1, referenceMatch: true, confidence: 'high', score: 95 },
  ],
};

function stubPage() {
  return stubFetch({
    'GET /api/bank-accounts': [{ id: 'b1', bankName: 'Test Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': LINES,
    'GET /api/bank-transactions/suggestions': { suggestions: SUGGESTIONS, highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: MATCHES },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
    'POST /api/bank-transactions/match': { transaction: { ...LINES[0], matched: true, matchedEntryId: 'e-1042' } },
    'POST /api/bank-transactions/bulk-accept': { accepted: [{ bankTransactionId: 't-staples', entryId: 'e-new' }], failed: [], offers: [] },
  });
}

const rowOf = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;
const tick = (rowText: string) => rowOf(rowText)?.querySelector<HTMLInputElement>('input[type="checkbox"]') ?? null;
const sent = (method: string, path: string) => fetchLog().filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);

async function open() {
  await mount(
    <>
      <BankReviewPage />
      <Toaster />
    </>,
  );
  await until(() => (rowOf('CHECK 1042') && button(/^Match \(1\)$/, rowOf('CHECK 1042')!) ? true : null), 'the lines to review', 5000);
}

domTest('Accept selected matches a line set to Match and adds only the others', async () => {
  stubPage();
  await open();
  await click(tick('CHECK 1042'), 'tick the check');
  await click(tick('STAPLES'), 'tick the Staples line');
  await click(button(/^Accept selected \(2\)$/), 'Accept selected');

  const [match] = await until(() => (sent('POST', '/api/bank-transactions/match').length ? sent('POST', '/api/bank-transactions/match') : null), 'the match');
  equal(JSON.stringify(match), JSON.stringify({ bankTransactionId: 't-check', journalEntryId: 'e-1042' }), 'the check is matched to the one already entered');
  const [bulk] = await until(() => (sent('POST', '/api/bank-transactions/bulk-accept').length ? sent('POST', '/api/bank-transactions/bulk-accept') : null), 'the add');
  const items = bulk.items as Array<Record<string, unknown>>;
  equal(JSON.stringify(items.map((i) => i.bankTransactionId)), JSON.stringify(['t-staples']), 'only the Staples line is added');
  check(!('addAnyway' in items[0]), 'a line nobody set to Add is not forced');
  await until(() => (textOf().includes('matched 1 to transactions already entered') ? true : null), 'the result message', 5000);
});

domTest('a line the user set to Add themself is added, and says so to the server', async () => {
  stubPage();
  await open();
  await click(button(/^Add$/, rowOf('CHECK 1042')!), 'Add on the check line');
  await click(tick('CHECK 1042'), 'tick the check');
  await click(button(/^Accept selected \(1\)$/), 'Accept selected');

  const [bulk] = await until(() => (sent('POST', '/api/bank-transactions/bulk-accept').length ? sent('POST', '/api/bank-transactions/bulk-accept') : null), 'the add');
  const items = bulk.items as Array<Record<string, unknown>>;
  equal(JSON.stringify(items.map((i) => [i.bankTransactionId, i.accountId, i.addAnyway])), JSON.stringify([['t-check', 'a-rent', true]]), 'added to Rent, by choice');
  check(sent('POST', '/api/bank-transactions/match').length === 0, 'nothing is matched');
});

domTest('when the add request fails, the lines that could not be matched are still listed', async () => {
  const calls = stubPage();
  void calls;
  await open();
  // Re-stub: the match is refused and the add request fails outright.
  stubFetch({
    'GET /api/bank-accounts': [{ id: 'b1', bankName: 'Test Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': LINES,
    'GET /api/bank-transactions/suggestions': { suggestions: SUGGESTIONS, highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: MATCHES },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-transactions/match': reply(409, { error: 'That check is already matched to another line.' }),
    'POST /api/bank-transactions/bulk-accept': reply(500, { error: 'The server could not add the lines.' }),
  });
  await click(tick('CHECK 1042'), 'tick the check');
  await click(tick('STAPLES'), 'tick the Staples line');
  await click(button(/^Accept selected \(2\)$/), 'Accept selected');
  await until(() => (sent('POST', '/api/bank-transactions/bulk-accept').length ? true : null), 'the add request');
  await until(() => (textOf().includes('That check is already matched to another line.') ? true : null), 'the refused match is listed', 5000);
});

domTest('Accept all high-confidence leaves out a line whose account was changed on the screen', async () => {
  // Two lines the suggestions are 95% sure of. The server would post each to ITS suggestion.
  const lines = [line('t-staples', 'STAPLES 0042 AUSTIN TX', '-18.40'), line('t-depot', 'OFFICE DEPOT 0091', '-12.00')];
  const sure = (id: string) => ({ ...none, bankTransactionId: id, pattern: id, accountId: 'a-office', accountName: 'Office Supplies', confidence: 95, reason: 'Rule', source: 'rule' });
  stubFetch({
    'GET /api/bank-accounts': [{ id: 'b1', bankName: 'Test Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': lines,
    'GET /api/bank-transactions/suggestions': { suggestions: [sure('t-staples'), sure('t-depot')], highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: {} },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
    'POST /api/bank-transactions/bulk-accept': { accepted: [{ bankTransactionId: 't-depot', entryId: 'e-new' }], failed: [], offers: [] },
  });
  await mount(
    <>
      <BankReviewPage />
      <Toaster />
    </>,
  );
  const all = () => button(/^Accept all high-confidence/);
  await until(() => (rowOf('STAPLES') && all() && textOf(all()).includes('(2)') ? true : null), 'two high-confidence lines', 5000);

  // The person moves the Staples line to Rent.
  const account = rowOf('STAPLES')!.querySelector<HTMLInputElement>('input[aria-label^="Account for"]');
  await focus(account, 'the account on the Staples line');
  account!.select();
  await typeText('Rent');
  await press('Tab');
  await until(() => (account!.value.includes('Rent') ? true : null), 'Rent chosen');

  await click(all(), 'Accept all high-confidence');
  const [bulk] = await until(() => (sent('POST', '/api/bank-transactions/bulk-accept').length ? sent('POST', '/api/bank-transactions/bulk-accept') : null), 'the accept');
  check(!('allHighConfidence' in bulk), 'not the "post every suggestion" request');
  equal(JSON.stringify(bulk.items), JSON.stringify([{ bankTransactionId: 't-depot' }]), 'only the line left as suggested is sent');
  await until(() => (textOf().includes('You changed the account or class on this line') ? true : null), 'the changed line says why it was left', 5000);
});

domTest('switching the bank account while the first one is still loading shows only the second one', async () => {
  // Account b1 answers slowly; the person switches to b2 before it does.
  let releaseB1: (v: unknown) => void = () => {};
  const slow = new Promise((resolve) => (releaseB1 = resolve));
  const b1Lines = [line('t-b1', 'FIRST ACCOUNT LINE', '-10.00')];
  const b2Lines = [line('t-b2', 'SECOND ACCOUNT LINE', '-20.00')];
  stubFetch({
    'GET /api/bank-accounts': [
      { id: 'b1', bankName: 'First Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null },
      { id: 'b2', bankName: 'Second Bank', accountNumber: '2222', glAccountName: 'Savings', glAccountCode: '1010', currency: null },
    ],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': async (call: FetchCall) => {
      const isB2 = call.path.includes('bankAccountId=b2');
      if (!isB2) await slow;
      return isB2 ? b2Lines : b1Lines;
    },
    'GET /api/bank-transactions/suggestions': { suggestions: [], highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: {} },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
  });
  await mount(
    <>
      <BankReviewPage />
      <Toaster />
    </>,
  );
  const picker = await until(() => $$('select').find((el) => textOf(el).includes('Second Bank')) as HTMLSelectElement | undefined ?? null, 'the bank account picker', 5000);
  const option = [...picker.options].find((o) => o.textContent?.includes('Second Bank'))!;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!;
  setter.call(picker, option.value);
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => (rowOf('SECOND ACCOUNT LINE') ? true : null), "the second account's line", 5000);

  // Now the first account's answer arrives, late.
  releaseB1(null);
  await new Promise((r) => setTimeout(r, 300));
  check(!!rowOf('SECOND ACCOUNT LINE'), "the second account's line is still shown");
  check(!rowOf('FIRST ACCOUNT LINE'), "the first account's late answer is not shown");
});

runDomTests();
