// Gap audit F02-07 / F33-02 / F38-11 (review item C5): the Reconcile screen had no screen test.
// Driven here in a browser window (test/reconcileScreen.dom.test.ts):
//  - start a reconciliation, tick transactions, Unmark All asks first when more than one is
//    ticked (and Cancel keeps the ticks), Mark All, Finish;
//  - Undo Last Reconciliation asks first and sends the statement date the screen showed.
import * as React from 'react';
import ReconcilePage from '@/app/reconcile/page';
import { Toaster } from '@/components/ui';
import { Money } from '@/lib/money';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const BA = 'ba-1';
const GL = 'gl-1';
const RECON = 'rec-1';
const BANK_ACCOUNT = {
  id: BA,
  accountId: GL,
  bankName: 'First Bank',
  accountNumber: '123456789',
  glAccountName: 'Checking',
  glAccountCode: '1000',
  glAccountType: 'asset',
  glAccountSubtype: 'checking',
  lastReconciledDate: null,
  lastReconciledBalance: null,
};
const info = (lastReconciledDate: string | null) => ({
  bankAccountId: BA,
  bankName: 'First Bank',
  glAccountId: GL,
  glAccountName: 'Checking',
  glAccountCode: '1000',
  glType: 'asset',
  isCreditCard: false,
  isLiability: false,
  lastReconciledDate,
  beginningBalance: lastReconciledDate ? '500.00' : '0.00',
  recomputedBalance: lastReconciledDate ? '500.00' : '0.00',
  discrepancy: '0.00',
  currency: null,
});
/** Three register lines: a deposit of 100, a deposit of 50, a check of 30. */
const LINES = [
  { journalEntryLineId: 'l1', journalEntryId: 'j1', date: '2026-11-03T00:00:00.000Z', description: 'Deposit A', reference: null, debit: '100.00', credit: null, memo: null },
  { journalEntryLineId: 'l2', journalEntryId: 'j2', date: '2026-11-10T00:00:00.000Z', description: 'Deposit B', reference: null, debit: '50.00', credit: null, memo: null },
  { journalEntryLineId: 'l3', journalEntryId: 'j3', date: '2026-11-20T00:00:00.000Z', description: 'Check to Landlord', reference: '1001', debit: null, credit: '30.00', memo: null },
];
const STATEMENT = '120.00';

const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH' && c.path === `/api/reconciliations/${RECON}`).map((c) => c.body as Record<string, unknown>);
const boxes = () => $$<HTMLInputElement>('table input[type="checkbox"]');
const ticked = () => boxes().filter((b) => b.checked).length;
const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(title)) ?? null;

domTest('Reconcile: start, tick, Unmark All asks first, Mark All and Finish', async () => {
  const cleared = new Set<string>();
  /** The service's totals for what is ticked now. */
  const progress = () => {
    let sum = Money.add('0');
    for (const l of LINES) if (cleared.has(l.journalEntryLineId)) sum = Money.add(sum, Money.sub(l.debit ?? '0', l.credit ?? '0'));
    return { reconciliationId: RECON, statementBalance: STATEMENT, clearedBalance: Money.toString(sum), difference: Money.toString(Money.sub(STATEMENT, sum)) };
  };
  let completed = false;
  const recon = {
    id: RECON,
    bankAccountId: BA,
    statementDate: '2026-11-30T00:00:00.000Z',
    statementBalance: STATEMENT,
    reconciledBalance: null,
    status: 'in_progress',
    createdAt: '2026-12-01T00:00:00.000Z',
    completedAt: null,
    bankName: 'First Bank',
    accountNumber: '123456789',
  };
  const calls = stubFetch({
    'GET /api/bank-accounts': [BANK_ACCOUNT],
    'GET /api/reconciliations': () => (completed ? [{ ...recon, status: 'completed', reconciledBalance: STATEMENT, completedAt: '2026-12-01T00:00:00.000Z' }] : []),
    'GET /api/accounts': [],
    'GET /api/reconciliations/info': info(null),
    'POST /api/reconciliations': recon,
    [`GET /api/reconciliations/${RECON}/clearable`]: () => LINES.map((l) => ({ ...l, isCleared: cleared.has(l.journalEntryLineId) })),
    [`GET /api/reconciliations/${RECON}`]: progress,
    [`PATCH /api/reconciliations/${RECON}`]: (call: FetchCall) => {
      const b = call.body as { action: string; journalEntryLineId?: string; journalEntryLineIds?: string[]; isCleared?: boolean };
      if (b.action === 'toggleCleared') {
        if (b.isCleared) cleared.add(b.journalEntryLineId!);
        else cleared.delete(b.journalEntryLineId!);
      } else if (b.action === 'setClearedMany') {
        for (const id of b.journalEntryLineIds ?? []) {
          if (b.isCleared) cleared.add(id);
          else cleared.delete(id);
        }
      } else if (b.action === 'complete') {
        completed = true;
        return { ok: true };
      }
      return progress();
    },
  });
  await mount(
    <>
      <Toaster />
      <ReconcilePage />
    </>,
  );

  // Start: account, statement date and ending balance.
  await until(() => $('#recon-bank-account option[value="ba-1"]'), 'the bank account in the list');
  await setValue($<HTMLSelectElement>('#recon-bank-account'), BA, 'the bank account');
  await until(() => textOf().includes('Beginning Balance'), 'the account info');
  await setValue($<HTMLInputElement>('#recon-statement-date'), '2026-11-30', 'the statement date');
  await setValue($<HTMLInputElement>('#recon-statement-balance'), STATEMENT, 'the statement balance');
  await click(button('Start Reconciliation'), 'Start Reconciliation');
  const started = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/reconciliations'), 'the reconciliation is started');
  const sb = started.body as Record<string, unknown>;
  equal(sb.bankAccountId, BA, 'started for the account picked');
  equal(sb.statementBalance, STATEMENT, 'with the ending balance typed');
  check(String(sb.statementDate).startsWith('2026-11-30'), `with the statement date (got ${String(sb.statementDate)})`);
  await until(() => boxes().length === 3, 'the transactions to clear');
  check(textOf().includes('(0 of 3 cleared)'), 'nothing is cleared yet');
  check((button('Finish Reconciliation') as HTMLButtonElement).disabled, 'Finish waits for a difference of 0.00');

  // Tick the two deposits.
  await click(boxes()[0], 'tick Deposit A');
  await until(() => ticked() === 1, 'Deposit A ticked');
  await click(boxes()[1], 'tick Deposit B');
  await until(() => ticked() === 2 && textOf().includes('(2 of 3 cleared)'), 'both deposits ticked');
  equal(patches(calls).filter((b) => b.action === 'toggleCleared').length, 2, 'one request per tick');

  // Unmark All with two ticked asks first; Cancel keeps both ticks and sends nothing.
  await click(button('Unmark All'), 'Unmark All');
  const asked = await until(() => dialogTitled('Unmark all?'), 'the Unmark All question');
  check(textOf(asked).includes('all 2 transactions marked so far'), `the question counts the ticks (got "${textOf(asked)}")`);
  equal(patches(calls).filter((b) => b.action === 'setClearedMany').length, 0, 'nothing is unmarked before the answer');
  await click(button('Cancel', asked), 'Cancel');
  await until(() => !dialogTitled('Unmark all?'), 'the question closes');
  equal(ticked(), 2, 'Cancel keeps the ticks');
  equal(patches(calls).filter((b) => b.action === 'setClearedMany').length, 0, 'Cancel sends nothing');

  // Asked again and confirmed: one request unmarks both.
  await click(button('Unmark All'), 'Unmark All');
  const again = await until(() => dialogTitled('Unmark all?'), 'the Unmark All question again');
  await click(button('Unmark All', again), 'confirm Unmark All');
  await until(() => ticked() === 0, 'every tick is cleared');
  const unmark = patches(calls).filter((b) => b.action === 'setClearedMany');
  equal(unmark.length, 1, 'one Unmark All request');
  equal(unmark[0].isCleared, false, 'it unmarks');
  equal(JSON.stringify([...(unmark[0].journalEntryLineIds as string[])].sort()), JSON.stringify(['l1', 'l2']), 'the two ticked lines');
  await until(() => !dialogTitled('Unmark all?'), 'the question closes after Unmark All');

  // A single tick is undone without a question.
  await click(boxes()[2], 'tick the check');
  await until(() => ticked() === 1, 'the check ticked');
  await click(button('Unmark All'), 'Unmark All with one tick');
  await until(() => ticked() === 0, 'the one tick is cleared');
  check(!dialogTitled('Unmark all?'), 'no question for a single tick');

  // Mark All: every line cleared, difference 0.00, Finish.
  await click(button('Mark All'), 'Mark All');
  await until(() => ticked() === 3, 'every line ticked');
  await until(() => !(button('Finish Reconciliation') as HTMLButtonElement).disabled, 'Finish is offered at 0.00');
  await click(button('Finish Reconciliation'), 'Finish Reconciliation');
  await until(() => patches(calls).some((b) => b.action === 'complete'), 'the reconciliation is finished');
  await until(() => textOf().includes('Reconciliation History') && textOf().includes('Completed'), 'back on the list with the finished reconciliation');
  check(!patches(calls).some((b) => b.action === 'complete' && b.adjust), 'finished without an adjustment');
  await unmount();
});

domTest('Reconcile: Undo Last Reconciliation asks first and sends the statement date shown', async () => {
  let last: string | null = '2026-10-31T00:00:00.000Z';
  const calls = stubFetch({
    'GET /api/bank-accounts': [{ ...BANK_ACCOUNT, lastReconciledDate: last, lastReconciledBalance: '500.00' }],
    'GET /api/reconciliations': [],
    'GET /api/accounts': [],
    'GET /api/reconciliations/info': () => info(last),
    'POST /api/reconciliations/undo': () => {
      last = null;
      return { adjustmentsKept: [] };
    },
  });
  await mount(
    <>
      <Toaster />
      <ReconcilePage />
    </>,
  );
  await until(() => $('#recon-bank-account option[value="ba-1"]'), 'the bank account in the list');
  await setValue($<HTMLSelectElement>('#recon-bank-account'), BA, 'the bank account');
  await click(await until(() => button('Undo Last Reconciliation'), 'Undo Last Reconciliation'), 'Undo Last Reconciliation');
  const asked = await until(() => dialogTitled('Undo last reconciliation?'), 'the Undo question');
  equal(calls.filter((c) => c.path === '/api/reconciliations/undo').length, 0, 'nothing is undone before the answer');
  await click(button('Undo', asked), 'confirm Undo');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/reconciliations/undo'), 'the undo is sent');
  const b = sent.body as Record<string, unknown>;
  equal(b.bankAccountId, BA, 'for the account picked');
  equal(b.expectStatementDate, '2026-10-31T00:00:00.000Z', 'naming the reconciliation the screen showed');
  await until(() => textOf().includes('Last reconciliation undone.'), 'the screen says it is undone');
  await until(() => !button('Undo Last Reconciliation'), 'nothing left to undo');
  await settle(50);
  await unmount();
});

runDomTests();
