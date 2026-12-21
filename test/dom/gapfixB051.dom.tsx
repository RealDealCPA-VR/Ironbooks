// Gap audit batch B051, driven in a browser window (test/gapfixB051.dom.test.ts):
//  - F37-04 Purchase Orders: Close asks first, and a P.O. closed by hand has Reopen; one closed by
//    billing everything has not.
//  - F03-09 Conversion Assistant: a Trial Balance line with no fitting account can get a new one
//    ("Add it as a new account…"), started from the line's number and name, and the line uses it.
//  - F43-07 General Ledger wizard: the imports already in the books are listed, and the proof saved
//    with each opens again.
//  - F43-10 Open invoices and bills: the customers / vendors the books lack can be left out.
import * as React from 'react';
import PurchaseOrdersPage from '@/app/purchase-orders/page';
import { ConversionAssistant } from '@/app/qb-import/ConversionAssistant';
import { GlWizard } from '@/app/qb-import/GlWizard';
import { OpenItemsImport } from '@/app/qb-import/OpenItemsImport';
import { Toaster } from '@/components/ui';
import { chooseSelectValue } from '@/lib/selectSearch';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body as Record<string, unknown>);
const lastDialog = () => {
  const all = $$('[role="dialog"]');
  return all.length ? all[all.length - 1] : null;
};

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

// ---------------------------------------------------------------------------
// F37-04 Purchase Orders: Close asks first; Reopen
// ---------------------------------------------------------------------------

domTest('Purchase orders: Close asks first, and a P.O. closed by hand can be reopened', async () => {
  const po = (n: number, extra: Record<string, unknown>) => ({
    id: `p${n}`,
    poNumber: n,
    refNumber: `PO-${n}`,
    vendorId: 'v1',
    date: '2026-03-03T00:00:00.000Z',
    expectedDate: null,
    total: '40.00',
    status: 'open',
    convertedBillId: null,
    closedManually: false,
    memo: null,
    ...extra,
  });
  const rows = [
    po(1, {}),
    po(2, { status: 'closed', closedManually: true }),
    po(3, { status: 'closed', convertedBillId: 'b1' }),
  ];
  const act = (n: number) => (call: FetchCall) => {
    const row = rows.find((r) => r.id === `p${n}`)!;
    const action = (call.body as { action: string }).action;
    if (action === 'close') Object.assign(row, { status: 'closed', closedManually: true });
    if (action === 'reopen') Object.assign(row, { status: 'open', closedManually: false });
    return row;
  };
  const calls = stubFetch({
    'GET /api/purchase-orders': () => rows.map((r) => ({ ...r })),
    'GET /api/vendors': [{ id: 'v1', displayName: 'Supplier' }],
    'GET /api/accounts': [],
    'GET /api/items': { items: [] },
    'POST /api/purchase-orders/p1': act(1),
    'POST /api/purchase-orders/p2': act(2),
  });
  await mount(
    <>
      <Toaster />
      <PurchaseOrdersPage />
    </>,
  );
  const row = (n: number) => $(`#po-row-p${n}`);
  await until(() => row(1), 'the purchase orders are listed');
  check(button('Reopen', row(2)!), 'the P.O. closed by hand offers Reopen');
  check(!button('Reopen', row(3)!), 'the P.O. closed by billing everything does not');
  check(!button('Reopen', row(1)!), 'an open P.O. has nothing to reopen');

  // Close asks first; Cancel sends nothing.
  await click(button('Close', row(1)!), 'Close on PO-1');
  const ask = await until(lastDialog, 'the Close question');
  check(textOf(ask).includes('Close PO #PO-1?'), `the question names the P.O. (got "${textOf(ask)}")`);
  check(textOf(ask).includes('You can reopen it later'), 'it says the close can be undone');
  equal(posts(calls, '/api/purchase-orders/p1').length, 0, 'nothing is closed while the question is open');
  await click(button('Cancel', ask), 'Cancel');
  await until(() => !lastDialog(), 'the question closes');
  equal(posts(calls, '/api/purchase-orders/p1').length, 0, 'Cancel closes nothing');

  // Close PO closes it, and the row then offers Reopen.
  await click(button('Close', row(1)!), 'Close on PO-1 again');
  await click(button('Close PO', await until(lastDialog, 'the Close question')), 'Close PO');
  await until(() => posts(calls, '/api/purchase-orders/p1').length === 1 || null, 'the close is sent');
  equal(JSON.stringify(posts(calls, '/api/purchase-orders/p1')[0]), JSON.stringify({ action: 'close' }), 'the close action');
  await until(() => button('Reopen', row(1)!), 'PO-1 now offers Reopen');

  // Reopen sends the reopen action, and the P.O. can be edited and closed again.
  await click(button('Reopen', row(2)!), 'Reopen on PO-2');
  await until(() => posts(calls, '/api/purchase-orders/p2').length === 1 || null, 'the reopen is sent');
  equal(JSON.stringify(posts(calls, '/api/purchase-orders/p2')[0]), JSON.stringify({ action: 'reopen' }), 'the reopen action');
  await until(() => button('Close', row(2)!), 'PO-2 is open again (Close is back)');
  check(button('Edit', row(2)!), 'and it can be edited');
  check(!button('Reopen', row(2)!), 'Reopen is gone');
  await unmount();
});

// ---------------------------------------------------------------------------
// F03-09 Conversion Assistant: Add it as a new account
// ---------------------------------------------------------------------------

domTest('Conversion Assistant: a Trial Balance line with no fitting account gets a new one', async () => {
  const RENT = id(1);
  const NEW = id(2);
  const LABEL = '6420 · Office Rent';
  const sent: Array<Record<string, string>> = [];
  const file = (name: string, kind: string, label: string) => ({ name, kind, label, dates: { asOf: '2025-12-31' }, basis: 'accrual', count: 3, problems: [] });
  const calls = stubFetch({
    'GET /api/accounts': [{ id: RENT, code: '6400', name: 'Rent', type: 'expense', subtype: 'operating_expenses', isActive: true }],
    'GET /api/accounts/tax-lines': { form: null },
    'GET /api/preferences': { company: {}, my: {} },
    'GET /api/conversion': { checklist: null },
    'POST /api/accounts': (call: FetchCall) => {
      const b = call.body as { code: string; name: string; qbType: string };
      return { id: NEW, code: b.code, name: b.name, type: 'expense', subtype: 'operating_expenses', isActive: true };
    },
    'POST /api/conversion': (call: FetchCall) => {
      const b = call.body as { action: string; files: Array<{ name: string }>; accounts?: Record<string, string> };
      if (b.action === 'plan') {
        return {
          path: 'start-fresh',
          files: [file('Trial Balance.csv', 'trial-balance', 'Trial Balance as of Dec 31, 2025')],
          steps: [],
          balancesAsOf: '2025-12-31',
          problems: [],
          notes: [],
        };
      }
      if (b.action === 'opening') {
        return {
          asOf: '2025-12-31',
          lines: [{ key: 'office rent', label: LABEL, balance: '900.00', account: null, reason: null, current: '0.00', post: '0.00' }],
          unmatched: 1,
          totals: { debits: '900.00', credits: '900.00', balanced: true },
          toPost: 0,
          problems: [],
          warnings: [],
        };
      }
      sent.push(b.accounts ?? {});
      return { plan: { path: 'start-fresh', files: [], steps: [], problems: [], notes: [] }, rehearsal: true, steps: [], card: null, runId: null };
    },
  });
  await mount(
    <>
      <Toaster />
      <ConversionAssistant />
    </>,
  );
  const dt = new DataTransfer();
  dt.items.add(new File(['x'], 'Trial Balance.csv', { type: 'text/csv' }));
  const zone = await until(() => $('[data-testid="conversion-drop"]'), 'the drop zone');
  for (const type of ['dragenter', 'dragover', 'drop']) zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  const select = await until(() => $<HTMLSelectElement>(`[aria-label="Account for ${LABEL}"]`), 'the unmatched line');
  const options = Array.from(select.options).map((o) => o.textContent);
  equal(JSON.stringify(options), JSON.stringify(['Choose an account…', '6400 Rent', 'Add it as a new account…']), 'the chart, then a new account');

  chooseSelectValue(select, '__new_account__');
  await settle();
  const win = await until(() => (textOf(lastDialog()).includes('Add Account') ? lastDialog() : null), 'the Add Account window');
  equal($<HTMLInputElement>('#acc-code', win)?.value, '6420', "the line's number");
  equal($<HTMLInputElement>('#acc-name', win)?.value, 'Office Rent', "the line's name");
  equal($<HTMLSelectElement>(`[aria-label="Account for ${LABEL}"]`)?.value, '', 'no account chosen while the window is open');
  check(button('Rehearse')?.disabled, 'Rehearse still waits for the account');
  await setValue($<HTMLSelectElement>('#acc-type', win), 'expense', 'the account type');
  await click(button('Create Account', win), 'Create Account');

  await until(() => posts(calls, '/api/accounts').length === 1 || null, 'the account is created');
  const made = posts(calls, '/api/accounts')[0];
  equal(JSON.stringify([made.code, made.name, made.qbType]), JSON.stringify(['6420', 'Office Rent', 'expense']), 'as typed in the window');
  await until(() => $<HTMLSelectElement>(`[aria-label="Account for ${LABEL}"]`)?.value === NEW || null, 'the line uses the new account');
  check(
    Array.from($<HTMLSelectElement>(`[aria-label="Account for ${LABEL}"]`)!.options).some((o) => o.textContent === '6420 Office Rent'),
    'the new account is on the list',
  );
  await until(() => !button('Rehearse')?.disabled || null, 'Rehearse is ready');
  await click(button('Rehearse'), 'Rehearse');
  await until(() => sent.length === 1 || null, 'the rehearsal');
  equal(JSON.stringify(sent[0]), JSON.stringify({ 'office rent': NEW }), 'the rehearsal uses the new account');
  await unmount();
});

// ---------------------------------------------------------------------------
// F43-07 General Ledger wizard: past imports and their proof
// ---------------------------------------------------------------------------

domTest('General Ledger wizard: past imports are listed and their proof opens again', async () => {
  const row = (accountId: string, code: string, name: string, amount: string) => ({
    accountId,
    code,
    name,
    qbAccounts: [name],
    expected: amount,
    actual: amount,
    difference: '0.00',
    trialBalance: null,
    trialBalanceDifference: null,
  });
  const proof = {
    asOf: '2024-03-31',
    rows: [row('a1', '10100', 'Checking', '500.00'), row('a2', '30000', 'Opening Balance Equity', '-500.00')],
    allMatch: true,
    mismatches: 0,
    trialBalanceCompared: false,
    trialBalanceMatches: false,
    ledger: { debits: '500.00', credits: '500.00', balanced: true },
    suspense: null,
    tbUnmatched: [],
  };
  stubFetch({
    'GET /api/qb-import/gl': {
      imports: [
        {
          id: 'g1',
          fileName: 'General Ledger 2024.xlsx',
          periodStart: '2024-01-01T00:00:00.000Z',
          periodEnd: '2024-03-31T00:00:00.000Z',
          entriesPosted: 42,
          entriesSkipped: 0,
          accountsCreated: 7,
          varianceAmount: null,
          proof: { proof, counts: {}, review: [] },
          createdAt: '2024-04-02T15:00:00.000Z',
        },
        {
          id: 'g2',
          fileName: 'Old ledger.csv',
          periodStart: null,
          periodEnd: '2023-12-31T00:00:00.000Z',
          entriesPosted: 3,
          entriesSkipped: 0,
          accountsCreated: 0,
          varianceAmount: '12.50',
          proof: {},
          createdAt: '2024-01-05T15:00:00.000Z',
        },
      ],
    },
  });
  await mount(<GlWizard />);
  const list = await until(() => $('[data-testid="gl-past-imports"]'), 'the list of past imports');
  check(textOf(list).includes('General Ledger imports already in your books'), 'the heading');
  check(textOf(list).includes('General Ledger 2024.xlsx'), 'the report');
  check(textOf(list).includes('Jan 1, 2024 to Mar 31, 2024'), `the period (got "${textOf(list)}")`);
  check(textOf(list).includes('$12.50 Dr posted to QB Import Suspense'), 'a variance posted to suspense is named');
  check(!$('[data-testid="gl-past-proof"]'), 'no proof until asked');

  const showFirst = $$<HTMLButtonElement>('button', list).filter((b) => textOf(b) === 'Show proof')[0];
  await click(showFirst, 'Show proof of the first import');
  const shown = await until(() => $('[data-testid="gl-past-proof"]'), 'the proof');
  check(textOf(shown).includes('Proof of General Ledger 2024.xlsx'), 'the proof of that import');
  check(textOf(shown).includes('All 2 accounts match'), 'its account-by-account result');
  const everyAccount = $$<HTMLInputElement>('input[type="checkbox"]', shown)[0];
  await click(everyAccount, 'Show every account');
  await until(() => textOf($('[data-testid="gl-past-proof"]')).includes('10100 Checking') || null, 'each account of the proof');

  // An import whose proof was not saved says so instead of showing an empty proof.
  const showSecond = $$<HTMLButtonElement>('button', list).filter((b) => textOf(b) === 'Show proof')[0];
  await click(showSecond, 'Show proof of the second import');
  await until(() => textOf($('[data-testid="gl-past-proof"]')).includes('The proof of this import was not saved with it.') || null, 'the note');
  await click(button('Hide proof', list), 'Hide proof');
  await until(() => !$('[data-testid="gl-past-proof"]'), 'the proof closes');
  await unmount();

  // No import yet: nothing is shown.
  stubFetch({ 'GET /api/qb-import/gl': { imports: [] } });
  await mount(<GlWizard />);
  await settle(150);
  check(!$('[data-testid="gl-past-imports"]'), 'no list without imports');
  await unmount();
});

// ---------------------------------------------------------------------------
// F43-10 Open invoices and bills: names the books lack can be left out
// ---------------------------------------------------------------------------

domTest('Open invoices: the customers the books lack are added unless the person unticks it', async () => {
  const REC = { control: '0.00', aging: '0.00', difference: '0.00', inBalance: true };
  const calls = stubFetch({
    'GET /api/qb-import/open-items': { ar: REC, ap: REC },
    'POST /api/qb-import/open-items': (call: FetchCall) => {
      const b = call.body as { action: string };
      if (b.action === 'import') return { invoices: 1, bills: 0, credits: 0, skipped: 1, issues: [], reconciliation: { ar: REC, ap: REC } };
      return {
        side: 'ar',
        items: [
          { kind: 'invoice', name: 'Acme', date: '2025-12-31', number: '1001', openBalance: '500.00', exists: false, nameFound: true, changedFrom: null },
          { kind: 'invoice', name: 'New Co', date: '2025-12-31', number: '1002', openBalance: '200.00', exists: false, nameFound: false, changedFrom: null },
        ],
        totals: { documents: '700.00', credits: '0.00', net: '700.00' },
        missingNames: ['New Co'],
        warnings: [],
        changed: [],
        controlAccount: null,
        controlAccounts: [],
        alreadyInGlSuggested: false,
        heldElsewhere: null,
      };
    },
  });
  await mount(<OpenItemsImport />);
  await click(button('Type balances in'), 'Type balances in');
  await setValue($<HTMLInputElement>('input[aria-label="Name"]'), 'Acme', 'the name');
  await setValue($<HTMLInputElement>('input[aria-label="Date"]'), '2025-12-31', 'the date');
  await setValue($<HTMLInputElement>('input[aria-label="Amount"]'), '500', 'the amount');
  await click(button('Check the balances'), 'Check the balances');
  const createButton = () => button(/^Create \d+ documents?$/);
  await until(createButton, 'the preview');
  const names = () => $$('label').find((l) => textOf(l).includes('not in my books yet'))?.querySelector<HTMLInputElement>('input') ?? null;
  check(names()?.checked, 'adding the missing customers is the default');
  check(textOf().includes('Add the customers that are not in my books yet: New Co.'), 'the names are listed');
  equal(createButton()?.textContent?.trim(), 'Create 2 documents', 'both invoices would be created');
  equal(posts(calls, '/api/qb-import/open-items')[0].createMissingNames, true, 'the check is sent with the default');

  await click(names(), 'the missing customers box');
  equal(names()?.checked, false, 'unticked');
  equal(createButton()?.textContent?.trim(), 'Create 1 document', 'only the invoice of a known customer');
  const newCoRow = $$('tr').find((r) => textOf(r).includes('New Co'));
  check(newCoRow && textOf(newCoRow).includes('Left out'), 'New Co is shown as left out');

  await click(createButton(), 'Create');
  await until(() => posts(calls, '/api/qb-import/open-items').some((b) => b.action === 'import') || null, 'the import');
  const sentImport = posts(calls, '/api/qb-import/open-items').find((b) => b.action === 'import')!;
  equal(sentImport.createMissingNames, false, 'the import is told not to add customers');
  await unmount();
});

runDomTests();
