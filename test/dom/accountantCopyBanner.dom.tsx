// Gap audit F53-03 / F53-06: in an Accountant's Copy the Accountant tools whose saves the copy
// refuses (Reclassify, Write Off, Batch Delete/Void, the sales tax fixes, Client Data Review fixes,
// Period Copy) were offered as if they worked, and Review List Changes marks stayed in the copy
// without a word. The app-wide Accountant's Copy banner now says so on those pages and on the
// Accountant Center.
import * as React from 'react';
import AccountantCopyBanner from '@/components/AccountantCopyBanner';
import AccountantsCopyPage from '@/app/accountant/accountants-copy/page';
import { check, domTest, mount, runDomTests, stubFetch, textOf, until } from './kit';

const accountantCopy = { mode: 'accountant', current: { dividingDate: '2026-03-31' } };

async function bannerOn(pathname: string, status: unknown = accountantCopy): Promise<string> {
  stubFetch({ 'GET /api/accountant-copy': status });
  await mount(<AccountantCopyBanner pathname={pathname} />);
  if (status && (status as { mode: string }).mode !== 'none') await until(() => textOf().includes("Accountant's Copy"), 'the banner');
  return textOf();
}

domTest('a refused tool says so on its own page', async () => {
  const t = await bannerOn('/accountant/reclassify');
  check(t.includes("Reclassify Transactions can't be used in an Accountant's Copy"), `the note on Reclassify (got "${t}")`);
  const w = await bannerOn('/accountant/write-off');
  check(w.includes("Write Off Invoices can't be used"), `the note on Write Off (got "${w}")`);
  const v = await bannerOn('/accountant/batch-void');
  check(v.includes("Batch Delete/Void can't be used"), `the note on Batch Delete/Void (got "${v}")`);
});

domTest('the Accountant Center names every tool that cannot save in the copy', async () => {
  const t = await bannerOn('/accountant');
  for (const name of ['Reclassify Transactions', 'Write Off Invoices', 'Batch Delete/Void', 'Fix Incorrectly Recorded Sales Tax', 'Adjust Sales Tax Due', 'Client Data Review fixes', 'Period Copy']) {
    check(t.includes(name), `the Accountant Center note names ${name} (got "${t}")`);
  }
  check(t.includes('Batch Enter Transactions and Working Trial Balance adjustments can'), 'it says which tools do work');
});

domTest('Review List Changes says its marks stay in the copy', async () => {
  const t = await bannerOn('/accountant/list-changes');
  check(t.includes('What you mark in Review List Changes stays in this copy'), `the note on Review List Changes (got "${t}")`);
});

domTest('tools that work in the copy, and other pages, get no note', async () => {
  for (const p of ['/accountant/batch-enter', '/accountant/working-trial-balance', '/journal']) {
    const t = await bannerOn(p);
    check(!/can't be used|can't save|stays in this copy/.test(t), `no tool note on ${p} (got "${t}")`);
  }
});

domTest("the Accountant's Copy page names the tools that are not available and what stays in the copy", async () => {
  const copy = {
    id: 'c1', side: 'accountant', status: 'open', dividingDate: '2026-03-31', createdAt: '2026-04-01T00:00:00Z', openedAt: '2026-04-02T00:00:00Z',
    exportedAt: null, exportCount: 0, importedAt: null, cancelledAt: null, accountantNote: null, result: null,
  };
  stubFetch({
    'GET /api/accountant-copy': { mode: 'accountant', current: copy, history: [], closingDate: null },
    'GET /api/accountant-copy/changes': { copy, accounts: [], classes: [], transactions: [], names: [], documents: [], applications: [], reconciliations: [], warnings: [], summary: [] },
  });
  await mount(<AccountantsCopyPage />);
  const t = await until(() => (textOf().includes('Not available here') ? textOf() : null), 'the accountant view of the page');
  check(/Not available here.*the Accountant tools Client Data Review fixes, Reclassify Transactions, .*Adjust Sales Tax Due and Period Copy/.test(t), `the tools are named (got "${t}")`);
  check(t.includes('Batch Enter Transactions and Working Trial Balance adjustments work here too'), 'Batch Enter is named as working');
  check(t.includes('Kept in this copy only: Review List Changes marks'), 'the list-change marks are named as kept in the copy');
});

domTest("the client's own file gets no tool note", async () => {
  const t = await bannerOn('/accountant/reclassify', { mode: 'client', current: { dividingDate: '2026-03-31' } });
  check(t.includes('Your accountant has an Accountant'), `the client banner (got "${t}")`);
  check(!t.includes("can't be used"), 'no tool note in the client file');
});

runDomTests();
