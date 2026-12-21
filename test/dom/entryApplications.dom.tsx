// Gap audit F28-07 (batch B049): no screen could take a General Journal credit off again. The
// journal entry detail view (EntryDetailModal, opened from the journal list, registers, reports and
// Ctrl+Y) now lists what the entry's customer / vendor lines were applied to, with Unapply on each
// one that no payment holds.
import * as React from 'react';
import EntryDetailModal from '@/components/EntryDetailModal';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, reply, runDomTests, stubFetch, textOf, until } from './kit';

const entry = (lines: Array<{ entityType: string | null; debit?: string; credit?: string; code: string }>) => ({
  entry: {
    id: 'je1',
    entryNumber: 7,
    date: '2026-04-02T12:00:00.000Z',
    description: 'Vendor credit by journal',
    reference: null,
    status: 'posted',
    sourceRef: 'manual',
    createdAt: '2026-04-02T12:00:00.000Z',
    voidedAt: null,
    lines: lines.map((l, i) => ({
      id: `l${i}`,
      accountId: `a${i}`,
      accountCode: l.code,
      accountName: `Account ${l.code}`,
      debit: l.debit ?? null,
      credit: l.credit ?? null,
      memo: null,
      classId: null,
      className: null,
      entityType: l.entityType,
      entityId: l.entityType ? 'name1' : null,
      entityName: l.entityType ? 'Entry Vendor' : null,
    })),
  },
});
const history = { history: { kind: 'journal', id: 'je1', label: 'Journal Entry #7', date: '2026-04-02', amount: '40.00', route: '/journal', children: [] } };
const vendorEntry = entry([
  { code: '2000', debit: '40.00', entityType: 'vendor' },
  { code: '6000', credit: '40.00', entityType: null },
]);

const rowOf = (id: string) => $(`[data-application="${id}"]`);

domTest('an A/P credit applied without a payment is listed and can be unapplied', async () => {
  let apps = [
    { id: 'app1', kind: 'bill_credit', amount: '40.00', date: '2026-04-03', label: 'Bill CR-1', withPayment: false },
    { id: 'app2', kind: 'bill_credit', amount: '30.00', date: '2026-04-05', label: 'Bill CR-2', withPayment: true },
  ];
  const calls = stubFetch({
    'GET /api/journal-entries/je1': vendorEntry,
    'GET /api/journal-entries/je1/history': history,
    'GET /api/bill-payments/journal-items': () => ({ applications: apps }),
    'POST /api/bill-payments/journal-items': (c: { body: unknown }) => {
      const id = (c.body as { applicationId: string }).applicationId;
      apps = apps.filter((a) => a.id !== id);
      return { application: { id } };
    },
  });
  await mount(
    <>
      <Toaster />
      <EntryDetailModal entryId="je1" onClose={() => {}} />
    </>,
  );
  await until(() => $('[data-entry-applications]'), 'the Payments and credits applied section');
  const reads = calls.filter((c) => c.method === 'GET' && c.path.startsWith('/api/bill-payments/journal-items'));
  equal(reads[0]?.path, '/api/bill-payments/journal-items?journalEntryId=je1', 'the A/P applications of this entry are asked for');
  check(!calls.some((c) => c.path.startsWith('/api/payments/journal-items')), 'no customer line: the A/R side is not asked');

  const free = rowOf('app1');
  check(free && textOf(free).includes('Bill CR-1') && textOf(free).includes('40.00'), `the credit applied without a payment (got "${textOf(free)}")`);
  check(button('Unapply', free!), 'it has an Unapply button');
  const held = rowOf('app2');
  check(held && textOf(held).includes('(with a payment)'), `the credit saved with a payment says so (got "${textOf(held)}")`);
  check(!button('Unapply', held!), 'a credit saved with a payment is changed in the payment, not here');
  check(textOf().includes('changed by editing that payment'), 'the view says where that one is changed');

  await click(button('Unapply', free!), 'Unapply');
  await until(() => !rowOf('app1'), 'the unapplied credit leaves the list');
  const post = calls.find((c) => c.method === 'POST');
  equal(post?.path, '/api/bill-payments/journal-items', 'unapplied through the vendors route');
  equal(JSON.stringify(post?.body), JSON.stringify({ action: 'unapply', applicationId: 'app1' }), 'the unapply body');
  check(rowOf('app2'), 'the credit saved with a payment stays');
  await until(() => textOf().includes('unapplied from Bill CR-1'), 'the toast says what was unapplied');
});

domTest('a person who may not see vendors sees the entry without the section', async () => {
  stubFetch({
    'GET /api/journal-entries/je1': vendorEntry,
    'GET /api/journal-entries/je1/history': history,
    'GET /api/bill-payments/journal-items': reply(403, { error: 'You do not have access to Vendors.', code: 'FORBIDDEN' }),
  });
  await mount(
    <>
      <Toaster />
      <EntryDetailModal entryId="je1" onClose={() => {}} />
    </>,
  );
  await until(() => textOf().includes('Journal Entry #7') && textOf().includes('Account 2000'), 'the entry');
  await until(() => textOf().includes('No linked transactions.'), 'the history has loaded');
  check(!$('[data-entry-applications]'), 'no applications section');
  check(!textOf().includes('You do not have access'), 'no error about the list it could not read');
});

domTest('an entry with a customer line asks the customers route and lists an invoice credit', async () => {
  const calls = stubFetch({
    'GET /api/journal-entries/je1': entry([
      { code: '4000', debit: '50.00', entityType: null },
      { code: '1200', credit: '50.00', entityType: 'customer' },
    ]),
    'GET /api/journal-entries/je1/history': history,
    'GET /api/payments/journal-items': { applications: [{ id: 'app9', kind: 'invoice_credit', amount: '50.00', date: '2026-07-03', label: 'Invoice #1001', withPayment: false }] },
    'POST /api/payments/journal-items': { application: { id: 'app9' } },
  });
  await mount(
    <>
      <Toaster />
      <EntryDetailModal entryId="je1" onClose={() => {}} />
    </>,
  );
  const row = await until(() => rowOf('app9'), 'the invoice credit');
  check(textOf(row).includes('Invoice #1001'), 'names the invoice');
  check(!calls.some((c) => c.path.startsWith('/api/bill-payments/journal-items')), 'no vendor line: the A/P side is not asked');
  await click(button('Unapply', row), 'Unapply');
  await until(() => calls.some((c) => c.method === 'POST' && c.path === '/api/payments/journal-items'), 'unapplied through the customers route');
});

runDomTests();
