// Gap audit F48-02: the Fixed Assets list could only add and depreciate. A row now has Edit (PATCH
// with the corrected figures; only the name once depreciation is posted), Make Inactive (DELETE,
// after a confirmation) and, under Show inactive, Make Active (PATCH { isActive: true }).
import * as React from 'react';
import FixedAssetsPage from '@/app/fixed-assets/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until } from './kit';

type Asset = {
  id: string;
  name: string;
  cost: string;
  salvageValue: string;
  usefulLifeMonths: number;
  placedInService: string;
  accumulatedDepreciation: string;
  method: string;
  isActive: boolean;
  createdAt: string;
};

const asset = (id: string, name: string, over: Partial<Asset> = {}): Asset => ({
  id,
  name,
  cost: '12000.00',
  salvageValue: '0.00',
  usefulLifeMonths: 60,
  placedInService: '2026-01-01T00:00:00.000Z',
  accumulatedDepreciation: '0.00',
  method: 'straight_line',
  isActive: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

async function setValue(el: HTMLInputElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

function stub(assets: Asset[]) {
  return stubFetch({
    'GET /api/fixed-assets': () => assets.filter((a) => a.isActive),
    'GET /api/fixed-assets?includeInactive=true': () => assets,
    'PATCH /api/fixed-assets/a1': (call: { body: unknown }) => {
      Object.assign(assets[0], call.body as Partial<Asset>);
      return assets[0];
    },
    'PATCH /api/fixed-assets/a2': (call: { body: unknown }) => {
      Object.assign(assets[1], call.body as Partial<Asset>);
      return assets[1];
    },
    'DELETE /api/fixed-assets/a1': () => {
      assets[0].isActive = false;
      return assets[0];
    },
  });
}

domTest('Fixed Assets: Edit corrects a typo in the figures of an asset with nothing posted', async () => {
  const assets = [asset('a1', 'Delivry van'), asset('a2', 'Server', { accumulatedDepreciation: '200.00' })];
  const calls = stub(assets);
  await mount(
    <>
      <Toaster />
      <FixedAssetsPage />
    </>,
  );
  await until(() => textOf().includes('Delivry van'), 'the asset list');

  await click(button('Edit Delivry van'), 'Edit on the first asset');
  await until(() => $('#fa-edit-name'), 'the Edit Fixed Asset form');
  equal($<HTMLInputElement>('#fa-edit-cost')?.value, '12000.00', 'the form starts from the saved cost');
  equal($<HTMLInputElement>('#fa-edit-placed')?.value, '2026-01-01', 'and the saved in-service date');
  check(!$<HTMLInputElement>('#fa-edit-cost')?.disabled, 'the cost can change while nothing is posted');
  await setValue($<HTMLInputElement>('#fa-edit-name'), 'Delivery van', 'the name');
  await setValue($<HTMLInputElement>('#fa-edit-cost'), '13500.00', 'the cost');
  await click(button('Save'), 'Save');
  await until(() => textOf().includes('Asset saved'), 'the confirmation');

  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/fixed-assets/a1');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(
    JSON.stringify(sent[0].body),
    JSON.stringify({ name: 'Delivery van', cost: '13500.00', salvageValue: '0.00', usefulLifeMonths: 60, placedInService: '2026-01-01' }),
    'it carries the corrected name and figures',
  );
  await until(() => textOf().includes('Delivery van'), 'the list shows the new name');
  await unmount();
});

domTest('Fixed Assets: once depreciation is posted, Edit only changes the name', async () => {
  const assets = [asset('a1', 'Van'), asset('a2', 'Server', { accumulatedDepreciation: '200.00' })];
  const calls = stub(assets);
  await mount(
    <>
      <Toaster />
      <FixedAssetsPage />
    </>,
  );
  await until(() => textOf().includes('Server'), 'the asset list');
  await click(button('Edit Server'), 'Edit on the depreciated asset');
  await until(() => $('[data-testid="fa-edit-locked"]'), 'the note that the figures are locked');
  check($<HTMLInputElement>('#fa-edit-cost')?.disabled, 'the cost cannot be changed');
  check($<HTMLInputElement>('#fa-edit-life')?.disabled, 'nor the useful life');
  await setValue($<HTMLInputElement>('#fa-edit-name'), 'File server', 'the name');
  await click(button('Save'), 'Save');
  await until(() => calls.some((c) => c.method === 'PATCH'), 'the PATCH');
  const sent = calls.find((c) => c.method === 'PATCH');
  equal(sent?.path, '/api/fixed-assets/a2', 'it goes to the depreciated asset');
  equal(JSON.stringify(sent?.body), JSON.stringify({ name: 'File server' }), 'it only sends the name');
  await unmount();
});

domTest('Fixed Assets: Make Inactive takes an asset off the list; Show inactive and Make Active bring it back', async () => {
  const assets = [asset('a1', 'Old truck'), asset('a2', 'Server')];
  const calls = stub(assets);
  await mount(
    <>
      <Toaster />
      <FixedAssetsPage />
    </>,
  );
  await until(() => textOf().includes('Old truck'), 'the asset list');

  await click(button('Make Old truck inactive'), 'Make Inactive on the first asset');
  await until(() => textOf().includes('Make Old truck inactive?'), 'the confirmation question');
  check(textOf().includes('Nothing is posted'), 'it says that nothing is posted');
  await click(button('Make Inactive'), 'the confirm button');
  await until(() => textOf().includes('Old truck is now inactive'), 'the confirmation');
  equal(calls.filter((c) => c.method === 'DELETE' && c.path === '/api/fixed-assets/a1').length, 1, 'one DELETE was sent');
  await until(() => !$$('td').some((td) => textOf(td) === 'Old truck'), 'the inactive asset leaves the list');

  const showInactive = $$<HTMLInputElement>('input[type="checkbox"]').find((b) => textOf(b.closest('label')).includes('Show inactive'));
  await click(showInactive ?? null, 'Show inactive');
  await until(() => textOf().includes('Old truck'), 'the inactive asset under Show inactive');
  check(textOf().includes('Inactive'), 'it is marked inactive');

  await click(await until(() => button('Make Old truck active'), 'Make Active on the inactive row'), 'Make Active');
  await until(() => textOf().includes('Old truck is active again'), 'the confirmation');
  const sent = calls.filter((c) => c.method === 'PATCH' && c.path === '/api/fixed-assets/a1');
  equal(sent.length, 1, 'one PATCH was sent');
  equal(JSON.stringify(sent[0].body), JSON.stringify({ isActive: true }), 'it only makes the asset active');
  await until(() => button('Make Old truck inactive'), 'the asset can be made inactive again');
  await unmount();
});

runDomTests();
