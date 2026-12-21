// Gap audit F37-05: a vendor made inactive vanished from the Vendor Center for good (only the
// short-lived Undo could bring it back). The list now has "Show inactive", and an inactive row has
// Make Active, which sends PATCH { isActive: true } and reloads the list.
import * as React from 'react';
import VendorsPage from '@/app/vendors/page';
import { Toaster } from '@/components/ui';
import { $$, check, click, domTest, equal, mount, runDomTests, stubFetch, textOf, until } from './kit';

const vendor = (id: string, displayName: string, isActive: boolean) => ({
  id, displayName, companyName: null, email: null, phone: null, terms: null, is1099: false, balance: '0.00', isActive, notes: null,
});

domTest('Vendors: an inactive vendor can be shown and made active again', async () => {
  const state = { dormantActive: false };
  const list = () => [vendor('v1', 'Acme Supply', true), vendor('v2', 'Dormant Supply', state.dormantActive)];
  const calls = stubFetch({
    'GET /api/vendors': () => list().filter((v) => v.isActive),
    'GET /api/vendors?includeInactive=true&withBalances=true': () => list(),
    'GET /api/accounts': [],
    'GET /api/currencies': [],
    'GET /api/lists/terms': { entries: [] },
    'GET /api/type-lists/vendor': { types: [] },
    'GET /api/custom-fields': {},
    'GET /api/preferences': { company: {}, my: {} },
    'PATCH /api/vendors/v2': (call: { body: unknown }) => {
      state.dormantActive = (call.body as { isActive?: boolean }).isActive === true;
      return vendor('v2', 'Dormant Supply', state.dormantActive);
    },
  });
  await mount(
    <>
      <Toaster />
      <VendorsPage />
    </>,
  );
  await until(() => textOf().includes('Acme Supply'), 'the vendor list');
  check(!textOf().includes('Dormant Supply'), 'the inactive vendor is not on the list of active ones');

  const showInactive = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive'));
  await click(showInactive ?? null, 'Show inactive');
  await until(() => textOf().includes('Dormant Supply'), 'the inactive vendor under Show inactive');
  check(textOf().includes('(inactive)'), 'the inactive vendor is marked as inactive');

  const makeActive = () => $$<HTMLButtonElement>('button').find((b) => /Make Active/.test(`${textOf(b)} ${b.getAttribute('aria-label') ?? ''}`));
  // Only the inactive row offers Make Active; the active one keeps Deactivate.
  equal($$<HTMLButtonElement>('button').filter((b) => /Make Active/.test(`${textOf(b)} ${b.getAttribute('aria-label') ?? ''}`)).length, 1, 'one Make Active button');
  await click(await until(makeActive, 'a Make Active button on the inactive row'), 'Make Active');
  await until(() => textOf().includes('Dormant Supply is active again'), 'the confirmation');
  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/vendors/v2');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(JSON.stringify(sent[0].body), JSON.stringify({ isActive: true }), 'it only makes the vendor active');
  await until(() => !makeActive(), 'no Make Active once the vendor is active');
  check(!textOf().includes('(inactive)'), 'no vendor is marked inactive any more');
});

runDomTests();
