// Gap audit G12: a bundle (group) item became its parts on the invoice form only. On a sales
// receipt, a credit memo and the line grid estimates, sales orders and batch invoices share, it
// stayed one plain line, so no part's stock or cost was relieved. Picking a bundle now replaces
// the line with one line per part (lib/bundleLines.ts).
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, button, click, settle, stubFetch, textOf } from './kit';
import { PricedLinesEditor, emptyPricedLine, type PricedLineItem, type PricedLineValue } from '@/components/PricedLinesEditor';
import { Toaster } from '@/components/ui';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import CreditMemosPage from '@/app/credit-memos/page';

const ITEMS = [
  { id: 'b1', name: 'Gift Basket', type: 'bundle', description: null, salesPrice: '0.00', taxable: true, isActive: true },
  { id: 'p1', name: 'Mug', type: 'inventory', description: 'Ceramic mug', salesPrice: '8.00', taxable: true, isActive: true },
  { id: 'p2', name: 'Tea Tin', type: 'inventory', description: null, salesPrice: '6.50', taxable: true, isActive: true },
  { id: 'b2', name: 'Empty Set', type: 'bundle', description: null, salesPrice: '0.00', taxable: true, isActive: true },
];
const PARTS = [
  { componentItemId: 'p1', quantity: '2.0000', name: 'Mug', type: 'inventory', description: 'Ceramic mug', salesPrice: '8.00', taxable: true, unitOfMeasure: null },
  { componentItemId: 'p2', quantity: '1.0000', name: 'Tea Tin', type: 'inventory', description: null, salesPrice: '6.50', taxable: true, unitOfMeasure: null },
];

function stubCompany(list?: string) {
  return stubFetch({
    ...(list ? { [`GET ${list}`]: [] } : {}),
    'GET /api/customers': [{ id: 'c1', displayName: 'Marisol Okafor' }],
    'GET /api/items': { items: ITEMS },
    'GET /api/items/b1/components': { components: PARTS },
    'GET /api/items/b2/components': { components: [] },
    'GET /api/accounts': [],
    'GET /api/tax-rates': [],
    'GET /api/preferences': { company: {}, my: {} },
  });
}

let seen: PricedLineValue[] = [];
function Form() {
  const [lines, setLines] = React.useState<PricedLineValue[]>([emptyPricedLine()]);
  seen = lines;
  return (
    <>
      <Toaster />
      <PricedLinesEditor items={ITEMS as PricedLineItem[]} lines={lines} onChange={setLines} header={{ customerId: null, date: '2026-06-01' }} formName="estimate" />
    </>
  );
}

domTest('Estimate / sales order grid: a bundle becomes one line per part', async () => {
  const calls = stubCompany();
  await mount(<Form />);
  $<HTMLInputElement>('[aria-label="Line 1 item"]')!.focus();
  await settle();
  await typeText('Gift Basket');
  await press('Tab');
  await until(() => seen.length === 2 || null, 'the two part lines');
  equal(seen.map((l) => l.itemId).join(','), 'p1,p2', 'the lines hold the parts, not the bundle');
  equal(seen.map((l) => l.quantity).join(','), '2,1', "each part's quantity");
  equal(seen.map((l) => Number(l.rate)).join(','), '8,6.5', "each part's price");
  equal(seen[0].description, 'Gift Basket: Ceramic mug', 'the description names the bundle and the part');
  equal(seen[1].description, 'Gift Basket: Tea Tin', 'a part with no description uses its name');
  check(seen.every((l) => !l.expandingBundle), 'no line is left marked as loading');
  check(calls.some((c) => c.path === '/api/items/b1/components'), 'the parts were asked for');
  await until(() => textOf().includes('Expanded bundle "Gift Basket" into 2 component lines'), 'the confirmation');
});

domTest('Estimate / sales order grid: a bundle with no parts stays one plain line and says so', async () => {
  stubCompany();
  await mount(<Form />);
  $<HTMLInputElement>('[aria-label="Line 1 item"]')!.focus();
  await settle();
  await typeText('Empty Set');
  await press('Tab');
  await until(() => textOf().includes('has no components yet'), 'the note');
  equal(seen.length, 1, 'still one line');
  equal(seen[0].itemId, 'b2', 'the line holds the bundle');
  check(!seen[0].expandingBundle, 'the line is not left marked as loading');
});

const dialogs = () => $$('[role="dialog"]');
const formDialog = () => dialogs()[0] ?? null;
const lineSelects = () => Array.from(formDialog()?.querySelectorAll<HTMLSelectElement>('[data-grid-row] select') ?? []);
/** The item drop-downs of the form's lines (a row may hold other selects, such as a tax code). */
const itemSelects = () => lineSelects().filter((s) => Array.from(s.options).some((o) => o.value === 'b1' || o.value === 'p1'));

async function choose(el: Element | null | undefined, value: string, what: string) {
  check(el instanceof HTMLSelectElement, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

async function bundleOnDropDownForm(newButton: RegExp, formTitle: string) {
  await click(await until(() => button(newButton), 'the New button'), 'New');
  await until(() => textOf(formDialog()).includes(formTitle) || null, 'the form');
  const first = await until(() => itemSelects()[0], 'line 1 item');
  const before = itemSelects().length;
  await choose(first, 'b1', 'line 1 item');
  await until(() => itemSelects().filter((s) => s.value === 'p1' || s.value === 'p2').length === 2 || null, 'the two part lines');
  check(!itemSelects().some((s) => s.value === 'b1'), 'no line holds the bundle itself');
  equal(itemSelects().length, before + 1, 'the bundle line became two lines');
  const text = Array.from(formDialog()!.querySelectorAll<HTMLInputElement>('input')).map((i) => i.value);
  check(text.includes('Gift Basket: Ceramic mug') && text.includes('Gift Basket: Tea Tin'), `the descriptions name the bundle and the part (got ${JSON.stringify(text)})`);
  await until(() => textOf().includes('Expanded bundle "Gift Basket" into 2 component lines'), 'the confirmation');
}

domTest('Sales receipt: a bundle becomes one line per part', async () => {
  stubCompany('/api/sales-receipts');
  await mount(
    <>
      <SalesReceiptsPage />
      <Toaster />
    </>,
  );
  await bundleOnDropDownForm(/New Sales Receipt/, 'New Sales Receipt');
});

domTest('Credit memo: a bundle becomes one line per part', async () => {
  stubCompany('/api/credit-memos');
  await mount(
    <>
      <CreditMemosPage />
      <Toaster />
    </>,
  );
  await bundleOnDropDownForm(/New Credit Memo/, 'New Credit Memo');
});

void runDomTests();
