// Item quick add on the line grid estimates and sales orders share (components/PricedLinesEditor),
// on the sales receipt and credit memo forms (item drop-downs), and its dialog
// (components/ItemQuickAddModal), in a real browser (test/itemQuickAdd.dom.test.ts):
// a name that is not on the Item List offers to add it, an empty Item List says so, "New item"
// works at any time, the new item fills the line, and adding it never saves the form around it.
import * as React from 'react';
import { domTest, mount, press, typeText, equal, check, until, runDomTests, $, $$, button, click, settle, stubFetch, fetchLog, reply, textOf, type FetchCall } from './kit';
import { PricedLinesEditor, emptyPricedLine, type PricedLineItem, type PricedLineValue } from '@/components/PricedLinesEditor';
import { NEW_ITEM_OPTION } from '@/components/ItemQuickAddModal';
import { Toaster } from '@/components/ui';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import CreditMemosPage from '@/app/credit-memos/page';

const ACCOUNTS = [
  { id: 'a-other', code: '4900', name: 'Other Income', type: 'revenue', subtype: 'other_income' },
  { id: 'a-sales', code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'sales' },
  { id: 'a-service', code: '4100', name: 'Service Income', type: 'revenue', subtype: 'service_revenue' },
  { id: 'a-rent', code: '6400', name: 'Rent', type: 'expense', subtype: 'operating_expenses' },
];

/** What the form holds now (the harness keeps the editor's lines and item list, as a form does). */
let seen: { lines: PricedLineValue[]; items: PricedLineItem[]; submits: number } = { lines: [], items: [], submits: 0 };

function Form({
  start = [],
  startLines,
  quickAdd = true,
}: {
  start?: PricedLineItem[];
  startLines?: PricedLineValue[];
  quickAdd?: boolean;
}) {
  const [items, setItems] = React.useState<PricedLineItem[]>(start);
  const [lines, setLines] = React.useState<PricedLineValue[]>(startLines ?? [emptyPricedLine()]);
  const submits = React.useRef(0);
  seen = { lines, items, submits: submits.current };
  return (
    // A real <form>: adding an item from inside it must not submit it.
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submits.current += 1;
        seen = { ...seen, submits: submits.current };
      }}
    >
      <PricedLinesEditor
        items={items}
        lines={lines}
        onChange={setLines}
        header={{ customerId: null, date: '2026-06-01' }}
        onItemAdded={quickAdd ? (it) => setItems((prev) => [...prev, it]) : undefined}
        formName="estimate"
      />
    </form>
  );
}

/** The items API as the dialog uses it: the chart of accounts, and a create that echoes the body. */
function stubItems() {
  let n = 0;
  return stubFetch({
    'GET /api/accounts': ACCOUNTS,
    'POST /api/items': (call: FetchCall) => {
      const b = call.body as { name: string; type: string; salesPrice: string | null; description: string | null; taxable?: boolean };
      n += 1;
      return reply(201, {
        item: { id: `new-${n}`, name: b.name, type: b.type, description: b.description, salesPrice: b.salesPrice, taxable: b.taxable ?? true, quantityOnHand: null, unitOfMeasure: null },
      });
    },
  });
}

const itemBox = (n: number) => $<HTMLInputElement>(`[aria-label="Line ${n} item"]`);
const dialogs = () => $$('[role="dialog"]');
const posted = () => fetchLog().filter((c) => c.method === 'POST' && c.path === '/api/items').map((c) => c.body as Record<string, unknown>);

const WIDGET: PricedLineItem = { id: 'w1', name: 'Widget', type: 'non_inventory', salesPrice: '12.00', taxable: true };

domTest('a name that is not on the Item List offers to add it, and the new item fills the line', async () => {
  stubItems();
  await mount(<Form start={[WIDGET]} />);
  itemBox(1)!.focus();
  await settle();
  await typeText('Drain cleaning');
  await press('Tab');
  const add = await until(() => button('Add item'), 'the quick add dialog');
  check(textOf(dialogs().pop()!).includes('Drain cleaning') && textOf(dialogs().pop()!).includes('Item List'), 'the dialog names what was typed');
  equal($<HTMLInputElement>('#qi-name')!.value, 'Drain cleaning', 'the typed name is filled in');
  // A service starts on the Service Income account once the chart arrives.
  await until(() => $<HTMLSelectElement>('#qi-account')?.value === 'a-service' || null, 'the suggested income account');
  check(!$$('#qi-account option').some((o) => o.textContent?.includes('Rent')), 'only income accounts are offered');
  $<HTMLInputElement>('#qi-price')!.focus();
  await settle();
  await typeText('185');
  await click(add, 'Add item');
  await until(() => seen.lines[0]?.itemId === 'new-1' || null, 'the line to take the new item');
  equal(
    JSON.stringify(posted()[0]),
    JSON.stringify({ name: 'Drain cleaning', type: 'service', description: null, salesPrice: '185', incomeAccountId: 'a-service', taxable: true }),
    'saved to the Item List as asked',
  );
  equal(seen.lines[0].rate, '185', 'the price fills the rate');
  equal(seen.lines[0].description, 'Drain cleaning', 'the name fills the description');
  equal(seen.items.map((i) => i.name).join(' | '), 'Widget | Drain cleaning', 'the form has the new item on its list');
  await until(() => itemBox(1)!.value === 'Drain cleaning' || null, 'the Item box to show the new name');
  equal(dialogs().length, 0, 'the dialog closed');
  equal(seen.submits, 0, 'the form around the lines was not submitted');
});

domTest('an empty Item List says so; setting the first item up fills the blank line', async () => {
  stubItems();
  await mount(<Form />);
  check(textOf().includes('You have no items yet'), 'the empty list is called out');
  await click(button(/Set up an item/), 'Set up an item');
  await until(() => button('Add item'), 'the dialog');
  check(textOf(dialogs().pop()!).includes('Set up your first item'), 'it is the first item');
  // A product belongs in Sales Income.
  await click($$('[role="radio"]').find((r) => r.textContent?.includes('Product')) ?? null, 'Product');
  await until(() => $<HTMLSelectElement>('#qi-account')?.value === 'a-sales' || null, 'the account to follow the kind of item');
  $<HTMLInputElement>('#qi-name')!.focus();
  await settle();
  await typeText('Shutoff valve');
  $<HTMLInputElement>('#qi-price')!.focus();
  await settle();
  await typeText('$1,024');
  await click(button('Add item'), 'Add item');
  await until(() => seen.lines[0]?.itemId === 'new-1' || null, 'the blank line to take it');
  equal(posted()[0].type, 'non_inventory', 'saved as a product');
  equal(posted()[0].salesPrice, '1024', 'the price is saved as a plain number');
  equal(seen.lines.length, 1, 'no line was added: the blank one was used');
  check(!textOf().includes('You have no items yet'), 'the prompt is gone once there is an item');
});

domTest('"New item" adds a line when every line is in use; a bad price or an empty name is refused', async () => {
  stubItems();
  await mount(<Form start={[WIDGET]} startLines={[{ ...emptyPricedLine(), itemId: 'w1', description: 'Widget', rate: '12.00' }]} />);
  check(!textOf().includes('You have no items yet'), 'no prompt when the list has items');
  await click(button(/New item/), 'New item');
  const add = await until(() => button('Add item'), 'the dialog');
  await click(add, 'Add item');
  await settle(150);
  equal(posted().length, 0, 'nothing is saved without a name');
  $<HTMLInputElement>('#qi-name')!.focus();
  await settle();
  await typeText('Trip charge');
  $<HTMLInputElement>('#qi-price')!.focus();
  await settle();
  await typeText('abc');
  await click(add, 'Add item');
  await settle(150);
  equal(posted().length, 0, 'nothing is saved with a price that is not a number');
  check(dialogs().length === 1, 'the dialog stays open to be corrected');
  // The click moved the focus to the button: back to the price to correct it.
  $<HTMLInputElement>('#qi-price')!.focus();
  await settle();
  for (let i = 0; i < 3; i++) await press('Backspace');
  await typeText('45');
  await click(add, 'Add item');
  await until(() => seen.lines.length === 2 || null, 'a second line');
  equal(`${seen.lines[0].itemId} | ${seen.lines[1].itemId}`, 'w1 | new-1', 'the first line is untouched and the new item is on its own line');
  equal(seen.lines[1].rate, '45', 'with its price');
});

domTest('Cancel adds nothing; a form that does not offer quick add is unchanged', async () => {
  stubItems();
  await mount(<Form start={[WIDGET]} />);
  itemBox(1)!.focus();
  await settle();
  await typeText('Mystery');
  await press('Tab');
  await until(() => button('Add item'), 'the dialog');
  await click(button('Cancel', dialogs().pop()!), 'Cancel');
  await until(() => dialogs().length === 0 || null, 'the dialog to close');
  equal(posted().length, 0, 'nothing was saved');
  equal(seen.lines[0].itemId, '', 'the line has no item');
  equal(itemBox(1)!.value, '', 'the Item box is back to no item');

  // Batch invoicing uses the same grid without quick add: no prompt, no link, no dialog.
  stubItems();
  await mount(<Form quickAdd={false} />);
  check(!textOf().includes('You have no items yet'), 'no empty-list prompt');
  check(!button(/New item/), 'no New item link');
  itemBox(1)!.focus();
  await settle();
  await typeText('Mystery');
  await press('Tab');
  await settle(200);
  equal(dialogs().length, 0, 'an unknown name opens nothing');
});

// ---------------------------------------------------------------------------
// Sales receipts and credit memos: the item is picked from a drop-down
// ---------------------------------------------------------------------------

/** Choose an entry of a <select> as a person would (React hears the change). */
async function choose(el: Element | null, value: string, what: string) {
  check(el instanceof HTMLSelectElement, `missing ${what}`);
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** A company with customers but nothing on its Item List, as the two pages load it. */
function stubEmptyCompany(list: string) {
  let n = 0;
  return stubFetch({
    [`GET ${list}`]: [],
    'GET /api/customers': [{ id: 'c1', displayName: 'Marisol Okafor' }],
    'GET /api/items': { items: [] },
    'GET /api/accounts': ACCOUNTS,
    'GET /api/tax-rates': [],
    'GET /api/preferences': { company: {}, my: {} },
    'POST /api/items': (call: FetchCall) => {
      const b = call.body as { name: string; type: string; salesPrice: string | null };
      n += 1;
      return reply(201, { item: { id: `new-${n}`, name: b.name, type: b.type, description: null, salesPrice: b.salesPrice, taxable: true, quantityOnHand: null, unitOfMeasure: null } });
    },
  });
}

const formDialog = () => dialogs()[0] ?? null;
const lineSelect = () => formDialog()?.querySelector<HTMLSelectElement>('[data-grid-row] select') ?? null;

/** From the empty-list prompt to a line holding the new item, on a form whose items are a drop-down. */
async function addFromDropDown(newButton: RegExp, formTitle: string, rateBox: () => HTMLInputElement | null | undefined) {
  await click(await until(() => button(newButton), 'the New button'), 'New');
  await until(() => textOf(formDialog()).includes(formTitle) || null, 'the form');
  await until(() => textOf(formDialog()).includes('You have no items yet') || null, 'the empty-list prompt');
  check(button(/New item/, formDialog()!), 'the New item link is beside Add line');
  const select = await until(() => lineSelect(), 'line 1 item');
  check(Array.from(select.options).some((o) => o.value === NEW_ITEM_OPTION && /Add a new item/.test(o.textContent ?? '')), 'the drop-down ends with "Add a new item"');
  await choose(select, NEW_ITEM_OPTION, 'line 1 item');
  const add = await until(() => button('Add item'), 'the quick add dialog');
  equal(lineSelect()!.value, '', 'the line keeps "no item" until the item exists');
  $<HTMLInputElement>('#qi-name')!.focus();
  await settle();
  await typeText('Drain cleaning');
  $<HTMLInputElement>('#qi-price')!.focus();
  await settle();
  await typeText('185');
  await click(add, 'Add item');
  await until(() => lineSelect()?.value === 'new-1' || null, 'line 1 to hold the new item');
  equal(lineSelect()!.selectedOptions[0].textContent, 'Drain cleaning', 'the drop-down shows its name');
  await until(() => Number(rateBox()?.value) === 185 || null, 'the price to fill the rate');
  equal(dialogs().length, 1, 'the quick add dialog closed and the form is still open');
  check(!textOf(formDialog()).includes('You have no items yet'), 'the prompt is gone');
  equal(posted().length, 1, 'one item was saved');
}

domTest('Sales receipt: "Add a new item" in the item drop-down sets the item up and fills the line', async () => {
  stubEmptyCompany('/api/sales-receipts');
  await mount(
    <>
      <SalesReceiptsPage />
      <Toaster />
    </>,
  );
  await addFromDropDown(/New Sales Receipt/, 'New Sales Receipt', () => formDialog()?.querySelector<HTMLInputElement>('[data-grid-row] input[placeholder="0.00"]'));
});

domTest('Credit memo: "Add a new item" in the item drop-down sets the item up and fills the line', async () => {
  stubEmptyCompany('/api/credit-memos');
  await mount(
    <>
      <CreditMemosPage />
      <Toaster />
    </>,
  );
  await addFromDropDown(/New Credit Memo/, 'New Credit Memo', () => $<HTMLInputElement>('[aria-label="Line 1 rate"]'));
});

void runDomTests();
