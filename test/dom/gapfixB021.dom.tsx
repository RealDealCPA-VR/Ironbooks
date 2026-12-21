// Gap audit batch B021, driven in a browser window (test/gapfixB021.dom.test.ts):
//  - Banking (app/banking/page.tsx): Import history lists each bank file imported, with its
//    counts and account, and shows why lines were left out or a file could not be read (F30-08).
//  - Billing Rate Levels (app/lists/billing-rates/page.tsx): a level can be assigned to a vendor or
//    an other name, and the screen says to pick them as the Name in Time Tracking (F49-06; time
//    can be recorded for them since 0109, B303).
import * as React from 'react';
import BankingPage from '@/app/banking/page';
import BillingRatesPage from '@/app/lists/billing-rates/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;

async function setSelect(el: HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

// ---------------------------------------------------------------------------
// Banking: Import history
// ---------------------------------------------------------------------------

const REASON = 'That amount is too large: the result would exceed the largest amount the ledger can hold (9,999,999,999,999.99).';
const HISTORY = [
  {
    id: 'fi-3',
    filename: 'broken.csv',
    fileType: 'csv',
    status: 'failed',
    total: 0,
    imported: 0,
    duplicates: 0,
    failed: 0,
    fileError: 'Row 1: the amount is zero.',
    errorRows: [],
    importedBy: 'Pat Owner',
    createdAt: '2026-12-03T15:00:00.000Z',
    completedAt: '2026-12-03T15:00:01.000Z',
    bankAccount: null,
  },
  {
    id: 'fi-2',
    filename: 'november.qbo',
    fileType: 'qbo',
    status: 'completed',
    total: 3,
    imported: 2,
    duplicates: 0,
    failed: 1,
    fileError: null,
    errorRows: [{ line: 2, date: '2026-11-04', description: 'Wire with a typo', amount: '99999999999999.00', error: REASON }],
    importedBy: 'Pat Owner',
    createdAt: '2026-12-02T15:00:00.000Z',
    completedAt: '2026-12-02T15:00:02.000Z',
    bankAccount: { id: 'ba-1', bankName: 'First Bank', accountName: 'Checking' },
  },
  {
    id: 'fi-1',
    filename: 'october.ofx',
    fileType: 'ofx',
    status: 'completed',
    total: 5,
    imported: 5,
    duplicates: 0,
    failed: 0,
    fileError: null,
    errorRows: [],
    importedBy: null,
    createdAt: '2026-11-02T15:00:00.000Z',
    completedAt: '2026-11-02T15:00:02.000Z',
    bankAccount: { id: 'ba-1', bankName: 'First Bank', accountName: 'Checking' },
  },
];

function bankingRoutes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/bank-accounts': [
      { id: 'ba-1', accountId: 'gl-1', bankName: 'First Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', lastReconciledDate: null, lastReconciledBalance: null, balance: '10.00' },
    ],
    'GET /api/rules': [],
    'GET /api/accounts': [{ id: 'gl-1', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking' }],
    'GET /api/currencies': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': [],
    ...extra,
  };
}

const rowOf = (scope: Element, text: string) => $$('tbody tr', scope).find((r) => textOf(r).includes(text)) ?? null;

domTest('Banking: Import history lists each import, with why lines were left out or a file could not be read', async () => {
  const calls = stubFetch(bankingRoutes({ 'GET /api/import/history': { imports: HISTORY } }));
  await mount(
    <>
      <Toaster />
      <BankingPage />
    </>,
  );
  await until(() => textOf().includes('First Bank'), 'the bank account list');
  equal(calls.filter((c) => c.path.startsWith('/api/import/history')).length, 0, 'nothing is read before the window is opened');
  await click(button('Import history'), 'Import history');
  const box = await until(() => dialogWith('Import history'), 'the Import history window');
  await until(() => rowOf(box, 'november.qbo'), 'the imports are listed');

  // Newest first, each with its account and counts.
  const names = $$('tbody tr', box)
    .map((r) => textOf(r))
    .filter((t) => /\.(csv|qbo|ofx)/.test(t));
  check(names[0].includes('broken.csv') && names[1].includes('november.qbo') && names[2].includes('october.ofx'), `newest first (${names.join(' | ')})`);
  const nov = rowOf(box, 'november.qbo')!;
  const cells = $$('td', nov).map((td) => textOf(td));
  equal(cells[2], 'First Bank (Checking)', 'the bank account the lines went into');
  equal(cells[3], 'Some lines left out', 'its status');
  equal(cells.slice(4, 8).join(' '), '3 2 0 1', 'lines, imported, duplicates and left out');
  check(cells[0].includes('by Pat Owner'), 'who imported it');
  check(textOf(rowOf(box, 'october.ofx')).includes('Imported'), 'a clean import says Imported');
  check(!button('Show why for october.ofx', box), 'a clean import has nothing to explain');
  equal(textOf($$('td', rowOf(box, 'broken.csv')!)[3]), 'Not imported', 'a file that could not be read');

  // Why? shows the refused line with its reason; Hide takes it away.
  await click(button('Show why for november.qbo', box), 'Why? for november.qbo');
  const why = await until(() => $('[aria-label="What november.qbo left out"]', box), 'the lines left out');
  check(textOf(why).includes('1 line was not imported.'), 'how many');
  check(textOf(why).includes('#2') && textOf(why).includes('Wire with a typo') && textOf(why).includes('99999999999999.00'), `the line (${textOf(why)})`);
  check(textOf(why).includes(REASON), 'and why');
  await click(button('Hide why for november.qbo', box), 'Hide');
  await until(() => !$('[aria-label="What november.qbo left out"]', box), 'hidden again');

  // A file that could not be read says why.
  await click(button('Show why for broken.csv', box), 'Why? for broken.csv');
  const broken = await until(() => $('[aria-label="What broken.csv left out"]', box), 'the reason the file was not read');
  check(textOf(broken).includes('The file could not be read: Row 1: the amount is zero.'), textOf(broken));

  await click(button('Close', box), 'Close');
  await until(() => !dialogWith('Import history'), 'the window closes');
  await unmount();
});

domTest('Banking: Import history with nothing imported yet, and when it cannot be read', async () => {
  stubFetch(bankingRoutes({ 'GET /api/import/history': { imports: [] } }));
  await mount(<BankingPage />);
  await click(await until(() => button('Import history'), 'the Import history button'), 'Import history');
  const box = await until(() => dialogWith('Import history'), 'the window');
  await until(() => textOf(box).includes('No bank files imported yet'), 'it says nothing was imported yet');
  await click(button('Close', box), 'Close');
  await unmount();

  stubFetch(bankingRoutes({ 'GET /api/import/history': { __status: 403, body: { error: 'You do not have permission to view Bank Feeds.', code: 'FORBIDDEN' } } }));
  await mount(<BankingPage />);
  await click(await until(() => button('Import history'), 'the Import history button'), 'Import history');
  const denied = await until(() => dialogWith('Import history'), 'the window');
  await until(() => textOf(denied).includes('You do not have permission to view Bank Feeds.'), 'the reason it cannot be read');
  await unmount();
});

// ---------------------------------------------------------------------------
// Billing Rate Levels: a vendor's level
// ---------------------------------------------------------------------------

domTest('Billing Rate Levels: a level is assigned to a vendor or an other name, who is then picked in Time Tracking', async () => {
  const log = stubFetch({
    'GET /api/billing-rate-levels': { levels: [{ id: 'l-1', name: 'Senior', type: 'fixed_rate', fixedRate: '120.00', isActive: true }] },
    'GET /api/items': { items: [] },
    'GET /api/employees': [{ id: 'e-1', firstName: 'Ann', lastName: 'Lee', billingRateLevelId: null }],
    'GET /api/vendors': [{ id: 'v-1', displayName: 'Sub Co', billingRateLevelId: null }],
    'GET /api/lists/other-names': { entries: [{ id: 'o-1', name: 'Pat Helper', billingRateLevelId: 'l-1' }] },
    'POST /api/billing-rate-levels/assign': {},
  });
  await mount(
    <>
      <Toaster />
      <BillingRatesPage />
    </>,
  );
  await until(() => textOf().includes('Senior'), 'the levels');
  const NOTE = 'Pick them as the Name when you log their time in Time Tracking: their level prices those hours when you bill the customer.';
  check(!textOf().includes(NOTE), 'nothing is said for an employee');
  await setSelect($<HTMLSelectElement>('#as-kind'), 'vendor', 'Who');
  await until(() => $$('#as-person option').some((o) => textOf(o) === 'Sub Co'), 'the vendors are offered');
  const note = await until(() => $('[role="note"]'), 'the note');
  equal(textOf(note), NOTE, 'the note says where their level is used');
  // Other names can be given a level too (the service always took them; the screen did not offer them).
  await setSelect($<HTMLSelectElement>('#as-kind'), 'other', 'Who');
  await until(() => $$('#as-person option').some((o) => textOf(o) === 'Pat Helper'), 'the other names are offered');
  await setSelect($<HTMLSelectElement>('#as-person'), 'o-1', 'Name');
  equal($<HTMLSelectElement>('#as-level')?.value, 'l-1', 'their current level is shown');
  await click(button('Assign'), 'Assign');
  const sent = await until(() => log.find((c) => c.method === 'POST' && c.path === '/api/billing-rate-levels/assign'), 'the assignment');
  equal(JSON.stringify(sent.body), JSON.stringify({ otherNameId: 'o-1', levelId: 'l-1' }), 'the other name is sent');
  await setSelect($<HTMLSelectElement>('#as-kind'), 'employee', 'Who');
  await until(() => !$('[role="note"]'), 'the note goes for an employee');
  await unmount();
});

void runDomTests();
