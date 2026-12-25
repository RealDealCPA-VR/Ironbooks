// The Bank rules page (app/bank-rules/page.tsx) in a real browser (test/bankRules.dom.test.ts):
// a rule with several text conditions is built, shown and edited in the editor, and the rules go
// out to a spreadsheet and come back through Export and Import, which shows what every row will
// do before anything is saved.
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, button, click, focus, settle, stubFetch, fetchLog, reply, textOf, type FetchCall } from './kit';
import { Toaster } from '@/components/ui';
import BankRulesPage from '@/app/bank-rules/page';

const ACCOUNTS = [
  { id: 'a-fuel', code: '6100', name: 'Fuel', type: 'expense', isActive: true },
  { id: 'a-office', code: '6300', name: 'Office Supplies', type: 'expense', isActive: true },
];

const baseRule = {
  matchField: 'any',
  matchOperator: 'contains',
  moreConditions: null,
  conditionJoin: 'all',
  bankAccountId: null,
  direction: 'any',
  amountMin: null,
  amountMax: null,
  setClassId: null,
  setPayee: null,
  setMemo: null,
  splits: null,
  mode: 'suggest',
  enabled: true,
  learned: false,
  appliedCount: 0,
  lastAppliedAt: null,
  updatedAt: '2026-12-01T10:00:00.000Z',
};

const RULES = [
  {
    ...baseRule,
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Fuel stations',
    matchValue: 'SHELL',
    moreConditions: [{ field: 'description', operator: 'contains', value: 'CHEVRON' }],
    conditionJoin: 'any',
    setAccountId: 'a-fuel',
    priority: 2,
  },
  {
    ...baseRule,
    id: '22222222-2222-4222-8222-222222222222',
    name: 'Amazon, not Prime',
    matchValue: 'AMAZON',
    moreConditions: [{ field: 'any', operator: 'not_contains', value: 'PRIME' }],
    setAccountId: 'a-office',
    priority: 1,
  },
];

function stubPage(extra: Record<string, unknown> = {}) {
  return stubFetch({
    'GET /api/bank-rules': { rules: RULES },
    'GET /api/bank-rules/offers': { offers: [] },
    'GET /api/accounts': ACCOUNTS,
    'GET /api/classes': [],
    'GET /api/bank-accounts': [],
    'GET /api/preferences': { company: {}, my: {} },
    ...extra,
  });
}

async function open() {
  await mount(
    <>
      <BankRulesPage />
      <Toaster />
    </>,
  );
  await until(() => textOf().includes('Your rules (2)'), 'the rules list');
}

async function choose(sel: HTMLSelectElement | null, value: string, what: string) {
  check(sel, `missing ${what}`);
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(sel, value);
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

async function type(selector: string, text: string) {
  await focus($(selector), selector);
  await typeText(text);
}

const dialog = () => $('[role="dialog"]');
const sent = (method: string, path: string) => fetchLog().filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);
const value = (selector: string) => $<HTMLInputElement | HTMLSelectElement>(selector)?.value;

domTest('the list reads a rule with several conditions as one sentence', async () => {
  stubPage();
  await open();
  const page = textOf();
  check(page.includes('Description or payee contains “SHELL” or Bank description contains “CHEVRON”'), `"any" joins with "or": ${page}`);
  check(page.includes('Description or payee contains “AMAZON” and Description or payee doesn’t contain “PRIME”'), `"all" joins with "and": ${page}`);
});

domTest('New rule: a second condition with "doesn’t contain" is saved with the rule', async () => {
  stubPage({ 'POST /api/bank-rules': (call: FetchCall) => reply(201, { ...baseRule, id: 'new', priority: 3, ...(call.body as object) }) });
  await open();
  await click(button('New rule'), 'New rule');
  await until(dialog, 'the rule editor');

  // One condition to start with: nothing to combine yet, and it cannot be removed.
  equal($$('[aria-label="Text conditions"] input').length, 1, 'one condition row');
  check(!$('#rule-join'), 'no all/any choice with one condition');
  equal($<HTMLButtonElement>('[aria-label="Remove condition 1"]')?.disabled, true, 'the only condition cannot be removed');
  equal(
    $$<HTMLOptionElement>('#rule-op option').map((o) => o.textContent).join('|'),
    'contains|doesn’t contain|starts with|ends with|is exactly|matches pattern',
    'the conditions on offer',
  );

  await type('#rule-name', 'Amazon');
  await type('#rule-value', 'AMAZON');
  await click(button('Add condition'), 'Add condition');
  await until(() => $('#rule-value-2'), 'the second condition row');
  equal(value('#rule-join'), 'all', 'several conditions start as "all of these"');
  await choose($<HTMLSelectElement>('#rule-op-2'), 'not_contains', 'the second condition');
  await type('#rule-value-2', 'PRIME');
  // A row left empty is not sent.
  await click(button('Add condition'), 'Add condition');
  await until(() => $('#rule-value-3'), 'the third condition row');
  await focus($('#rule-account'), 'the account');
  await typeText('6300');
  await press('Tab');
  await click(button('Save rule'), 'Save rule');

  const [body] = await until(() => (sent('POST', '/api/bank-rules').length ? sent('POST', '/api/bank-rules') : null), 'the save');
  equal(JSON.stringify([body.matchField, body.matchOperator, body.matchValue]), JSON.stringify(['any', 'contains', 'AMAZON']), 'the first condition');
  equal(JSON.stringify(body.moreConditions), JSON.stringify([{ field: 'any', operator: 'not_contains', value: 'PRIME' }]), 'the further conditions');
  equal(body.conditionJoin, 'all', 'the join');
  equal(body.setAccountId, 'a-office', 'the account');
});

domTest('at most five conditions; Edit shows them all and removing one saves the rest', async () => {
  stubPage({ [`PUT /api/bank-rules/${RULES[0].id}`]: (call: FetchCall) => ({ ...RULES[0], ...(call.body as object) }) });
  await open();
  await click($$<HTMLButtonElement>('button').find((b) => b.textContent?.trim() === 'Edit') ?? null, 'Edit on the first rule');
  await until(dialog, 'the rule editor');
  equal(value('#rule-value'), 'SHELL', 'first condition text');
  equal(value('#rule-field-2'), 'description', 'second condition field');
  equal(value('#rule-value-2'), 'CHEVRON', 'second condition text');
  equal(value('#rule-join'), 'any', 'the saved join');
  check(textOf(dialog()).includes('Money, amount and bank account below always have to fit as well.'), 'says what the join does not cover');

  for (let n = 3; n <= 5; n++) await click(button('Add condition'), 'Add condition');
  equal($$('[aria-label="Text conditions"] input').length, 5, 'five condition rows');
  equal(button('Add condition')?.disabled, true, 'no sixth condition');
  check(textOf(dialog()).includes('A rule can have up to 5 text conditions.'), 'says why');

  await click($('[aria-label="Remove condition 1"]'), 'remove the first condition');
  equal(value('#rule-value'), 'CHEVRON', 'the second condition moved up');
  await click(button('Save rule'), 'Save rule');
  const path = `/api/bank-rules/${RULES[0].id}`;
  const [body] = await until(() => (sent('PUT', path).length ? sent('PUT', path) : null), 'the save');
  equal(JSON.stringify([body.matchField, body.matchValue, body.moreConditions, body.conditionJoin]), JSON.stringify(['description', 'CHEVRON', null, 'all']), 'one condition left');
  equal(body.expectedUpdatedAt, RULES[0].updatedAt, 'record locking still sent');
});

domTest('Export offers Excel and CSV and downloads from the export route', async () => {
  stubPage();
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  try {
    await open();
    await click(button('Export'), 'Export');
    await until(() => (textOf(dialog()).includes('Export bank rules') ? true : null), 'the export dialog');
    check(textOf(dialog()).includes('all 2 of your rules'), 'says how many rules');
    await click(button('Excel', dialog()!), 'Excel');
    equal(opened.join(), '/api/bank-rules/export?format=xlsx', 'Excel download');
    check(!dialog(), 'the dialog closes');
    await click(button('Export'), 'Export');
    await until(dialog, 'the export dialog again');
    await click(button('CSV', dialog()!), 'CSV');
    equal(opened[1], '/api/bank-rules/export?format=csv', 'CSV download');
  } finally {
    window.open = realOpen;
  }
});

const PREVIEW = {
  rows: [
    { line: 2, name: 'Coffee', action: 'create', problems: [], when: 'Description or payee contains "STARBUCKS"', then: '6200 Meals', mode: 'auto' },
    { line: 3, name: 'Fuel stations', action: 'update', problems: [], when: 'Description or payee contains "SHELL"', then: '6100 Fuel', mode: 'suggest' },
    { line: 4, name: 'Mystery', action: 'error', problems: ['Account "9999 Nowhere" is not in this company\'s chart of accounts.'], when: '', then: '', mode: null },
  ],
  counts: { create: 1, update: 1, unchanged: 0, skip: 0, error: 1 },
  autoCount: 1,
  reordered: true,
};

domTest('Import shows what each row will do, then saves on "Import"', async () => {
  stubPage({
    'POST /api/bank-rules/import': (call: FetchCall) => ({ ...PREVIEW, dryRun: (call.body as { dryRun?: boolean }).dryRun === true }),
  });
  await open();
  await click(button('Import'), 'Import');
  await until(() => (textOf(dialog()).includes('Import bank rules') ? true : null), 'the import dialog');
  equal(button('Import', dialog()!)?.disabled, true, 'nothing to import before a file is chosen');

  const csv = 'Rule name,Text 1,Account\r\nCoffee,STARBUCKS,6200 Meals\r\n';
  const input = $<HTMLInputElement>('#rules-file');
  check(input, 'missing the file field');
  const dt = new DataTransfer();
  dt.items.add(new File([csv], 'bank-rules.csv', { type: 'text/csv' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));

  await until(() => (textOf(dialog()).includes('Cannot import') ? true : null), 'the preview', 5000);
  const first = sent('POST', '/api/bank-rules/import')[0];
  equal(JSON.stringify(first), JSON.stringify({ csv, dryRun: true, onSameName: 'update', useFileOrder: true }), 'the dry run');
  const text = textOf(dialog());
  check(text.includes('1 new') && text.includes('1 changed') && text.includes('1 cannot be imported'), `counts: ${text}`);
  check(text.includes('1 rule in this file adds matching bank lines to your books automatically'), 'warns about automatic rules');
  check(text.includes('The order your rules are checked in will change'), 'says the order changes');
  check(text.includes('Account "9999 Nowhere" is not in this company\'s chart of accounts.'), 'gives the reason a row is left out');

  // Changing an option asks again; still nothing saved.
  await choose($<HTMLSelectElement>('#rules-same-name'), 'skip', 'the same-name choice');
  await until(() => (sent('POST', '/api/bank-rules/import').length === 2 ? true : null), 'the second dry run', 5000);
  equal(sent('POST', '/api/bank-rules/import')[1].onSameName, 'skip', 'the option is sent');
  check(sent('POST', '/api/bank-rules/import').every((b) => b.dryRun === true), 'only dry runs so far');

  const loadsBefore = fetchLog().filter((c) => c.method === 'GET' && c.path === '/api/bank-rules').length;
  await click(button('Import 2 rules', dialog()!), 'Import 2 rules');
  await until(() => (sent('POST', '/api/bank-rules/import').length === 3 ? true : null), 'the save', 5000);
  const save = sent('POST', '/api/bank-rules/import')[2];
  check(!('dryRun' in save), 'the save is not a dry run');
  equal(save.csv, csv, 'the same file is sent');
  await until(() => (!dialog() ? true : null), 'the dialog to close', 5000);
  check(textOf().includes('1 rule added, 1 rule changed, 1 row left out.'), `the result message: ${textOf()}`);
  check(fetchLog().filter((c) => c.method === 'GET' && c.path === '/api/bank-rules').length > loadsBefore, 'the list reloads');
});

domTest('Import: a file that cannot be read says why and saves nothing', async () => {
  stubPage({
    'POST /api/bank-rules/import': reply(400, { error: 'This does not look like a bank rules file: there is no "Rule name" column.', code: 'VALIDATION' }),
  });
  await open();
  await click(button('Import'), 'Import');
  await until(dialog, 'the import dialog');
  const input = $<HTMLInputElement>('#rules-file')!;
  const dt = new DataTransfer();
  dt.items.add(new File(['Date,Amount\r\n'], 'statement.csv', { type: 'text/csv' }));
  input.files = dt.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await until(() => $('[role="alert"]', dialog()!), 'the error', 5000);
  check(textOf($('[role="alert"]', dialog()!)).includes('no "Rule name" column'), 'the reason is shown');
  equal(button('Import', dialog()!)?.disabled, true, 'nothing to import');
});

runDomTests();
