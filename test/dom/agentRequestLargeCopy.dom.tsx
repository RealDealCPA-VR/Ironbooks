// Gap audit F54-08 (gap fix B229), in a real browser window (test/domHarness.ts runs it; the vitest
// side is test/agentRequestLargeCopy.dom.test.ts).
//
// An agent can be given a file of 50 MB at most. A backup or a portable copy of a company file
// larger than that is made, then refused: the agent gets an error and no file. Only that refusal,
// after the run, said so. The approval card now says it before anyone approves, with the screen that
// makes a copy of any size; it says nothing of the kind on any other request.
import * as React from 'react';
import AgentRequestsPage from '@/app/agent-requests/page';
import { Toaster } from '@/components/ui';
import type { AgentRequestForPerson } from '@/lib/agent/contract';
import { $, button, check, click, domTest, mount, runDomTests, stubFetch, textOf, unmount, until } from './kit';

const ids = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString();

const NOT_TRIED = { ledger: null, records: [], effects: [], warnings: [], loss: null, routePreview: { ran: false, note: 'Not tried ahead of time.' }, truncated: false };

const BASE: AgentRequestForPerson = {
  id: ids(1),
  kind: 'operation',
  agentId: '11111111-1111-4111-8111-111111111111',
  agentName: 'Month-end helper',
  operation: 'backup.download',
  class: 'file',
  area: null,
  status: 'pending',
  reason: 'A backup before the year-end close.',
  summary: 'Download a backup of the whole company file, to be saved in a folder (the agent cannot read it)',
  amount: null,
  needs: { admin: true, fileAdmin: true, hostOnly: false, flag: null, secrets: [], twoPerson: false, grantable: 'no' },
  input: {},
  preview: NOT_TRIED,
  grantAsked: null,
  createdAt: minutesAgo(5),
  expiresAt: inDays(7),
  decidedAt: null,
  decidedByName: null,
  secondApproverName: null,
  note: null,
  error: null,
  result: null,
  file: null,
  grantId: null,
  canApprove: true,
  cannotApproveWhy: null,
  grantMinutesMax: 0,
};
const req = (over: Partial<AgentRequestForPerson>): AgentRequestForPerson => ({ ...BASE, ...over });

const BACKUP = BASE;
const PORTABLE = req({ id: ids(2), operation: 'portable.post', summary: 'Download a portable copy of the whole company file, with or without a password (protect: )' });
/** The quit-time backup into the backup folder: it answers no file, so there is no limit to speak of. */
const INTO_FOLDER = req({ id: ids(3), operation: 'dashboard.auto-backup', summary: 'Make an automatic backup of the whole company file', input: { query: { save: '1' } } });
const INVOICE = req({
  id: ids(4),
  operation: 'invoices.create',
  class: 'enter',
  area: 'customers',
  summary: 'Enter invoice 1042 for Acme Supply',
  amount: '1250.00',
  needs: { admin: false, fileAdmin: false, hostOnly: false, flag: null, secrets: [], twoPerson: false, grantable: 'yes' },
  input: { body: { date: '2026-11-19' } },
});
const DONE = req({ id: ids(5), status: 'executed', canApprove: false, decidedByName: 'Pat Owner', decidedAt: minutesAgo(1) });

const page = () => (
  <div>
    <Toaster />
    <AgentRequestsPage />
  </div>
);
const dialog = () => $('[role="dialog"]');
const rowOf = (id: string) => $(`[data-request-row="${id}"]`);

/** Open a request's card from its row, and wait for the card's own copy of the request. */
async function openCard(id: string) {
  const row = await until(() => rowOf(id), `the row of ${id}`);
  await click(button('Open', row), 'Open');
  return until(() => (dialog() && $('[data-request-summary]', dialog()!) && !$('[data-card-loading]', dialog()!) ? dialog() : null), 'the card');
}

async function closeCard() {
  await click(button('Close', dialog()!), 'Close');
  await until(() => !dialog(), 'the card to close');
}

domTest('a whole copy of the company file says, before it is approved, that an agent gets 50 MB at most and where a larger copy can be made', async () => {
  stubFetch({
    'GET /api/agent-requests?status=pending': { requests: [BACKUP, PORTABLE, INTO_FOLDER, INVOICE] },
    [`GET /api/agent-requests/${BACKUP.id}`]: { request: BACKUP },
    [`GET /api/agent-requests/${PORTABLE.id}`]: { request: PORTABLE },
    [`GET /api/agent-requests/${INTO_FOLDER.id}`]: { request: INTO_FOLDER },
    [`GET /api/agent-requests/${INVOICE.id}`]: { request: INVOICE },
  });
  await mount(page());

  const backup = await openCard(BACKUP.id);
  const backupNote = $('[data-large-copy-note]', backup);
  check(backupNote, 'a backup request says what happens to a copy larger than an agent may be given');
  const b = textOf(backupNote);
  check(b.includes('An agent can be given a file of 50 MB at most.'), `the limit, in MB: ${b}`);
  check(b.includes('the agent gets an error and no file') && b.includes('still listed in the backup history'), `what happens past it: ${b}`);
  check(b.includes('Back up now') && b.includes('Back Up & Restore') && b.includes('any size'), `the way to a backup of any size: ${b}`);
  check(button('Approve once', backup), 'said while it can still be approved');
  await closeCard();

  const portable = await openCard(PORTABLE.id);
  const p = textOf($('[data-large-copy-note]', portable));
  check(p.includes('50 MB at most') && p.includes('File > Save Copy As') && p.includes('any size'), `a portable copy names Save Copy As: ${p}`);
  check(!p.includes('backup history'), `and claims no backup history: ${p}`);
  await closeCard();

  const intoFolder = await openCard(INTO_FOLDER.id);
  check(!$('[data-large-copy-note]', intoFolder), 'a backup saved into the backup folder answers no file: nothing to say');
  await closeCard();

  const invoice = await openCard(INVOICE.id);
  check(!$('[data-large-copy-note]', invoice), 'nothing of the kind on any other request');
  await closeCard();
  await unmount();
});

domTest('once it ran, the card no longer says it: the answer itself is what counts', async () => {
  stubFetch({
    'GET /api/agent-requests?status=pending': { requests: [] },
    'GET /api/agent-requests?status=all': { requests: [DONE] },
    [`GET /api/agent-requests/${DONE.id}`]: { request: DONE },
  });
  await mount(page());
  const sel = await until(() => $<HTMLSelectElement>('#ar-status'), 'the status filter');
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  setter?.call(sel, 'all');
  sel.dispatchEvent(new Event('change', { bubbles: true }));
  const card = await openCard(DONE.id);
  check(textOf(card).includes('Pat Owner'), 'the card of the done request');
  check(!$('[data-large-copy-note]', card), 'no note once it is no longer waiting');
  await unmount();
});

void runDomTests();
