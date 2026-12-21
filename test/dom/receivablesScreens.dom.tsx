// Gap audit F36-12: Collections Center and Sales Order Fulfillment were mounted by no screen test
// (their services are tested, the screens only type-checked). Driven here in a browser window
// (test/receivablesScreens.dom.test.ts):
//  - Collections Center: the overdue list with its contact details and Receive Payment links; a
//    contact is logged (refused without a follow-up date when it goes on the To Do list), its note
//    is ticked done; a statement is emailed and a collection letter printed; the Almost due tab;
//  - Sales Order Fulfillment: orders are picked, a quantity to ship is changed (refused above what
//    is left), a pick list is printed and invoices are created, with their results.
import * as React from 'react';
import CollectionsCenterPage from '@/app/collections-center/page';
import SoFulfillmentPage from '@/app/so-fulfillment/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

async function setValue(el: HTMLInputElement | HTMLSelectElement | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

const sent = (calls: FetchCall[], method: string, path: string) =>
  calls.filter((c) => c.method === method && c.path === path).map((c) => c.body as Record<string, unknown>);
const gets = (calls: FetchCall[], prefix: string) => calls.filter((c) => c.method === 'GET' && c.path.startsWith(prefix));
const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d.querySelector('h2')).startsWith(title)) ?? null;
/** The checkbox or radio inside the <label> whose text includes `text`. */
const boxLabelled = (text: string, scope: ParentNode = document) =>
  $$('label', scope).find((l) => textOf(l).includes(text))?.querySelector<HTMLInputElement>('input') ?? null;

// ---------------------------------------------------------------------------
// Collections Center
// ---------------------------------------------------------------------------

const ACME = '11111111-1111-4111-8111-111111111111';
const BETA = '22222222-2222-4222-8222-222222222222';
const INV1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1';
const INV2 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2';
const INV3 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3';

const CENTER = {
  asOf: '2026-12-20',
  almostDueDays: 7,
  overdue: [
    {
      customerId: ACME,
      customerName: 'Acme Builders',
      email: 'ap@acme.example',
      phone: '555-0100',
      totalDue: '1500.00',
      invoices: [
        { id: INV1, number: 1001, date: '2026-10-01T00:00:00.000Z', dueDate: '2026-10-31T00:00:00.000Z', balanceDue: '1000.00', daysPastDue: 50, isStatementCharge: false },
        { id: INV2, number: 1002, date: '2026-11-01T00:00:00.000Z', dueDate: '2026-11-30T00:00:00.000Z', balanceDue: '500.00', daysPastDue: 20, isStatementCharge: true },
      ],
      lastNote: null,
      lastContact: { at: '2026-12-01T15:00:00.000Z', method: 'call', note: 'Promised to pay' },
      nextFollowUp: null,
    },
  ],
  almostDue: [
    {
      customerId: BETA,
      customerName: 'Beta Corp',
      email: null,
      phone: null,
      totalDue: '250.00',
      invoices: [
        { id: INV3, number: 1003, date: '2026-12-01T00:00:00.000Z', dueDate: '2026-12-23T00:00:00.000Z', balanceDue: '250.00', daysPastDue: -3, isStatementCharge: false },
      ],
      lastNote: null,
      lastContact: null,
      nextFollowUp: null,
    },
  ],
};

function collectionRoutes() {
  const notes: Array<Record<string, unknown>> = [];
  return {
    'GET /api/collections': CENTER,
    'GET /api/letters/templates': [
      { id: 'builtin:collection-friendly', name: 'Friendly reminder', category: 'collection' },
      { id: 'tpl-own', name: 'Our own final notice', category: 'collection' },
      { id: 'tpl-thanks', name: 'Thank you for your business', category: 'customer' },
    ],
    'GET /api/collections/notes': () => ({ notes }),
    'POST /api/collections/contacts': (call: FetchCall) => {
      const b = call.body as Record<string, unknown>;
      const n = { id: `n${notes.length + 1}`, note: b.note, invoiceId: b.invoiceId, followUpDate: b.followUpDate, done: false, createdAt: '2026-12-20T10:00:00.000Z', contactMethod: b.method };
      notes.push(n);
      return n;
    },
    'PATCH /api/collections/notes/n1': (call: FetchCall) => ({ ...notes[0], ...(call.body as object) }),
    'POST /api/collections/email': { sent: [{ label: 'Statement' }], failed: [] },
    'POST /api/collections/letter': { pdf: true },
  };
}

domTest('Collections Center: the overdue list, and a contact logged with its follow-up', async () => {
  const calls = stubFetch(collectionRoutes());
  await mount(
    <>
      <Toaster />
      <CollectionsCenterPage />
    </>,
  );
  await until(() => textOf().includes('Acme Builders'), 'the overdue customer');
  check(textOf().includes('Overdue (1)') && textOf().includes('Almost due (1)'), 'both tabs are counted');
  check(textOf().includes('$1,500.00'), 'the total owed');
  check(textOf().includes('555-0100') && $('a[href="mailto:ap@acme.example"]'), 'the phone and email');
  check(textOf().includes('by phone call: Promised to pay'), `the last contact (got "${textOf()}")`);
  check(textOf().includes('(statement charge)'), 'a statement charge is marked as one');
  check(textOf().includes('50 days'), 'how late the invoice is');
  const pay = $$<HTMLAnchorElement>('a').find((a) => a.getAttribute('href') === `/payments?customerId=${ACME}&invoiceId=${INV1}`);
  check(pay, 'Receive payment opens a payment for that invoice');
  check($$<HTMLAnchorElement>('a').some((a) => a.getAttribute('href') === `/payments?customerId=${ACME}`), 'and one for the whole account');

  // Log contact / note: a phone call about invoice 1001.
  await click(button('Log contact / note'), 'Log contact / note');
  const box = await until(() => dialogTitled('Follow up — Acme Builders'), 'the follow-up window');
  await until(() => gets(calls, `/api/collections/notes?customerId=${ACME}`).length === 1, "the customer's notes are read");
  check(textOf(box).includes('No notes yet.'), 'no notes yet');
  equal($<HTMLSelectElement>('#cc-method', box)?.value, 'call', 'a phone call by default');
  await setValue($<HTMLSelectElement>('#cc-inv', box), INV1, 'the invoice');
  await setValue($<HTMLInputElement>('#cc-note', box), 'Left a voicemail', 'the note');
  await click(boxLabelled('Add the follow-up to the To Do list', box), 'Add to the To Do list');

  // On the To Do list with no date: refused, nothing saved.
  await click(button('Record contact', box), 'Record contact');
  await until(() => textOf().includes('Pick a follow-up date to add it to the To Do list.'), 'the missing date is named');
  equal(sent(calls, 'POST', '/api/collections/contacts').length, 0, 'nothing is saved without the date');

  await setValue($<HTMLInputElement>('#cc-follow', box), '2026-12-27', 'the follow-up date');
  await click(boxLabelled("Also save on the customer's Notes", box), "Also save on the customer's Notes");
  await click(button('Record contact', box), 'Record contact');
  const saved = await until(() => sent(calls, 'POST', '/api/collections/contacts')[0], 'the contact is recorded');
  equal(
    JSON.stringify(saved),
    JSON.stringify({ customerId: ACME, method: 'call', invoiceId: INV1, note: 'Left a voicemail', followUpDate: '2026-12-27', addTodo: true, addCustomerNote: true }),
    'what is recorded',
  );
  await until(() => textOf().includes('Contact recorded.'), 'the contact is confirmed');
  await until(() => textOf(box).includes('Left a voicemail'), 'the new note is listed in the window');
  check(textOf(box).includes('phone call'), 'with how they were reached');
  await until(() => gets(calls, '/api/collections?').length >= 2, 'the list is read again');

  // The follow-up is done.
  const done = await until(() => $<HTMLInputElement>('[aria-label="Follow-up done"]', box), 'the note can be ticked done');
  await click(done, 'Follow-up done');
  const patch = await until(() => sent(calls, 'PATCH', '/api/collections/notes/n1')[0], 'the note is marked done');
  equal(patch.done, true, 'marked done');
  await until(() => $<HTMLInputElement>('[aria-label="Follow-up done"]', box)?.checked, 'the note shows as done');
  // The footer's Close (the × in the corner has the same name).
  await click($$('button', box).find((b) => textOf(b) === 'Close' && !b.getAttribute('aria-label')) ?? null, 'Close');
  await until(() => !dialogTitled('Follow up'), 'the window closes');
  await unmount();
});

domTest('Collections Center: a statement is emailed, a collection letter printed, and Almost due listed', async () => {
  const calls = stubFetch(collectionRoutes());
  await mount(
    <>
      <Toaster />
      <CollectionsCenterPage />
    </>,
  );
  await until(() => button('Email'), 'the customer card');

  // Email a statement to the address on file.
  await click(button('Email'), 'Email');
  let box = await until(() => dialogTitled('Email — Acme Builders'), 'the email window');
  equal($<HTMLInputElement>('#cc-to', box)?.value, 'ap@acme.example', 'sent to the email on file');
  await click(boxLabelled('A statement', box), 'A statement');
  await click(button('Send email', box), 'Send email');
  const email = await until(() => sent(calls, 'POST', '/api/collections/email')[0], 'the email is sent');
  equal(JSON.stringify(email), JSON.stringify({ customerId: ACME, what: 'statement', to: 'ap@acme.example', followUpDate: null, addTodo: false }), 'what is emailed');
  await until(() => textOf().includes('Emailed Statement.'), 'the email is confirmed');
  await until(() => !dialogTitled('Email'), 'the window closes');

  // Print a collection letter: only collection templates are offered. The PDF is downloaded by a
  // link click, noted here instead.
  await click(button('Collection letter'), 'Collection letter');
  box = await until(() => dialogTitled('Collection letter — Acme Builders'), 'the letter window');
  await until(() => $('#cc-letter option[value="tpl-own"]', box), "the company's own collection letter");
  check(!$('#cc-letter option[value="tpl-thanks"]', box), 'a letter of another kind is not offered');
  await setValue($<HTMLSelectElement>('#cc-letter', box), 'tpl-own', 'the letter');
  const downloads: Array<{ href: string; download: string }> = [];
  const realClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    downloads.push({ href: this.href, download: this.download });
  };
  try {
    await click(button('Print letter', box), 'Print letter');
    const letter = await until(() => sent(calls, 'POST', '/api/collections/letter')[0], 'the letter is made');
    equal(JSON.stringify(letter), JSON.stringify({ customerId: ACME, templateId: 'tpl-own', followUpDate: null, addTodo: false }), 'the letter asked for');
    await until(() => downloads.length === 1, 'the PDF is handed over');
  } finally {
    HTMLAnchorElement.prototype.click = realClick;
  }
  equal(downloads[0].download, 'collection-letter.pdf', 'the file name');
  check(downloads[0].href.startsWith('blob:'), 'the PDF the server sent');
  await until(() => textOf().includes('Collection letter ready'), 'the letter is confirmed');
  await until(() => !dialogTitled('Collection letter'), 'the window closes');

  // Almost due: another list, and its window of days.
  await click(button('Almost due (1)'), 'Almost due');
  await until(() => textOf().includes('Beta Corp'), 'the customer about to be late');
  check(!textOf().includes('Acme Builders'), 'the overdue customer is not on this tab');
  check(textOf().includes('No phone or email on file') && textOf().includes('Not contacted yet'), 'what is known about them');
  check(textOf().includes('Due in') && textOf().includes('3 days'), 'when it falls due');
  await setValue($<HTMLSelectElement>('[aria-label="Days"]'), '14', 'the days');
  await until(() => gets(calls, '/api/collections?almostDueDays=14').length === 1, 'the list is read for 14 days');
  await unmount();
});

// ---------------------------------------------------------------------------
// Sales Order Fulfillment
// ---------------------------------------------------------------------------

const line = (lineId: string, itemId: string, itemName: string, rate: string, ordered: string, onHand: string, canShip: string, shipStatus: string) => ({
  lineId,
  itemId,
  itemName,
  sku: null,
  description: null,
  tracksStock: true,
  rate,
  quantityOrdered: ordered,
  quantityInvoiced: '0.0000',
  quantityRemaining: ordered,
  quantityOnHand: onHand,
  quantityAvailable: onHand,
  quantityAllocatedBefore: '0.0000',
  canShip,
  shipStatus,
});
const WORKSHEET = {
  orders: [
    {
      salesOrderId: 'so-1',
      orderNumber: 7,
      refNumber: 'SO-7',
      date: '2026-12-01T00:00:00.000Z',
      status: 'open',
      customerId: 'c1',
      customerName: 'Acme Builders',
      openAmount: '100.00',
      shippableAmount: '60.00',
      shipStatus: 'partial',
      lines: [line('l1', 'it-1', 'Widget', '10.00', '10.0000', '6.0000', '6.0000', 'partial')],
    },
    {
      salesOrderId: 'so-2',
      orderNumber: 8,
      refNumber: null,
      date: '2026-12-02T00:00:00.000Z',
      status: 'open',
      customerId: 'c2',
      customerName: 'Beta Corp',
      openAmount: '40.00',
      shippableAmount: '40.00',
      shipStatus: 'complete',
      lines: [line('l2', 'it-2', 'Gadget', '20.00', '2.0000', '5.0000', '2.0000', 'complete')],
    },
  ],
  items: [
    { itemId: 'it-1', name: 'Widget', onHand: '6.0000', committedToOrders: '10.0000', committedToBuilds: '0.0000', available: '-4.0000' },
    { itemId: 'it-2', name: 'Gadget', onHand: '5.0000', committedToOrders: '2.0000', committedToBuilds: '0.0000', available: '3.0000' },
  ],
  totals: { orders: 2, complete: 1, partial: 1, none: 0, shippableAmount: '100.00' },
};

domTest('Sales Order Fulfillment: orders are picked, a quantity changed, a pick list printed and invoices created', async () => {
  const calls = stubFetch({
    'GET /api/fulfillment': WORKSHEET,
    'GET /api/customers': [
      { id: 'c1', displayName: 'Acme Builders' },
      { id: 'c2', displayName: 'Beta Corp' },
    ],
    'GET /api/items': { items: [{ id: 'it-1', name: 'Widget', type: 'inventory' }] },
    'POST /api/fulfillment': {
      results: [
        { salesOrderId: 'so-1', orderNumber: 7, refNumber: 'SO-7', customerName: 'Acme Builders', ok: true, invoiceNumber: 1050, invoiceRef: '1050', total: '40.00' },
        { salesOrderId: 'so-2', orderNumber: 8, refNumber: null, customerName: 'Beta Corp', ok: false, error: 'Beta Corp is inactive.' },
      ],
      invoiced: 1,
      failed: 1,
    },
  });
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  try {
    await mount(
      <>
        <Toaster />
        <SoFulfillmentPage />
      </>,
    );
    await until(() => textOf().includes('Acme Builders') && textOf().includes('Beta Corp'), 'the open orders');
    check(textOf().includes('2 open orders') && textOf().includes('1 partial') && textOf().includes('1 complete'), 'the totals');
    check(textOf().includes('Can ship partial') && textOf().includes('Can ship complete'), 'what each order can ship');

    // Item availability: a Widget shortfall shows.
    await click(button('Show item availability'), 'Show item availability');
    const widgetRow = await until(() => $$('tr').find((r) => textOf(r).startsWith('Widget')), 'the Widget availability row');
    check(textOf(widgetRow).includes('-4'), `Widget is 4 short (got "${textOf(widgetRow)}")`);

    // Open SO-7: what is left of its Widget line, with 6 to ship now.
    await click(button('#SO-7'), 'open SO-7');
    const qty = await until(() => $<HTMLInputElement>('[aria-label="Quantity to ship for Widget"]'), 'the quantity to ship');
    equal(qty.value, '6', 'it ships what can ship');

    await click($('[aria-label="Select sales order SO-7"]'), 'pick SO-7');
    await click($('[aria-label="Select sales order 8"]'), 'pick order 8');
    await until(() => textOf().includes('2 orders selected') && textOf().includes('$100.00 to ship'), 'the value of what is picked');

    // More than is left on the order: refused, nothing invoiced.
    await setValue(qty, '12', 'the quantity to ship');
    await click(button('Create invoices'), 'Create invoices');
    await until(() => textOf().includes('SO #SO-7: only 10 of Widget remain.'), 'the quantity is refused');
    equal(sent(calls, 'POST', '/api/fulfillment').length, 0, 'nothing is invoiced');

    // Ship 4 of the Widgets.
    await setValue(qty, '4', 'the quantity to ship');
    await until(() => textOf().includes('$80.00 to ship'), 'the value follows the quantity');
    const selections = JSON.stringify([{ salesOrderId: 'so-1', lines: [{ lineId: 'l1', quantity: '4' }] }, { salesOrderId: 'so-2' }]);

    await click(button('Print pick list'), 'Print pick list');
    await until(() => opened.length === 1, 'the pick list opens');
    check(opened[0].startsWith('/api/fulfillment/pick-list?s='), `the pick list (got ${opened[0]})`);
    equal(decodeURIComponent(opened[0].split('?s=')[1]), selections, 'the pick list is for what is picked');

    await setValue($<HTMLInputElement>('#inv-date'), '2026-12-21', 'the invoice date');
    await click(button('Create invoices'), 'Create invoices');
    const made = await until(() => sent(calls, 'POST', '/api/fulfillment')[0], 'the invoices are created');
    equal(made.date, '2026-12-21', 'on the invoice date');
    equal(JSON.stringify(made.selections), selections, 'SO-7 with the quantity typed, order 8 as it can ship');

    const results = await until(() => dialogTitled('Batch invoicing results'), 'the results');
    check(textOf(results).includes('Invoice #1050'), 'the invoice made');
    check(textOf(results).includes('Beta Corp is inactive.'), 'why the other was not');
    await until(() => textOf().includes('Created 1; 1 not invoiced.'), 'the count');
    await until(() => gets(calls, '/api/fulfillment').length >= 2, 'the worksheet is read again');
    await until(() => textOf().includes('0 orders selected'), 'nothing is left picked');
    await click(button('Done', results), 'Done');
    await until(() => !dialogTitled('Batch invoicing results'), 'the results close');

    // A filter asks the server for that customer's orders.
    await setValue($<HTMLSelectElement>('#f-cust'), 'c1', 'the customer filter');
    await until(() => gets(calls, '/api/fulfillment?customerId=c1').length === 1, "that customer's orders are asked for");
  } finally {
    window.open = realOpen;
  }
  await unmount();
});

runDomTests();
