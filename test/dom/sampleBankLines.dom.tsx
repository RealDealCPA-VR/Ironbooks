// Gap audit F25-01 / F26-07 / F27-04 / F28-05 (batch B071): the sample bank feed
// (POST /api/demo-feed) had a route and a service but no screen called it. Review bank
// transactions (app/bank-review/page.tsx) now offers "Load sample transactions" in its empty
// To Review list, in a practice copy only (sandbox or training file); the real books get a hint
// on a new, empty feed and never the button.
import * as React from 'react';
import { $, $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, settle, stubFetch, textOf, until, type FetchCall } from './kit';
import { Toaster } from '@/components/ui';
import BankReviewPage from '@/app/bank-review/page';

const line = (id: string, description: string, amount: string, matched = false) => ({
  id, date: '2026-11-20T12:00:00.000Z', description, payee: null, amount, matched, matchedEntryId: matched ? 'e-1' : null, excluded: false, suggestedAccountId: null,
});
const SAMPLE = [line('s1', 'STRIPE TRANSFER', '2450.00'), line('s2', 'AMAZON WEB SERVICES', '-318.55')];

const SANDBOX = { active: true, kind: 'sandbox', text: "SANDBOX — changes here don't affect your real books" };
const REAL = { active: false, kind: null, text: null };

/** The screen's requests; `feed` answers the bank lines (it can change after a load). */
function stubPage(status: unknown, feed: (call: FetchCall) => unknown, demo: unknown = { imported: 8, total: 8, skipped: 0 }) {
  return stubFetch({
    'GET /api/sandbox/status': status,
    'GET /api/bank-accounts': [{ id: 'b1', bankName: 'Test Bank', accountNumber: '1111', glAccountName: 'Checking', glAccountCode: '1000', currency: null }],
    'GET /api/accounts': [{ id: 'a-office', code: '6300', name: 'Office Supplies', type: 'expense', isActive: true }],
    'GET /api/classes': [],
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/bank-transactions': feed,
    'GET /api/bank-transactions/suggestions': { suggestions: [], highConfidence: 90 },
    'GET /api/bank-transactions/matches': { matches: {} },
    'GET /api/ai/bank-suggestions': { suggestions: [], threshold: 0.95, autoApplyEnabled: false },
    'GET /api/bank-rules/offers': { offers: [] },
    'POST /api/bank-rules/run': { applied: [], skipped: [] },
    'POST /api/demo-feed': demo,
  });
}

async function open() {
  await mount(
    <>
      <BankReviewPage />
      <Toaster />
    </>,
  );
  await until(() => (textOf().includes('Nothing to review') ? true : null), 'the empty To Review list', 5000);
  // The practice-copy flag is asked for once the empty list shows.
  await until(() => (fetchLog().some((c) => c.path === '/api/sandbox/status') ? true : null), 'the practice-copy check', 5000);
  await settle(100);
}

const loads = () => fetchLog().filter((c) => c.method === 'POST' && c.path === '/api/demo-feed');
const rowOf = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;

domTest('in a practice copy, Load sample transactions fills the empty feed of the account shown', async () => {
  let loaded = false;
  stubPage(SANDBOX, () => (loaded ? SAMPLE : []), () => {
    loaded = true;
    return { imported: 8, total: 8, skipped: 0 };
  });
  await open();
  const load = await until(() => button(/Load sample transactions/), 'the Load sample transactions button', 5000);
  check(textOf().includes('This is a practice copy'), 'the button says the real books are not touched');
  await click(load, 'Load sample transactions');

  const [sent] = await until(() => (loads().length ? loads() : null), 'the load request');
  equal(JSON.stringify(sent.body), JSON.stringify({ bankAccountId: 'b1' }), 'the sample lines go to the account shown');
  await until(() => (rowOf('STRIPE TRANSFER') ? true : null), 'the sample lines are listed to review', 5000);
  await until(() => (textOf().includes('Loaded 8 sample transactions to practice on.') ? true : null), 'the result message', 5000);
  check(!button(/Load sample transactions/), 'the button is gone once there are lines to review');
});

domTest('in a practice copy whose sample lines are already there, a second load says so', async () => {
  // Every line of the feed was reviewed: To Review is empty, the feed is not.
  stubPage(SANDBOX, () => [line('m1', 'STRIPE TRANSFER', '2450.00', true)], { imported: 0, total: 8, skipped: 8 });
  await open();
  await click(await until(() => button(/Load sample transactions/), 'the button', 5000), 'Load sample transactions');
  await until(() => (loads().length ? true : null), 'the load request');
  await until(() => (textOf().includes("already in this account's feed") ? true : null), 'the already-loaded message', 5000);
});

domTest('in the real books there is no button: a new, empty feed says where to practice', async () => {
  stubPage(REAL, () => []);
  await open();
  check(!button(/Load sample transactions/), 'no Load sample transactions button in the real books');
  check($('[data-sample-bank-lines="hint"]'), 'the hint shows on a new, empty feed');
  check(textOf().includes('Try it on a copy'), 'the hint names Try it on a copy');
  check(button(/Load sample transactions/) === null && loads().length === 0, 'nothing was loaded');
});

domTest('in the real books a feed with reviewed lines shows neither the button nor the hint', async () => {
  stubPage(REAL, () => [line('m1', 'CHECK 1042', '-250.00', true)]);
  await open();
  check(!button(/Load sample transactions/), 'no button');
  check(!$('[data-sample-bank-lines]'), 'no hint once the feed has lines');
  check(textOf().includes('Import Transactions'), 'the usual Import Transactions link is still there');
});

runDomTests();
