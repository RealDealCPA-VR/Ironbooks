// Gap audit G7: "Show inactive" listed a deactivated customer but gave no way to bring it back.
// An inactive row now has Make Active, which sends PATCH { isActive: true } and reloads the list.
import * as React from 'react';
import CustomersPage from '@/app/customers/page';
import { Toaster } from '@/components/ui';
import { $$, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

const customer = (id: string, displayName: string, isActive: boolean) => ({
  id, displayName, companyName: null, email: null, phone: null, balance: '0.00', balanceTotal: '0.00', isActive, terms: null, notes: null,
});

domTest('Customers: an inactive customer can be made active again', async () => {
  const state = { dormantActive: false };
  const list = () => [customer('c1', 'Acme', true), customer('c2', 'Dormant Co', state.dormantActive)];
  const calls = stubFetch({
    'GET /api/customers': () => list().filter((c) => c.isActive),
    'GET /api/customers?includeInactive=true&withBalances=true': () => list(),
    'GET /api/jobs': [],
    'GET /api/tax-rates': [],
    'GET /api/type-lists/customer': { types: [] },
    'GET /api/pricing/levels': { levels: [] },
    'GET /api/lists/terms': { entries: [] },
    'GET /api/lists/sales-tax-codes': { entries: [] },
    'GET /api/custom-fields': {},
    'GET /api/preferences': {},
    'PATCH /api/customers/c2': (call: { body: unknown }) => {
      state.dormantActive = (call.body as { isActive?: boolean }).isActive === true;
      return customer('c2', 'Dormant Co', state.dormantActive);
    },
  });
  await mount(
    <>
      <Toaster />
      <CustomersPage />
    </>,
  );
  await until(() => textOf().includes('Acme'), 'the customer list');
  check(!textOf().includes('Dormant Co'), 'the inactive customer is not on the list of active ones');

  const showInactive = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive'));
  await click(showInactive ?? null, 'Show inactive');
  await until(() => textOf().includes('Dormant Co'), 'the inactive customer under Show inactive');

  const makeActive = () => $$<HTMLButtonElement>('button').find((b) => /Make Active/.test(`${textOf(b)} ${b.getAttribute('aria-label') ?? ''}`));
  await click(await until(makeActive, 'a Make Active button on the inactive row'), 'Make Active');
  await until(() => textOf().includes('Dormant Co is active again'), 'the confirmation');
  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/customers/c2');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(JSON.stringify(sent[0].body), JSON.stringify({ isActive: true }), 'it only makes the customer active');
  await until(() => !makeActive(), 'no Make Active once the customer is active');
});

runDomTests();
