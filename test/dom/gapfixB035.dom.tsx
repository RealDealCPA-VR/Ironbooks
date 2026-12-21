// Gap audit F42-04: Delete on the Account Registers list deletes a never-used account for good
// (DELETE /api/accounts/<id>?permanent=1), yet the app-wide Undo tracker prepared and armed an
// Undo for it, whose toast said the account was "made inactive". The permanent delete now goes
// out with noUndo: no Undo is prepared or armed. Make Inactive, which Undo can reverse, keeps it.
import * as React from 'react';
import RegistersIndexPage from '@/app/registers/page';
import { Toaster } from '@/components/ui';
import { setUndoTracker } from '@/lib/client';
import { createUndoTracker } from '@/lib/undoClient';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, until } from './kit';

// Undo only follows writes to a record id that looks like one (lib/undoClient.ts PATH_RE).
const UNUSED = '11111111-2222-4333-8444-555555555555';
const KEPT = '66666666-7777-4888-9999-000000000000';

const account = (id: string, code: string, name: string) => ({
  id,
  code,
  name,
  type: 'expense',
  subtype: 'operating_expenses',
  balance: '0.00',
  isActive: true,
});

domTest('Account Registers: Delete (for good) arms no Undo; Make Inactive still does', async () => {
  let rows = [account(UNUSED, '6910', 'Never Used'), account(KEPT, '6920', 'Kept Expense')];
  const calls = stubFetch({
    'GET /api/registers': () => ({ accounts: rows }),
    [`DELETE /api/accounts/${UNUSED}?permanent=1`]: () => {
      rows = rows.filter((r) => r.id !== UNUSED);
      return { deleted: true, id: UNUSED };
    },
    [`DELETE /api/accounts/${KEPT}`]: () => {
      rows = rows.filter((r) => r.id !== KEPT);
      return { ...account(KEPT, '6920', 'Kept Expense'), isActive: false };
    },
    'POST /api/undo/prepare': { token: 'undo-token-1' },
    'POST /api/undo/commit': () => ({
      token: 'undo-token-1',
      label: 'account “Kept Expense”',
      kind: 'delete',
      expiresAt: new Date(Date.now() + 30_000).toISOString(),
      message: 'Account “Kept Expense” made inactive.',
    }),
  });
  const undoCalls = () => calls.filter((c) => c.path.startsWith('/api/undo/')).map((c) => c.path);
  // What components/UndoToast.tsx does in the app.
  setUndoTracker(createUndoTracker());
  try {
    await mount(
      <>
        <Toaster />
        <RegistersIndexPage />
      </>,
    );

    await click(await until(() => button('Delete Never Used'), 'the Delete button of the unused account'), 'Delete');
    const ask = await until(() => $('[role="dialog"]'), 'the delete confirmation');
    await click(button('Delete Account', ask), 'Delete Account');
    await until(() => calls.some((c) => c.method === 'DELETE' && c.path === `/api/accounts/${UNUSED}?permanent=1`), 'the permanent delete to be sent');
    await until(() => !button('Delete Never Used'), 'the list reloads without the account');
    await settle(200);
    equal(JSON.stringify(undoCalls()), '[]', 'no Undo is prepared or armed for an account deleted for good');

    await click(await until(() => button('Make Kept Expense inactive'), 'the Make Inactive button'), 'Make inactive');
    const ask2 = await until(() => $('[role="dialog"]'), 'the make-inactive confirmation');
    await click(button('Make Inactive', ask2), 'Make Inactive');
    await until(() => undoCalls().includes('/api/undo/commit'), 'the Undo to be armed after Make Inactive');
    check(undoCalls()[0] === '/api/undo/prepare', `Make Inactive prepares its Undo first (got ${JSON.stringify(undoCalls())})`);
  } finally {
    setUndoTracker(null);
  }
});

runDomTests();
