// Gap audit F42-07: a reopened fiscal period stayed in the list as Open with no action, so it could
// not be closed again from its row or taken off the list. Open rows now have Close again (the same
// dates, sent to the close route, which closes that row again) and Remove (after a confirmation).
import * as React from 'react';
import FiscalPeriodsPage from '@/app/fiscal-periods/page';
import { Toaster } from '@/components/ui';
import { $$, button, check, click, domTest, equal, fetchLog, mount, runDomTests, stubFetch, textOf, until } from './kit';

const CLOSED = { id: 'fp-1', periodStart: '2025-01-01T00:00:00.000Z', periodEnd: '2025-01-31T00:00:00.000Z', isClosed: true, closedAt: '2025-02-02T10:00:00.000Z' };
const REOPENED = { id: 'fp-2', periodStart: '2025-02-01T00:00:00.000Z', periodEnd: '2025-02-28T00:00:00.000Z', isClosed: false, closedAt: null };

const rowOf = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;

domTest('Fiscal Periods: a reopened period can be closed again from its row', async () => {
  let list = [CLOSED, REOPENED];
  stubFetch({
    'GET /api/fiscal-periods': () => list,
    'POST /api/fiscal-periods': () => {
      list = [CLOSED, { ...REOPENED, isClosed: true, closedAt: '2026-12-20T10:00:00.000Z' }];
      return list[1];
    },
  });
  await mount(
    <>
      <FiscalPeriodsPage />
      <Toaster />
    </>,
  );
  const feb = await until(() => rowOf('Open'), 'the reopened row', 5000);
  check(!button('Close again', rowOf('Closed')!), 'a closed row has no Close again');
  check(!button('Remove', rowOf('Closed')!), 'a closed row cannot be removed');
  await click(button('Close again', feb), 'Close again');
  const post = await until(() => fetchLog().find((c) => c.method === 'POST') ?? null, 'the close');
  equal(JSON.stringify(post.body), JSON.stringify({ periodStart: '2025-02-01', periodEnd: '2025-02-28' }), 'the same dates are closed');
  await until(() => (!rowOf('Open') ? true : null), 'the list shows it closed', 5000);
  equal($$('tbody tr').length, 2, 'still two rows');
});

domTest('Fiscal Periods: a reopened period can be removed after a confirmation', async () => {
  let list = [CLOSED, REOPENED];
  stubFetch({
    'GET /api/fiscal-periods': () => list,
    'DELETE /api/fiscal-periods/fp-2': () => {
      list = [CLOSED];
      return { id: 'fp-2', deleted: true };
    },
  });
  await mount(
    <>
      <FiscalPeriodsPage />
      <Toaster />
    </>,
  );
  const feb = await until(() => rowOf('Open'), 'the reopened row', 5000);
  await click(button('Remove', feb), 'Remove');
  const dialog = await until(() => $$('[role="dialog"]').find((d) => textOf(d).includes('Remove the open period')) ?? null, 'the confirmation');
  check(!fetchLog().some((c) => c.method === 'DELETE'), 'nothing is removed before the confirmation');
  await click(button('Remove', dialog), 'confirm');
  await until(() => fetchLog().find((c) => c.method === 'DELETE' && c.path === '/api/fiscal-periods/fp-2') ?? null, 'the removal');
  await until(() => ($$('tbody tr').length === 1 ? true : null), 'the row is gone', 5000);
});

runDomTests();
