// Gap fix B031 (F57-04): the General Journal had no field for an amount in a foreign currency or
// an exchange rate, so every manual line on a foreign bank or card was converted at today's list
// rate. A line on an account kept in a foreign currency now has "Amount in EUR", the entry an
// "Exchange rate" field, and both are sent to /api/journal-entries; an edit shows the saved
// foreign amount and drops it when the rate changes (the line converts at the new rate).
import * as React from 'react';
import JournalPage from '@/app/journal/page';
import KeyboardBase from '@/components/KeyboardBase';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, focus, mount, press, runDomTests, settle, stubFetch, textOf, typeText, until, type FetchCall } from './kit';

const EXP = 'acct-exp';
const EUR_BANK = 'acct-eur';
const ENTRY_ID = '11111111-2222-4333-8444-555555555555';
const today = new Date().toISOString().slice(0, 10);

const ACCOUNTS = [
  { id: EXP, code: '6000', name: 'Bank Charges', type: 'expense', subtype: 'other_expense', currency: null },
  { id: EUR_BANK, code: '1020', name: 'Euro Bank', type: 'asset', subtype: 'checking', currency: 'EUR' },
];
const CURRENCIES = [
  { code: 'USD', name: 'US Dollar', rateToBase: '1.00000000', isBase: true },
  { code: 'EUR', name: 'Euro', rateToBase: '1.10000000', isBase: false },
];

function routes(extra: Record<string, unknown> = {}) {
  return {
    'GET /api/journal-entries': { entries: [] },
    'GET /api/accounts': ACCOUNTS,
    'GET /api/currencies': CURRENCIES,
    'GET /api/classes': [],
    'GET /api/customers': [],
    'GET /api/vendors': [],
    'GET /api/employees': [],
    'GET /api/lists/other-names': { entries: [] },
    'GET /api/preferences': {},
    'GET /api/attachments': [],
    ...extra,
  };
}

async function typeInto(el: Element | null, text: string, what: string) {
  await focus(el, what);
  await typeText(text);
  await press('Tab');
}

/** Set a field's text as typing would (the key bridge does not type a decimal point). */
async function setValue(el: HTMLInputElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const field = (label: string) => $<HTMLInputElement>(`[aria-label="${label}"]`);
const sent = (calls: FetchCall[], method: string) => calls.filter((c) => c.method === method && c.path.startsWith('/api/journal-entries')).pop();

domTest('New journal entry: the amount in EUR and the exchange rate are sent', async () => {
  const calls = stubFetch(routes({ 'POST /api/journal-entries': { entry: { id: 'new' } } }));
  await mount(
    <>
      <KeyboardBase />
      <JournalPage />
      <Toaster />
    </>,
  );
  await click(await until(() => button(/New Journal Entry/), 'New Journal Entry'), 'New Journal Entry');
  await until(() => $('#je-desc'), 'the entry form');
  check(!$('[data-testid="je-fx"]'), 'no exchange rate before a foreign account is picked');
  await typeInto($('#je-desc'), 'Bank fee on the euro account', 'the description');
  await typeInto(field('Line 1 account'), '6000', 'line 1 account');
  await typeInto(field('Line 1 debit'), '110', 'line 1 debit');
  await typeInto(field('Line 2 account'), '1020', 'line 2 account');
  await typeInto(field('Line 2 credit'), '110', 'line 2 credit');

  // The euro line gets its own amount field; blank it shows the list-rate conversion.
  const fx = await until(() => field('Line 2 amount in EUR'), 'the amount in EUR on the euro line');
  check(!field('Line 1 amount in EUR'), 'the home-currency line has no foreign amount field');
  equal(fx.placeholder, '100.00', 'a blank amount shows 110 / 1.10');
  check(textOf($('[data-testid="je-fx"]')).includes('1 EUR ='), 'the exchange rate field is shown');
  equal($<HTMLInputElement>('#je-rate')?.placeholder, '1.10000000', 'the list rate is the default');

  await setValue($<HTMLInputElement>('#je-rate'), '1.25', 'the exchange rate');
  equal(field('Line 2 amount in EUR')?.placeholder, '88.00', 'the placeholder follows the typed rate');
  await typeInto(field('Line 2 amount in EUR'), '95', 'the amount in EUR');

  await click(button('Save & Close'), 'Save & Close');
  const post = await until(() => sent(calls, 'POST'), 'the entry was posted');
  const body = post.body as { currency?: string; exchangeRate?: string; lines: Array<{ accountId: string; foreignAmount?: string }> };
  equal(body.currency, 'EUR', 'the rate is for EUR');
  equal(body.exchangeRate, '1.25', 'the typed rate is sent');
  equal(body.lines.find((l) => l.accountId === EUR_BANK)?.foreignAmount, '95', 'the typed amount in EUR is sent');
  equal(body.lines.find((l) => l.accountId === EXP)?.foreignAmount, undefined, 'the home line has no foreign amount');
});

domTest('Edit: the saved amount in EUR is shown, and a new rate converts the line again', async () => {
  window.history.replaceState(null, '', `?open=${ENTRY_ID}`);
  const entry = {
    id: ENTRY_ID,
    entryNumber: 7,
    date: `${today}T00:00:00.000Z`,
    description: 'Bank fee on the euro account',
    reference: null,
    status: 'posted',
    sourceRef: 'manual',
    isAdjusting: false,
    lines: [
      { id: 'l1', accountId: EXP, debit: '110.00', credit: null, memo: null, classId: null, entityType: null, entityId: null, currency: null, foreignAmount: null },
      { id: 'l2', accountId: EUR_BANK, debit: null, credit: '110.00', memo: null, classId: null, entityType: null, entityId: null, currency: 'EUR', foreignAmount: '95.00' },
    ],
  };
  const calls = stubFetch(
    routes({
      [`GET /api/journal-entries/${ENTRY_ID}`]: { entry },
      [`PATCH /api/journal-entries/${ENTRY_ID}`]: { entry: { id: 'replacement' } },
    }),
  );
  await mount(
    <>
      <KeyboardBase />
      <JournalPage />
      <Toaster />
    </>,
  );
  const fx = await until(() => field('Line 2 amount in EUR'), 'the saved entry with its euro line', 4000);
  equal(fx.value, '95.00', 'the saved amount in EUR is shown');
  equal($<HTMLInputElement>('#je-rate')?.placeholder, 'as saved', 'a blank rate keeps the saved one');

  await setValue($<HTMLInputElement>('#je-rate'), '1.0', 'a new exchange rate');
  equal(field('Line 2 amount in EUR')?.value, '', 'the saved amount is dropped for the new rate');
  equal(field('Line 2 amount in EUR')?.placeholder, '110.00', 'and converts at the new rate');

  await click(button('Save & Close'), 'Save & Close');
  const patch = await until(() => sent(calls, 'PATCH'), 'the edit was saved');
  const body = patch.body as { currency?: string; exchangeRate?: string; lines: Array<{ accountId: string; foreignAmount?: string }> };
  equal(body.exchangeRate, '1.0', 'the new rate is sent');
  equal(body.currency, 'EUR', 'for EUR');
  equal(body.lines.find((l) => l.accountId === EUR_BANK)?.foreignAmount, undefined, 'the line converts at the new rate');
  await settle();
});

runDomTests();
