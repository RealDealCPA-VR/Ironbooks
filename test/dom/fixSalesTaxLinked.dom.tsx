// Gap audit B047 (F53-05): Fix Incorrectly Recorded Sales Tax could link a line to an agency, but a
// linked line left the list and could not be unlinked from the screen. The screen now lists the
// linked lines (agency and kind) with an Unlink button that sends { action: 'unlink', lineId }.
import * as React from 'react';
import FixSalesTaxPage from '@/app/accountant/fix-sales-tax/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

const LINE = '11111111-1111-4111-8111-111111111111';
const ENTRY = '22222222-2222-4222-8222-222222222222';
const STATE = '33333333-3333-4333-8333-333333333333';
const COUNTY = '44444444-4444-4444-8444-444444444444';

const linkedRow = {
  lineId: LINE,
  entryId: ENTRY,
  entryNumber: 17,
  date: '2026-03-01T12:00:00.000Z',
  description: 'Paid county sales tax',
  accountName: '2200 · Sales Tax Payable',
  amount: '25.00',
  agencyId: STATE,
  agencyName: 'State Dept of Revenue',
  kind: 'payment',
  note: null,
};

const issueRow = {
  issue: 'liability_unattributed',
  lineId: LINE,
  entryId: ENTRY,
  entryNumber: 17,
  date: '2026-03-01T12:00:00.000Z',
  description: 'Paid county sales tax',
  accountName: '2200 · Sales Tax Payable',
  amount: '25.00',
  suggestedAgencyId: null,
  explanation: 'Money was taken out of Sales Tax Payable without using Pay Sales Tax.',
};

domTest('Fix Incorrectly Recorded Sales Tax: a linked line is listed and can be unlinked', async () => {
  let unlinked = false;
  const calls = stubFetch({
    'GET /api/tax-agencies': [
      { id: STATE, name: 'State Dept of Revenue' },
      { id: COUNTY, name: 'County Tax Office' },
    ],
    'GET /api/accountant/sales-tax/fix': () => (unlinked ? { issues: [issueRow], linked: [] } : { issues: [], linked: [linkedRow] }),
    'POST /api/accountant/sales-tax/fix': (call: { body: unknown }) => {
      const b = call.body as { action?: string; lineId?: string };
      if (b.action === 'unlink' && b.lineId === LINE) unlinked = true;
      return { ok: true };
    },
  });
  await mount(
    <>
      <Toaster />
      <FixSalesTaxPage />
    </>,
  );

  // Nothing to fix, but the linked line is listed with its agency and kind.
  await until(() => $(`tr[data-linked-line="${LINE}"]`), 'the linked line');
  check(textOf().includes('Sales tax looks right'), 'the issues list is empty');
  const row = $(`tr[data-linked-line="${LINE}"]`);
  check(textOf(row).includes('State Dept of Revenue'), `the agency is shown (got "${textOf(row)}")`);
  check(textOf(row).includes('Tax payment'), `the kind is shown (got "${textOf(row)}")`);
  check(textOf(row).includes('#17'), 'the entry number is shown');

  // Unlink sends the line id and the line goes back to the list to fix.
  await click(button('Unlink', row!), 'Unlink');
  const post = await until(() => calls.find((c) => c.method === 'POST'), 'the unlink request');
  equal(JSON.stringify(post.body), JSON.stringify({ action: 'unlink', lineId: LINE }), 'the unlink body');
  await until(() => !$('[data-linked-sales-tax]'), 'the linked list is gone once nothing is linked');
  await until(() => button('It was a tax payment'), 'the line is back among the items to fix');
  check(!textOf().includes('Sales tax looks right'), 'the issues list shows the line again');
  equal($$('tr[data-linked-line]').length, 0, 'no linked rows left');
});

runDomTests();
