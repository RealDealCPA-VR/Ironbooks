// Gap audit F18-03 (follow-up B214): the Expense Reports screen had no 30-second Undo. The server
// half (version column 0108, the 'expense-reports' adapter in lib/services/undo.ts) and the client
// list (lib/undoClient.ts UNDO_RESOURCES) are in; the screen itself needs no code, because every
// save goes through lib/client.ts and the app-wide tracker. These checks run the real screen with
// the real UndoToast and confirm it: Void, Edit and New Report each prepare and arm an Undo, the
// toast offers it, and a change carries the version the screen loaded (record locking).
import * as React from 'react';
import ExpenseReportsPage from '@/app/expense-reports/page';
import UndoToast from '@/components/UndoToast';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until, type FetchAnswer, type FetchCall } from './kit';

// Undo only follows writes to an id that looks like one (lib/undoClient.ts PATH_RE).
const DRAFT_ID = '1b2c3d4e-0000-4000-8000-00000000000d';
const PAID_ID = '1b2c3d4e-0000-4000-8000-00000000000a';
const NEW_ID = '1b2c3d4e-0000-4000-8000-00000000000e';

const base = { employeeId: 'e1', submittedAt: null, postedEntryId: null, createdAt: '2026-03-09T00:00:00.000Z' };
const DRAFT = { ...base, id: DRAFT_ID, title: 'Draft trip', status: 'draft', total: '10.00', updatedAt: '2026-03-09T10:00:00.000Z' };
const PAID = { ...base, id: PAID_ID, title: 'Paid trip', status: 'reimbursed', total: '42.50', postedEntryId: 'je-1', updatedAt: '2026-03-11T09:30:00.000Z' };

const ACCOUNTS = [
  { id: 'a-1000', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
  { id: 'a-5100', code: '5100', name: 'Travel', type: 'expense', subtype: 'operating_expenses', isActive: true },
];

interface Sent {
  method: string;
  path: string;
  version: string | null;
}

/**
 * The page's API answered from `extra`, plus the undo endpoints. Also records the version header
 * each request carried (the kit's log keeps the body only).
 */
function setup(extra: Record<string, FetchAnswer>) {
  const calls = stubFetch({
    'GET /api/expense-reports': [DRAFT, PAID],
    'GET /api/employees': [{ id: 'e1', firstName: 'Ana', lastName: 'Ruiz', isActive: true }],
    'GET /api/accounts': ACCOUNTS,
    'POST /api/undo/prepare': { token: 'undo-er-1' },
    'POST /api/undo/commit': (c: FetchCall) => {
      const b = c.body as { kind: string };
      return {
        token: 'undo-er-1',
        label: 'expense report',
        kind: b.kind,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
        message: `Expense report ${b.kind === 'void' ? 'voided' : b.kind === 'create' ? 'created' : 'saved'}.`,
      };
    },
    'POST /api/undo/undo-er-1': { message: 'Undone: the expense report is back as it was.' },
    ...extra,
  });
  const sent: Sent[] = [];
  const stub = window.fetch;
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, window.location.href);
    const path = url.protocol === 'file:' ? url.pathname.replace(/^\/[A-Za-z]:/, '') : url.pathname;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    sent.push({ method: (init?.method ?? 'GET').toUpperCase(), path, version: headers['x-expected-updated-at'] ?? null });
    return stub(input, init);
  }) as typeof window.fetch;
  const undoCalls = () => calls.filter((c) => c.path.startsWith('/api/undo/'));
  return { calls, sent, undoCalls };
}

async function mountPage() {
  await mount(
    <>
      <ExpenseReportsPage />
      <Toaster />
      <UndoToast />
    </>,
  );
  await until(() => rowOf('Paid trip'), 'the report rows', 5000);
}

function rowOf(title: string): HTMLTableRowElement | null {
  return $$<HTMLTableRowElement>('tbody tr').find((r) => textOf(r).includes(title)) ?? null;
}

const dialogWith = (text: string) => $$('[role="dialog"]').find((d) => textOf(d).includes(text)) ?? null;
const undoButton = () => button(/^Undo: /);

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

domTest('Expense Reports: Void prepares an Undo, sends the loaded version, and the toast undoes it', async () => {
  const { calls, sent, undoCalls } = setup({
    [`DELETE /api/expense-reports/${PAID_ID}`]: { action: 'void', report: { ...PAID, status: 'void' } },
  });
  await mountPage();
  await click(button('Void', rowOf('Paid trip')!), 'Void on the reimbursed report');
  await click(button('Void', (await until(() => dialogWith('Void report?'), 'the question'))!), 'Void in the question');
  await until(() => undoCalls().some((c) => c.path === '/api/undo/commit'), 'the Undo to be armed');

  const order = calls.filter((c) => c.path.startsWith('/api/undo/') || c.method === 'DELETE').map((c) => `${c.method} ${c.path}`);
  equal(
    JSON.stringify(order),
    JSON.stringify(['POST /api/undo/prepare', `DELETE /api/expense-reports/${PAID_ID}`, 'POST /api/undo/commit']),
    'the report is snapshotted before the void and the Undo armed after it',
  );
  equal(JSON.stringify(undoCalls()[0].body), JSON.stringify({ resource: 'expense-reports', kind: 'void', id: PAID_ID }), 'what is prepared');
  equal(
    JSON.stringify(undoCalls()[1].body),
    JSON.stringify({ resource: 'expense-reports', kind: 'void', token: 'undo-er-1', id: PAID_ID }),
    'what is armed',
  );
  const del = sent.find((s) => s.method === 'DELETE');
  equal(del?.version ?? null, PAID.updatedAt, 'the void carries the version the list loaded');

  const undo = await until(undoButton, 'the Undo toast');
  check((undo.getAttribute('aria-label') ?? '').includes('Expense report voided.'), 'the toast names what was done');
  await click(undo, 'Undo in the toast');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/undo/undo-er-1'), 'the Undo to be sent');
  await until(() => textOf().includes('Undone: the expense report is back as it was.'), 'the result of the Undo');
});

domTest('Expense Reports: saving an edit arms an Undo of the change, with the version the window loaded', async () => {
  const opened = { ...DRAFT, updatedAt: '2026-03-10T08:00:00.000Z' };
  const { sent, undoCalls } = setup({
    [`GET /api/expense-reports/${DRAFT_ID}`]: {
      ...opened,
      lines: [{ id: 'l1', accountId: 'a-5100', date: '2026-03-08T00:00:00.000Z', description: 'Taxi', amount: '10.00' }],
    },
    [`PATCH /api/expense-reports/${DRAFT_ID}`]: { ...opened, total: '12.00', updatedAt: '2026-03-10T08:05:00.000Z' },
  });
  await mountPage();
  await click(button('Edit', rowOf('Draft trip')!), 'Edit on the draft');
  const dialog = await until(() => dialogWith('Edit Expense Report'), 'the edit window');
  await until(() => ($<HTMLInputElement>('#nr-amt-0', dialog)?.value === '10.00' ? true : null), 'the saved amount');
  await setValue($<HTMLInputElement>('#nr-amt-0', dialog), '12.00', 'the amount');
  await click(button('Save Changes', dialog), 'Save Changes');
  await until(() => undoCalls().some((c) => c.path === '/api/undo/commit'), 'the Undo to be armed');

  equal(JSON.stringify(undoCalls()[0].body), JSON.stringify({ resource: 'expense-reports', kind: 'update', id: DRAFT_ID }), 'the change is prepared');
  equal(
    JSON.stringify(undoCalls()[1].body),
    JSON.stringify({ resource: 'expense-reports', kind: 'update', token: 'undo-er-1', id: DRAFT_ID }),
    'and armed',
  );
  const patch = sent.find((s) => s.method === 'PATCH');
  equal(patch?.version ?? null, opened.updatedAt, 'the save carries the version the edit window loaded');
  await until(undoButton, 'the Undo toast');
});

domTest('Expense Reports: a new report arms an Undo that deletes it', async () => {
  const { undoCalls } = setup({
    'POST /api/expense-reports': { ...DRAFT, id: NEW_ID, title: 'Conference', lines: [] },
  });
  await mountPage();
  await click(button('New Report'), 'New Report');
  const dialog = await until(() => dialogWith('New Expense Report'), 'the new report window');
  await setValue($<HTMLSelectElement>('#nr-employee', dialog), 'e1', 'the employee');
  await setValue($<HTMLInputElement>('#nr-title', dialog), 'Conference', 'the title');
  await setValue($<HTMLSelectElement>('#nr-acc-0', dialog), 'a-5100', 'the account');
  await setValue($<HTMLInputElement>('#nr-amt-0', dialog), '25.00', 'the amount');
  await click(button('Create Report', dialog), 'Create Report');
  await until(() => undoCalls().some((c) => c.path === '/api/undo/commit'), 'the Undo to be armed');

  check(!undoCalls().some((c) => c.path === '/api/undo/prepare'), 'a new report needs no snapshot');
  equal(
    JSON.stringify(undoCalls().find((c) => c.path === '/api/undo/commit')!.body),
    JSON.stringify({ resource: 'expense-reports', kind: 'create', token: null, id: NEW_ID }),
    'the Undo names the new report',
  );
  await until(undoButton, 'the Undo toast');
});

runDomTests();
