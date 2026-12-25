// "Create rule" / "Edit rule" on the bank review screen (app/bank-review/page.tsx), in a real
// browser (test/bankReviewRule.dom.test.ts): a line no rule covers opens a new rule filled in from
// the line, with its text ready to be shortened; a line a rule covers opens that rule; saving
// refreshes the suggestions on the lines still waiting.
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, button, click, focus, settle, stubFetch, fetchLog, reply, textOf, type FetchCall } from './kit';
import { Toaster } from '@/components/ui';
import BankReviewPage from '@/app/bank-review/page';

const ACCOUNTS = [
  { id: 'a-fuel', code: '6100', name: 'Fuel', type: 'expense', isActive: true },
  { id: 'a-office', code: '6300', name: 'Office Supplies', type: 'expense', isActive: true },
];

const line = (id: string, description: string, amount: string) => ({
  id, date: '2026-11-20T12:00:00.000Z', description, payee: null, amount, matched: false, matchedEntryId: null, excluded: false, suggestedAccountId: null,
});
const LINES = [
  line('t-amazon', 'AMAZON MKTPL*2K4AB1 SEATTLE WA', '-25.00'),
  line('t-staples', 'STAPLES 0042 AUSTIN TX', '-18.40'),
  line('t-shell', 'SHELL OIL 57444 HOUSTON', '-40.00'),
  line('t-refund', 'ACME REFUND 8812', '12.00'),
];

const none = { accountId: null, accountName: null, classId: null, payee: null, memo: null, splits: null, confidence: 0, reason: '', source: null, ruleId: null, ruleName: null };
const SUGGESTIONS = [
  { ...none, bankTransactionId: 't-amazon', pattern: 'AMAZON MKTPL' },
  // Your history: the row comes pre-filled with Office Supplies, no rule yet.
  { ...none, bankTransactionId: 't-staples', pattern: 'STAPLES', accountId: 'a-office', accountName: 'Office Supplies', confidence: 80, reason: 'You chose this 3 times', source: 'history' },
  { ...none, bankTransactionId: 't-shell', pattern: 'SHELL OIL', accountId: 'a-fuel', accountName: 'Fuel', confidence: 98, reason: 'Matched rule "Shell"', source: 'rule', ruleId: 'r-shell', ruleName: 'Shell' },
  { ...none, bankTransactionId: 't-refund', pattern: 'ACME REFUND' },
];

const SHELL_RULE = {
  id: 'r-shell', name: 'Shell', matchField: 'any', matchOperator: 'contains', matchValue: 'SHELL OIL', moreConditions: null, conditionJoin: 'all',
  bankAccountId: null, direction: 'out', amountMin: null, amountMax: null, setAccountId: 'a-fuel', setClassId: null, setPayee: null, setMemo: null,
  splits: null, mode: 'suggest', enabled: true, learned: true, priority: 1, appliedCount: 4, lastAppliedAt: null, updatedAt: '2026-12-01T10:00:00.000Z',
};

function stubPage(extra: Record<string, unknown> = {}) {
  return stubFetch({
    'GET /api/bank-accounts': [{ id: 'b1', bankName: 'Test Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null }],
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': LINES,
    'GET /api/bank-transactions/suggestions': { suggestions: SUGGESTIONS, highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: {} },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
    ...extra,
  });
}

async function open() {
  await mount(
    <>
      <BankReviewPage />
      <Toaster />
    </>,
  );
  await until(() => (textOf().includes('AMAZON MKTPL*2K4AB1') && rowButton('AMAZON', /^(Create|Edit) rule$/) ? true : null), 'the lines to review', 5000);
}

const rowOf = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;
const rowButton = (rowText: string, label: string | RegExp) => {
  const row = rowOf(rowText);
  return row ? button(label, row) : null;
};
const dialog = () => $$('[role="dialog"]').find((d) => /bank rule/.test(textOf(d))) ?? null;
const value = (selector: string) => $<HTMLInputElement | HTMLSelectElement>(selector)?.value;
const sent = (method: string, path: string) => fetchLog().filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);
const suggestionLoads = () => fetchLog().filter((c) => c.method === 'GET' && c.path.startsWith('/api/bank-transactions/suggestions')).length;

async function choose(sel: HTMLSelectElement | null, v: string, what: string) {
  check(sel, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(sel, v);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

domTest('a line no rule covers offers "Create rule"; a line a rule fills in offers "Edit rule"', async () => {
  stubPage();
  await open();
  check(rowButton('AMAZON', 'Create rule'), 'Create rule on the Amazon line');
  check(rowButton('STAPLES', 'Create rule'), 'Create rule on the Staples line (history, no rule)');
  check(rowButton('SHELL OIL', 'Edit rule'), 'Edit rule on the Shell line');
  check(!rowButton('SHELL OIL', 'Create rule'), 'no Create rule where a rule already fills the line in');
});

domTest('Create rule opens a new rule filled in from the line; the shortened text is what gets saved', async () => {
  stubPage({ 'POST /api/bank-rules': (call: FetchCall) => reply(201, { ...SHELL_RULE, id: 'r-new', ...(call.body as object) }) });
  await open();
  await click(rowButton('AMAZON', 'Create rule'), 'Create rule');
  await until(dialog, 'the rule editor');
  check(textOf(dialog()).includes('New bank rule'), 'a new rule');
  check(textOf(dialog()).includes('Shorten the text to the part of the bank line that is always there'), 'says what to do with the text');
  equal(value('#rule-name'), 'AMAZON MKTPL', 'the name');
  equal(value('#rule-field'), 'any', 'looks at description or payee');
  equal(value('#rule-op'), 'contains', 'contains');
  equal(value('#rule-value'), 'AMAZON MKTPL', "the line's text without the store number and city");
  equal(value('#rule-direction'), 'out', 'money out, as the line is');
  equal(value('#rule-account'), '', 'no account picked on the row yet');

  // Shorten "AMAZON MKTPL" to "AMAZON".
  const text = $<HTMLInputElement>('#rule-value');
  await focus(text, 'the text field');
  text!.select();
  await typeText('AMAZON');
  equal(value('#rule-value'), 'AMAZON', 'the shortened text');
  equal(value('#rule-name'), 'AMAZON', 'the name, still the same as the text, is shortened with it');
  await focus($('#rule-account'), 'the account');
  await typeText('6300');
  await press('Tab');
  const loads = suggestionLoads();
  await click(button('Save rule', dialog()!), 'Save rule');

  const [body] = await until(() => (sent('POST', '/api/bank-rules').length ? sent('POST', '/api/bank-rules') : null), 'the save');
  equal(JSON.stringify([body.name, body.matchField, body.matchOperator, body.matchValue, body.moreConditions]), JSON.stringify(['AMAZON', 'any', 'contains', 'AMAZON', null]), 'the rule');
  equal(JSON.stringify([body.direction, body.setAccountId, body.mode, body.bankAccountId]), JSON.stringify(['out', 'a-office', 'suggest', null]), 'money out, to the account, suggest only, any bank account');
  await until(() => (!dialog() ? true : null), 'the editor to close');
  await until(() => (suggestionLoads() > loads ? true : null), 'the suggestions to refresh', 5000);
  check(sent('POST', '/api/bank-transactions/categorize').length === 0, 'making a rule adds no line to the books');
});

domTest('the account picked on the row and money in carry into the new rule', async () => {
  stubPage();
  await open();
  await click(rowButton('STAPLES', 'Create rule'), 'Create rule on the Staples line');
  await until(dialog, 'the rule editor');
  equal(value('#rule-value'), 'STAPLES', 'the text');
  check(value('#rule-account')?.includes('Office Supplies'), 'the account the row is filled in with');
  await click(button('Cancel', dialog()!), 'Cancel');
  await until(() => (!dialog() ? true : null), 'the editor to close');

  await click(rowButton('ACME REFUND', 'Create rule'), 'Create rule on the refund line');
  await until(dialog, 'the rule editor');
  equal(value('#rule-direction'), 'in', 'money in, as the line is');
  equal(value('#rule-value'), 'ACME REFUND', 'the text');
  // A name typed by hand stays when the text is changed afterwards.
  const name = $<HTMLInputElement>('#rule-name');
  await focus(name, 'the name field');
  name!.select();
  await typeText('Refunds');
  const text = $<HTMLInputElement>('#rule-value');
  await focus(text, 'the text field');
  text!.select();
  await typeText('ACME');
  equal(value('#rule-name'), 'Refunds', 'my own name is kept');
  equal(value('#rule-value'), 'ACME', 'the text');
  check(sent('POST', '/api/bank-rules').length === 0, 'nothing saved by opening or cancelling');
});

domTest('Edit rule opens the rule that fills the line in and saves it as an edit', async () => {
  stubPage({
    'GET /api/bank-rules/r-shell': SHELL_RULE,
    'PUT /api/bank-rules/r-shell': (call: FetchCall) => ({ ...SHELL_RULE, ...(call.body as object) }),
  });
  await open();
  await click(rowButton('SHELL OIL', 'Edit rule'), 'Edit rule');
  await until(dialog, 'the rule editor');
  check(textOf(dialog()).includes('Edit bank rule'), 'an edit, not a new rule');
  equal(value('#rule-name'), 'Shell', 'the rule name');
  equal(value('#rule-value'), 'SHELL OIL', "the rule's text");
  check(value('#rule-account')?.includes('Fuel'), "the rule's account");

  await click(button('Add condition', dialog()!), 'Add condition');
  await until(() => $('#rule-value-2'), 'the second condition');
  await choose($<HTMLSelectElement>('#rule-join'), 'any', 'the join');
  await focus($('#rule-value-2'), 'the second text field');
  await typeText('CHEVRON');
  await click(button('Save rule', dialog()!), 'Save rule');
  const [body] = await until(() => (sent('PUT', '/api/bank-rules/r-shell').length ? sent('PUT', '/api/bank-rules/r-shell') : null), 'the save');
  equal(JSON.stringify(body.moreConditions), JSON.stringify([{ field: 'any', operator: 'contains', value: 'CHEVRON' }]), 'the added condition');
  equal(body.conditionJoin, 'any', 'the join');
  equal(body.name, 'Shell', "an existing rule's name is never changed for you");
  equal(body.expectedUpdatedAt, SHELL_RULE.updatedAt, 'record locking');
  check(sent('POST', '/api/bank-rules').length === 0, 'no second rule is made');
});

domTest('a rule that cannot be opened says so and leaves the screen as it was', async () => {
  stubPage({ 'GET /api/bank-rules/r-shell': reply(404, { error: 'Rule not found', code: 'NOT_FOUND' }) });
  await open();
  await click(rowButton('SHELL OIL', 'Edit rule'), 'Edit rule');
  await until(() => (textOf().includes('Rule not found') ? true : null), 'the message', 5000);
  check(!dialog(), 'no editor opens');
});

runDomTests();
