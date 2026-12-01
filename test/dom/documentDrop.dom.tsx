// Drag and drop a document onto a new bill / invoice, in a real browser window
// (test/documentDrop.dom.test.ts):
//  - Enter Bills: a bill file dropped anywhere on a NEW bill is read at once and fills the vendor,
//    bill #, dates and lines; nothing is saved until Save, and then the file is attached to the
//    saved bill;
//  - Create Invoices: a document dropped on a NEW invoice waits to be attached; "Fill the invoice
//    from it" fills the customer, number and lines (item matched, the document's rate kept); the
//    file is attached to the saved invoice.
import * as React from 'react';
import InvoicesPage from '@/app/invoices/page';
import BillsPage from '@/app/bills/page';
import { Toaster } from '@/components/ui';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';
import { atLocalTime } from './clock';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const VENDOR = id(1);
const SUPPLIES = id(2);
const BILL = id(3);
const CUST = id(4);
const ITEM = id(5);
const INV = id(6);

const sent = (calls: FetchCall[], method: string, path: string) => calls.filter((c) => c.method === method && c.path === path);
const body = (c: FetchCall | undefined) => (c?.body ?? {}) as Record<string, unknown>;
const field = (label: string) => $<HTMLInputElement>(`[aria-label="${label}"]`);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');

/** Drop a file on an element the way the browser does (dragenter / dragover / drop). */
async function dropFile(target: Element | null, file: File) {
  check(target, 'missing drop target');
  const dt = new DataTransfer();
  dt.items.add(file);
  for (const type of ['dragenter', 'dragover', 'drop']) {
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
  }
  await settle(50);
}

const pdf = (name: string) => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34])], name, { type: 'application/pdf' });

const reading = (over: Record<string, unknown>) => ({
  kind: 'bill',
  filename: 'acme-bill.pdf',
  method: 'pdf-text',
  message: null,
  ai: { used: false, locality: null, note: 'No AI is connected.' },
  partyName: null,
  match: null,
  number: null,
  date: null,
  dueDate: null,
  terms: null,
  subtotal: null,
  tax: null,
  total: null,
  lines: [],
  accountSource: 'none',
  notes: [],
  ...over,
});

// ---------------------------------------------------------------------------
// Enter Bills
// ---------------------------------------------------------------------------

domTest('Bill: a dropped bill fills the new bill; the file is attached once it is saved', async () => {
  await atLocalTime([2026, 11, 16], async () => {
    const calls = stubFetch({
      'GET /api/bills': [],
      'GET /api/vendors': [{ id: VENDOR, displayName: 'Acme Office Supply', isActive: true }],
      'GET /api/accounts': [{ id: SUPPLIES, code: '6300', name: 'Office Supplies', type: 'expense', subtype: 'operating_expenses', isActive: true }],
      'GET /api/items': { items: [] },
      'GET /api/classes': [],
      'GET /api/customers': [],
      'GET /api/preferences': { company: {}, my: {} },
      'POST /api/bills/read-document': {
        reading: reading({
          partyName: 'Acme Office Supply',
          match: { id: VENDOR, name: 'Acme Office Supply', score: 1 },
          number: 'A-10442',
          date: '2026-11-10',
          dueDate: '2026-12-10',
          total: '210.50',
          accountSource: 'vendor-default',
          lines: [
            { description: 'Copy paper', quantity: '2', rate: '45', amount: '90.00', accountId: SUPPLIES, itemId: null, itemName: null },
            { description: 'Toner', quantity: null, rate: null, amount: '120.50', accountId: SUPPLIES, itemId: null, itemName: null },
          ],
        }),
      },
      'POST /api/bills': { id: BILL, vendorId: VENDOR, total: '210.50' },
      'POST /api/attachments': { id: id(90), entityType: 'bill', entityId: BILL, filename: 'acme-bill.pdf' },
    });
    await mount(
      <>
        <BillsPage />
        <Toaster />
      </>,
    );
    await click(await until(() => button('New Bill'), 'the New Bill button'), 'New Bill');
    await until(() => $('[data-testid="bill-document-drop"]'), 'the drop zone on a new bill');
    // Dropped on the form (the Bill # label), not on the box itself.
    await dropFile($('label[for="bill-number"]'), pdf('acme-bill.pdf'));
    await until(() => sent(calls, 'POST', '/api/bills/read-document')[0], 'the file is read');
    await until(() => $<HTMLInputElement>('#bill-number')?.value === 'A-10442', 'the bill # is filled');
    equal($<HTMLInputElement>('#bill-date')!.value, '2026-11-10', 'bill date');
    equal($<HTMLInputElement>('#bill-due')!.value, '2026-12-10', 'due date');
    equal(field('Line 1 amount')?.value, '90.00', 'line 1 amount');
    equal(field('Line 2 amount')?.value, '120.50', 'line 2 amount');
    check(textOf().includes('Filled in from acme-bill.pdf'), 'says where the values came from');
    check(textOf().includes('attached when you save'), 'the file waits to be attached');
    equal(sent(calls, 'POST', '/api/bills').length, 0, 'nothing is saved by the drop');

    await click(button('Save & Close', dialog() ?? document), 'Save & Close');
    const post = await until(() => sent(calls, 'POST', '/api/bills')[0], 'the bill is saved');
    equal(body(post).vendorId, VENDOR, 'the matched vendor is sent');
    equal(body(post).billNumber, 'A-10442', 'the bill # is sent');
    const lines = body(post).lines as Array<{ accountId: string; amount: string }>;
    equal(lines.map((l) => `${l.accountId}:${l.amount}`).join(','), `${SUPPLIES}:90.00,${SUPPLIES}:120.50`, 'the lines are sent');
    const att = await until(() => sent(calls, 'POST', '/api/attachments')[0], 'the file is attached');
    equal(body(att).entityType, 'bill', 'attached to a bill');
    equal(body(att).entityId, BILL, 'attached to the saved bill');
    equal(body(att).filename, 'acme-bill.pdf', 'the dropped file');
    await unmount();
  });
});

// ---------------------------------------------------------------------------
// Create Invoices
// ---------------------------------------------------------------------------

domTest('Invoice: a dropped document is attached, and fills the invoice when asked', async () => {
  await atLocalTime([2026, 11, 16], async () => {
    const calls = stubFetch({
      'GET /api/invoices': [],
      'GET /api/customers': [{ id: CUST, displayName: 'Harbor Cafe', isActive: true }],
      'GET /api/email/status': { configured: false },
      'GET /api/items': { items: [{ id: ITEM, name: 'Sourdough loaves', type: 'non_inventory', salesPrice: '7.00', taxable: false, isActive: true }] },
      'GET /api/tax-rates': [],
      'GET /api/classes': [],
      'GET /api/jobs': [],
      'GET /api/preferences': { company: {}, my: {} },
      'POST /api/invoices/read-document': {
        reading: reading({
          kind: 'invoice',
          filename: 'order.pdf',
          partyName: 'Harbor Cafe',
          match: { id: CUST, name: 'Harbor Cafe', score: 1 },
          number: 'PO-77',
          date: '2026-11-12',
          total: '67.50',
          lines: [
            { description: 'Sourdough loaves', quantity: '3', rate: '6.5', amount: '19.50', accountId: null, itemId: ITEM, itemName: 'Sourdough loaves' },
            { description: 'Catering setup', quantity: null, rate: null, amount: '48.00', accountId: null, itemId: null, itemName: null },
          ],
        }),
      },
      'POST /api/invoices': { id: INV, invoiceNumber: 1001, refNumber: 'PO-77' },
      'POST /api/attachments': { id: id(91), entityType: 'invoice', entityId: INV, filename: 'order.pdf' },
    });
    await mount(
      <>
        <InvoicesPage />
        <Toaster />
      </>,
    );
    await click(await until(() => button(/New Invoice/), 'the New Invoice button'), 'New Invoice');
    await until(() => $('[data-testid="invoice-document-drop"]'), 'the drop zone on a new invoice');
    await dropFile($('[data-testid="invoice-document-drop"]'), pdf('order.pdf'));
    await until(() => textOf().includes('order.pdf'), 'the file is shown');
    equal(sent(calls, 'POST', '/api/invoices/read-document').length, 0, 'an invoice document is not read until asked');

    await click(button(/Fill the invoice from it/), 'Fill the invoice from it');
    await until(() => sent(calls, 'POST', '/api/invoices/read-document')[0], 'the file is read');
    await until(() => textOf().includes('Filled in from order.pdf'), 'the invoice is filled');
    await until(() => field('Line 2 rate')?.value === '48.00', 'line 2 rate');
    equal(field('Line 1 item')?.value, 'Sourdough loaves', 'line 1 item matched');
    equal(field('Line 1 rate')?.value, '6.5', 'line 1 keeps the document rate');
    equal($<HTMLInputElement>('#inv-date')!.value, '2026-11-12', 'invoice date');
    equal(sent(calls, 'POST', '/api/invoices').length, 0, 'nothing is saved by the fill');

    await click(button('Save & Close', dialog() ?? document), 'Save & Close');
    const post = await until(() => sent(calls, 'POST', '/api/invoices')[0], 'the invoice is saved');
    equal(body(post).customerId, CUST, 'the matched customer is sent');
    const lines = body(post).lines as Array<{ itemId: string | null; quantity: string; rate: string; description: string }>;
    equal(lines.length, 2, 'two lines');
    equal(`${lines[0].itemId}|${lines[0].quantity}|${lines[0].rate}`, `${ITEM}|3|6.5`, 'line 1: the item, with the document rate');
    equal(`${lines[1].itemId}|${lines[1].quantity}|${lines[1].rate}|${lines[1].description}`, 'null|1|48.00|Catering setup', 'line 2: a description line');
    const att = await until(() => sent(calls, 'POST', '/api/attachments')[0], 'the file is attached');
    equal(body(att).entityType, 'invoice', 'attached to an invoice');
    equal(body(att).entityId, INV, 'attached to the saved invoice');
    await unmount();
  });
});

runDomTests();
