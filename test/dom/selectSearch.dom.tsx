// Type to search any long drop-down list (components/SelectSearch.tsx), in a real browser window
// (test/selectSearch.dom.test.ts): a long list opens a search box on a click or a typed letter;
// Enter / a click / Tab choose (the page's onChange runs, nothing is saved, the dialog stays);
// Esc leaves the list as it was; a short list stays native.
import * as React from 'react';
import SelectSearch from '@/components/SelectSearch';
import { Modal, Select, Toaster } from '@/components/ui';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import { $, $$, button, check, click, domTest, equal, mount, press, runDomTests, settle, stubFetch, textOf, typeText, until } from './kit';

const ACCOUNTS: Array<[string, string, string]> = [
  ['a1', '1000 Checking', 'Bank'],
  ['a2', '1010 Savings', 'Bank'],
  ['a3', '4000 Sales Income', 'Income'],
  ['a4', '4100 Service Income', 'Income'],
  ['a5', '6000 Advertising & Marketing', 'Expense'],
  ['a6', '6100 Bank & Merchant Fees', 'Expense'],
  ['a7', '6200 Insurance', 'Expense'],
  ['a8', '6300 Office Supplies', 'Expense'],
  ['a9', '6400 Rent', 'Expense'],
  ['a10', '6600 Utilities', 'Expense'],
];

let submits = 0;
let changes: string[] = [];

function Form() {
  const [account, setAccount] = React.useState('');
  const [terms, setTerms] = React.useState('net30');
  const groups = ['Bank', 'Income', 'Expense'];
  return (
    <Modal open onClose={() => {}} title="Test form" confirmChanges={false}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submits++;
        }}
      >
        <Select
          aria-label="Account"
          value={account}
          onChange={(e) => {
            changes.push(e.target.value);
            setAccount(e.target.value);
          }}
        >
          <option value="">Choose an account…</option>
          {groups.map((g) => (
            <optgroup key={g} label={g}>
              {ACCOUNTS.filter((a) => a[2] === g).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </optgroup>
          ))}
        </Select>
        <input aria-label="Memo" />
        <Select aria-label="Terms" value={terms} onChange={(e) => setTerms(e.target.value)}>
          <option value="net15">Net 15</option>
          <option value="net30">Net 30</option>
          <option value="receipt">Due on receipt</option>
        </Select>
        <output aria-label="Chosen">{account}</output>
        <button type="submit">Save</button>
      </form>
    </Modal>
  );
}

const account = () => $<HTMLSelectElement>('[aria-label="Account"]')!;
const box = () => $('[data-select-search]');
const options = () => $$('[data-select-search] [role="option"] [data-entry-label]').map((o) => o.textContent?.trim() ?? '');
const dialogOpen = () => !!$('[role="dialog"]');

async function start() {
  submits = 0;
  changes = [];
  await mount(
    <>
      <Form />
      <SelectSearch />
    </>,
  );
}

domTest('A click on a long list opens a search box; typing filters; Enter chooses', async () => {
  await start();
  await click(account(), 'the account list');
  await until(() => box(), 'the search box to open');
  equal(document.activeElement?.getAttribute('aria-label'), 'Search Account', 'the cursor is in the search box');
  equal(options().length, 11, 'every entry is listed before typing');
  await typeText('rent');
  equal(options()[0], '6400 Rent', 'the best match comes first');
  await press('Enter');
  await until(() => !box() || null, 'the search box to close');
  equal(account().value, 'a9', 'the list holds the chosen account');
  equal(JSON.stringify(changes), JSON.stringify(['a9']), "the page's onChange ran once");
  equal(document.activeElement, account(), 'the cursor is back on the list');
  check(dialogOpen(), 'the dialog is still open');
  equal(submits, 0, 'Enter did not save the form');
});

domTest('Typing a letter on the focused list starts the search; Tab chooses and moves on', async () => {
  await start();
  account().focus();
  await press('u');
  await until(() => box(), 'the search box to open on a typed letter');
  equal(($<HTMLInputElement>('[data-select-search] input')!).value, 'u', 'the letter starts the search');
  await typeText('til');
  equal(options()[0], '6600 Utilities', 'Utilities is found');
  await press('Tab');
  await settle(50);
  equal(account().value, 'a10', 'Tab chose the highlighted entry');
  equal(document.activeElement?.getAttribute('aria-label'), 'Memo', 'and moved to the next field');
});

domTest('Several words in any order; Esc leaves the list as it was', async () => {
  await start();
  await click(account(), 'the account list');
  await until(() => box(), 'the search box to open');
  await typeText('supplies office');
  equal(JSON.stringify(options()), JSON.stringify(['6300 Office Supplies']), 'both words, in any order');
  await typeText('zzz');
  equal(options().length, 0, 'nothing matches');
  check(box()?.textContent?.includes('Nothing matches'), 'says so');
  await press('Escape');
  await until(() => !box() || null, 'the search box to close');
  equal(account().value, '', 'the list is unchanged');
  check(dialogOpen(), 'Esc closed only the search box, not the dialog');
  equal(changes.length, 0, 'no change event');
});

domTest('A short list stays a native drop-down', async () => {
  await start();
  await click($('[aria-label="Terms"]'), 'the terms list');
  await settle(50);
  check(!box(), 'no search box on a 3-entry list');
});

const ITEM_NAMES = ['Consulting', 'Drain cleaning', 'Faucet install', 'Gas line check', 'Inspection', 'Labor - hourly', 'Pipe repair', 'Service call', 'Toilet repair', 'Water heater flush'];

domTest('Sales receipt: find an item on a line by typing part of its name', async () => {
  stubFetch({
    'GET /api/sales-receipts': [],
    'GET /api/customers': [{ id: 'c1', displayName: 'Marisol Okafor' }],
    'GET /api/items': {
      items: ITEM_NAMES.map((name, i) => ({
        id: `it${i}`,
        name,
        type: 'service',
        description: null,
        salesPrice: `${(i + 1) * 10}.00`,
        taxable: false,
        quantityOnHand: null,
        unitOfMeasure: null,
      })),
    },
    'GET /api/accounts': [{ id: 'a-sales', code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'sales' }],
    'GET /api/tax-rates': [],
    'GET /api/preferences': { company: {}, my: {} },
  });
  await mount(
    <>
      <SalesReceiptsPage />
      <SelectSearch />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/New Sales Receipt/), 'the New button'), 'New');
  const form = await until(() => $('[role="dialog"]'), 'the form');
  const line = await until(() => form.querySelector<HTMLSelectElement>('[data-grid-row] select'), 'line 1 item');
  await until(
    () => line.options.length >= ITEM_NAMES.length || null,
    `the items in the drop-down (has ${line.options.length}: ${line.getAttribute('aria-label')})`,
  );
  await click(line, 'line 1 item');
  await until(() => box(), 'the search box');
  await typeText('heater');
  equal(options()[0], 'Water heater flush', 'found by a word inside the name');
  await press('Enter');
  await until(() => line.value === 'it9' || null, 'the line to hold the item');
  await until(() => textOf(form).includes('100.00') || null, "the item's price to fill the line");
  equal($$('[role="dialog"]').length, 1, 'the form is still open and nothing else opened');
});

void runDomTests();
