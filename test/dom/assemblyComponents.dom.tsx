// Gap audit G14: Build Assemblies had nowhere to enter the serial numbers or lot of a COMPONENT,
// and Finalize of a pending build sent no detail at all, so a build with a serial- or lot-tracked
// component was always refused from the screen. Both now ask for each tracked component's detail
// and send it as `components`.
import * as React from 'react';
import AssembliesPage from '@/app/assemblies/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const ITEMS = [
  { id: 'asm', name: 'Gift Set', sku: null, type: 'inventory', quantityOnHand: '0', averageCost: '0', isActive: true, trackingMode: 'none' },
  { id: 'lotc', name: 'Tea (lot)', sku: null, type: 'inventory', quantityOnHand: '10', averageCost: '2.00', isActive: true, trackingMode: 'lot' },
  { id: 'serc', name: 'Kettle (serial)', sku: null, type: 'inventory', quantityOnHand: '5', averageCost: '20.00', isActive: true, trackingMode: 'serial' },
  { id: 'plain', name: 'Box', sku: null, type: 'inventory', quantityOnHand: '50', averageCost: '1.00', isActive: true, trackingMode: 'none' },
];
const BOM = [
  { id: 'b1', componentItemId: 'lotc', componentName: 'Tea (lot)', componentSku: null, quantity: '2.0000' },
  { id: 'b2', componentItemId: 'serc', componentName: 'Kettle (serial)', componentSku: null, quantity: '1.0000' },
  { id: 'b3', componentItemId: 'plain', componentName: 'Box', componentSku: null, quantity: '1.0000' },
];
const avail = (id: string, name: string, required: string) => ({ componentItemId: id, componentName: name, componentSku: null, required, onHand: '50', shortage: '0' });
const PENDING = {
  id: 'pb1', assemblyItemId: 'asm', assemblyName: 'Gift Set', assemblySku: null, quantity: '2.0000', date: '2026-06-01T00:00:00.000Z', memo: null,
  status: 'pending', canBuild: true, shortageCount: 0,
  components: [avail('lotc', 'Tea (lot)', '4'), avail('serc', 'Kettle (serial)', '2'), avail('plain', 'Box', '2')],
};

function stubAll(pending: unknown[]) {
  return stubFetch({
    'GET /api/items': { items: ITEMS },
    'GET /api/assemblies': { assemblyItemId: 'asm', components: BOM },
    'GET /api/assemblies/pending': { builds: pending },
    'GET /api/inventory-sites': [{ id: 's1', name: 'Main', isDefault: true, isActive: true }],
    'GET /api/inventory-sites/bins': [],
    'GET /api/inventory-sites/reports': { serials: [], lots: [] },
    'POST /api/assemblies/build': { __status: 201, body: { ok: true } },
    'POST /api/assemblies/pending/pb1': { pendingBuildId: 'pb1', status: 'built' },
  });
}

async function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null | undefined, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const row = (scope: ParentNode, id: string) => scope.querySelector<HTMLElement>(`[data-build-component="${id}"]`);

domTest('Build Assemblies: a build sends each tracked component’s lot and serial numbers', async () => {
  const calls = stubAll([]);
  await mount(
    <>
      <Toaster />
      <AssembliesPage />
    </>,
  );
  await setValue(await until(() => $<HTMLSelectElement>('#asm-select'), 'the assembly picker'), 'asm', 'the assembly picker');
  const box = await until(() => $('[data-build-components]'), 'the component detail rows');
  check(row(box, 'lotc') && row(box, 'serc'), 'the lot and the serial component each have a row');
  check(!row(box, 'plain'), 'a component that is not tracked has none');

  await setValue($<HTMLInputElement>('#build-qty'), '2', 'the quantity');
  await until(() => textOf(row(box, 'lotc')).includes('× 4') || null, 'the lot component shows what the build uses');
  await setValue(row(box, 'lotc')!.querySelector<HTMLInputElement>('[aria-label="Lot number"]'), 'LOT-7', 'the lot field');
  await setValue(row(box, 'serc')!.querySelector<HTMLTextAreaElement>('[aria-label="Serial numbers"]'), 'K-1\nK-2', 'the serial numbers field');

  await click(button('Build Assembly'), 'Build Assembly');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/assemblies/build'), 'the build request');
  const body = sent.body as { quantity: string; action: string; components?: unknown };
  equal(body.action, 'build', 'a build');
  equal(
    JSON.stringify(body.components),
    JSON.stringify([
      { componentItemId: 'lotc', lotNumber: 'LOT-7' },
      { componentItemId: 'serc', serialNumbers: ['K-1', 'K-2'] },
    ]),
    'the components the build names',
  );
});

domTest('Build Assemblies: Finalize of a pending build asks for and sends the same detail', async () => {
  const calls = stubAll([PENDING]);
  await mount(
    <>
      <Toaster />
      <AssembliesPage />
    </>,
  );
  await click(await until(() => button(/Finalize/), 'the Finalize button'), 'Finalize');
  const dialog = await until(() => $$('[role="dialog"]')[0], 'the Finalize dialog');
  const box = await until(() => dialog.querySelector<HTMLElement>('[data-build-components]'), 'the component detail rows in the dialog');
  check(row(box, 'lotc') && row(box, 'serc') && !row(box, 'plain'), 'only the tracked components have rows');
  await setValue(row(box, 'lotc')!.querySelector<HTMLInputElement>('[aria-label="Lot number"]'), 'LOT-9', 'the lot field');
  await setValue(row(box, 'serc')!.querySelector<HTMLTextAreaElement>('[aria-label="Serial numbers"]'), 'K-3, K-4', 'the serial numbers field');
  await click(button('Build Now', dialog), 'Build Now');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/assemblies/pending/pb1'), 'the finalize request');
  equal(
    JSON.stringify(sent.body),
    JSON.stringify({
      action: 'finalize',
      components: [
        { componentItemId: 'lotc', lotNumber: 'LOT-9' },
        { componentItemId: 'serc', serialNumbers: ['K-3', 'K-4'] },
      ],
    }),
    'what Finalize sends',
  );
});

domTest('Build Assemblies: cancelling a pending build still sends only the action', async () => {
  const calls = stubAll([PENDING]);
  await mount(
    <>
      <Toaster />
      <AssembliesPage />
    </>,
  );
  await click(await until(() => $$<HTMLButtonElement>('button').find((b) => textOf(b).trim() === 'Cancel'), 'the Cancel button of the row'), 'Cancel');
  const dialog = await until(() => $$('[role="dialog"]')[0], 'the Cancel dialog');
  check(!dialog.querySelector('[data-build-components]'), 'no component detail on a cancel');
  await click(button('Cancel Build', dialog), 'Cancel Build');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/assemblies/pending/pb1'), 'the cancel request');
  equal(JSON.stringify(sent.body), JSON.stringify({ action: 'cancel' }), 'what Cancel sends');
});

void runDomTests();
