// "Automatically place the decimal point" on a register's entry line (test/keyboardDom.test.ts):
// Enter records the line while the cursor is still in the amount, so the decimal point has to be
// placed on that keystroke. 1234 + Enter used to record 1,234.00 instead of 12.34.
import * as React from 'react';
import PreferenceBehaviors from '@/components/PreferenceBehaviors';
import { RegisterEntryRow } from '@/components/RegisterEntryRow';
import { Toaster } from '@/components/ui';
import { refreshPreferences } from '@/lib/usePreferences';
import { $, check, domTest, equal, mount, press, runDomTests, settle, stubFetch, typeText, until, type FetchCall } from './kit';

const accounts = [
  { id: 'acct-office', code: '6300', name: 'Office Supplies', type: 'expense', subtype: 'operating_expenses', isActive: true },
];
const routes = (my: Record<string, unknown>) => ({
  'GET /api/preferences': { company: {}, my },
  'GET /api/accounts': accounts,
  'GET /api/vendors': [],
  'GET /api/customers': [],
  'GET /api/employees': [],
  'GET /api/lists/other-names': { entries: [] },
  'POST /api/registers/acct-checking': { entry: { kind: 'check', id: 'entry-1' } },
});

function Page() {
  return (
    <>
      <PreferenceBehaviors />
      <Toaster />
      <table>
        <tbody>
          <RegisterEntryRow
            register={{ id: 'acct-checking', type: 'asset', subtype: 'checking' }}
            columns={[
              { key: 'decrease', label: 'Payment' },
              { key: 'increase', label: 'Deposit' },
            ]}
            colSpanAfter={1}
            onSaved={() => {}}
          />
        </tbody>
      </table>
    </>
  );
}

async function enterLine(amount: string): Promise<FetchCall[]> {
  const account = await until(() => $<HTMLInputElement>('[aria-label="Account"]'), 'the Account field');
  account.focus();
  await typeText('6300');
  const payment = $<HTMLInputElement>('[aria-label="Payment"]');
  check(payment, 'the Payment field');
  payment.focus();
  await settle(100);
  await typeText(amount);
  return [];
}

domTest('Automatic decimal point on: 1234 and Enter records 12.34', async () => {
  const calls = stubFetch(routes({ autoDecimalPoint: true }));
  await refreshPreferences();
  await mount(<Page />);
  await settle(200);
  await enterLine('1234');
  await press('Enter');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/registers/acct-checking'), 'the line is recorded');
  const body = post.body as { amount: string; side: string; otherAccountId: string };
  equal(body.amount, '12.34', 'the amount recorded');
  equal(body.side, 'decrease', 'as a payment');
  equal(body.otherAccountId, 'acct-office', 'to the account typed');
});

domTest('Automatic decimal point off: 1234 and Enter records 1234', async () => {
  const calls = stubFetch(routes({ autoDecimalPoint: false }));
  await refreshPreferences();
  await mount(<Page />);
  await settle(200);
  await enterLine('1234');
  await press('Enter');
  const post = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/registers/acct-checking'), 'the line is recorded');
  equal((post.body as { amount: string }).amount, '1234', 'the amount recorded');
});

void runDomTests();
