// Gap audit F36-12: the invoice sub-screens (Print & Send Forms, Retainage, Statement Charges,
// Batch Invoicing) were mounted by no screen test (their services are tested, the screens only
// type-checked). Driven here in a browser window (test/invoiceSubScreens.dom.test.ts):
//  - Print & Send Forms: the picked forms are emailed; the print queue is printed and only marked
//    printed after "Did everything print?"; a statement is emailed; without email set up, nothing
//    can be sent;
//  - Retainage: what is still held ties to the account; Bill retainage refuses more than is held,
//    asks over the credit limit and creates the invoice;
//  - Statement Charges: a charge is added from an item, edited and voided; a part-paid or void
//    charge cannot be voided;
//  - Batch Invoicing: a billing group picks its active customers and is saved; the invoices are
//    created (a rate not typed is left to each customer's price), and a customer over the credit
//    limit is billed with "Bill them anyway".
import * as React from 'react';
import SendFormsPage from '@/app/invoices/send-forms/page';
import RetainagePage from '@/app/invoices/retainage/page';
import StatementChargesPage from '@/app/invoices/statement-charges/page';
import BatchInvoicingPage from '@/app/invoices/batch/page';
import { Toaster } from '@/components/ui';
import { todayISO } from '@/lib/dates';
import { $, $$, button, check, click, domTest, equal, mount, press, reply, runDomTests, settle, stubFetch, textOf, typeText, unmount, until, type FetchCall } from './kit';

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
const rowWith = (text: string) => $$('tbody tr').find((r) => textOf(r).includes(text)) ?? null;
/** The checkbox inside the <label> whose text includes `text`. */
const boxLabelled = (text: string, scope: ParentNode = document) =>
  $$('label', scope).find((l) => textOf(l).includes(text))?.querySelector<HTMLInputElement>('input') ?? null;

/** Run `fn` with window.open noting the URLs it was asked to open (PDFs open in a new window). */
async function withWindowOpen(fn: (opened: string[]) => Promise<void>) {
  const opened: string[] = [];
  const realOpen = window.open;
  window.open = ((url?: string | URL) => {
    opened.push(String(url));
    return null;
  }) as typeof window.open;
  try {
    await fn(opened);
  } finally {
    window.open = realOpen;
  }
}

// ---------------------------------------------------------------------------
// Print & Send Forms
// ---------------------------------------------------------------------------

const form = (kind: string, id: string, number: string, customerName: string, customerEmail: string | null, total: string) => ({
  kind,
  id,
  number,
  date: '2026-12-01T00:00:00.000Z',
  customerId: 'c1',
  customerName,
  customerEmail,
  total,
});

function sendFormsRoutes(configured: boolean) {
  let emailQueue = [form('invoice', 'inv-1', '1001', 'Acme Builders', 'ap@acme.example', '150.00'), form('estimate', 'est-1', 'E-5', 'Beta Corp', null, '80.00')];
  let printQueue = [form('sales_receipt', 'sr-1', 'SR-3', 'Cash Customer', null, '25.00'), form('credit_memo', 'cm-1', 'CM-2', 'Acme Builders', null, '10.00')];
  return {
    'GET /api/sales-forms/queue': (call: FetchCall) => ({ items: call.path.includes('mode=print') ? printQueue : emailQueue }),
    'GET /api/email/status': { configured },
    'GET /api/customers': [
      { id: 'c1', displayName: 'Acme Builders', email: 'ap@acme.example' },
      { id: 'c2', displayName: 'Beta Corp', email: null },
    ],
    'POST /api/sales-forms/queue': (call: FetchCall) => {
      const b = call.body as { action: string; items: Array<{ kind: string; id: string }> };
      const picked = new Set(b.items.map((i) => i.id));
      if (b.action === 'send_emails') {
        const done = emailQueue.filter((i) => picked.has(i.id));
        emailQueue = emailQueue.filter((i) => !picked.has(i.id));
        return { sent: done, failed: [] };
      }
      printQueue = printQueue.filter((i) => !picked.has(i.id));
      return { ok: true };
    },
    'POST /api/sales-forms/statement-email': { to: 'billing@acme.example' },
  };
}

domTest('Print & Send Forms: picked forms are emailed, the print queue printed and marked, a statement emailed', async () => {
  const calls = stubFetch(sendFormsRoutes(true));
  await withWindowOpen(async (opened) => {
    await mount(
      <>
        <Toaster />
        <SendFormsPage />
      </>,
    );
    await until(() => rowWith('#1001') && rowWith('#E-5'), 'the forms to be emailed');
    check(textOf(rowWith('#E-5')).includes('No email on file'), 'a form with no address says so');
    await until(() => textOf().includes('2 selected'), 'every form is picked');

    // Only the invoice is sent.
    await click($('[aria-label="Select Estimate E-5"]'), 'untick the estimate');
    await until(() => textOf().includes('1 selected'), 'one form picked');
    await click(button('Send selected'), 'Send selected');
    const send = await until(() => sent(calls, 'POST', '/api/sales-forms/queue')[0], 'the forms are sent');
    equal(JSON.stringify(send), JSON.stringify({ action: 'send_emails', items: [{ kind: 'invoice', id: 'inv-1' }] }), 'only the picked form');
    await until(() => textOf().includes('1 form emailed.'), 'the count sent');
    await until(() => !rowWith('#1001') && rowWith('#E-5'), 'the sent form leaves the queue');

    // To be printed: printed, then marked only after the question.
    await click(button('To be printed'), 'To be printed');
    await until(() => rowWith('#SR-3') && rowWith('#CM-2'), 'the forms to be printed');
    await until(() => textOf().includes('2 selected'), 'every form to print is picked');
    await click(button('Print selected'), 'Print selected');
    await until(() => opened.length === 2, 'each form opens to print');
    equal(JSON.stringify(opened), JSON.stringify(['/api/sales-forms/sales_receipt/sr-1/pdf', '/api/sales-forms/credit_memo/cm-1/pdf']), 'the PDFs of the forms');
    const asked = await until(() => dialogTitled('Did everything print?'), 'the question');
    equal(sent(calls, 'POST', '/api/sales-forms/queue').length, 1, 'nothing is marked before the answer');
    await click(button('Mark as printed', asked), 'Mark as printed');
    const marked = await until(() => sent(calls, 'POST', '/api/sales-forms/queue')[1], 'the forms are marked printed');
    equal(
      JSON.stringify(marked),
      JSON.stringify({ action: 'mark_printed', items: [{ kind: 'sales_receipt', id: 'sr-1' }, { kind: 'credit_memo', id: 'cm-1' }] }),
      'both forms marked',
    );
    await until(() => textOf().includes('Marked as printed.'), 'the forms are marked');
    await until(() => textOf().includes('Nothing waiting'), 'the print queue is empty');

    // A customer statement, for dates, to another address.
    await until(() => $('#st-cust option[value="c1"]'), 'the customer list');
    await setValue($<HTMLSelectElement>('#st-cust'), 'c1', 'the customer');
    await setValue($<HTMLInputElement>('#st-from'), '2026-11-01', 'From');
    await setValue($<HTMLInputElement>('#st-to'), '2026-11-30', 'To');
    await setValue($<HTMLInputElement>('#st-email'), 'billing@acme.example', 'Send to');
    await click(button('Preview PDF'), 'Preview PDF');
    await until(() => opened.length === 3, 'the statement preview opens');
    equal(opened[2], '/api/reports/customer-statement/pdf?customerId=c1&from=2026-11-01&to=2026-11-30', 'the statement previewed');
    await click(button('Email statement'), 'Email statement');
    const stmt = await until(() => sent(calls, 'POST', '/api/sales-forms/statement-email')[0], 'the statement is emailed');
    equal(JSON.stringify(stmt), JSON.stringify({ customerId: 'c1', from: '2026-11-01', to: '2026-11-30', email: 'billing@acme.example' }), 'the statement sent');
    await until(() => textOf().includes('Statement emailed to billing@acme.example.'), 'where it went');
  });
  await unmount();
});

domTest('Print & Send Forms: without email set up, nothing can be sent and the screen says where to set it up', async () => {
  const calls = stubFetch(sendFormsRoutes(false));
  await mount(
    <>
      <Toaster />
      <SendFormsPage />
    </>,
  );
  await until(() => textOf().includes('Email is not set up yet'), 'the warning');
  check($('a[href="/settings?tab=sendForms"]'), 'a link to the mail settings');
  await until(() => rowWith('#1001'), 'the queue');
  check(button('Send selected')?.disabled, 'Send selected is off');
  await until(() => $('#st-cust option[value="c1"]'), 'the customer list');
  await setValue($<HTMLSelectElement>('#st-cust'), 'c1', 'the customer');
  check(button('Email statement')?.disabled, 'Email statement is off');
  check(!button('Preview PDF')?.disabled, 'the statement can still be previewed');
  // Printing still works.
  await click(button('To be printed'), 'To be printed');
  await until(() => rowWith('#SR-3'), 'the print queue');
  check(!textOf().includes('Email is not set up yet'), 'no email warning on the print queue');
  check(!button('Print selected')?.disabled, 'Print selected is on');
  equal(sent(calls, 'POST', '/api/sales-forms/queue').length, 0, 'nothing was sent');
  await unmount();
});

// ---------------------------------------------------------------------------
// Retainage
// ---------------------------------------------------------------------------

const RETAINAGE = {
  asOf: '2026-12-20',
  rows: [
    {
      customerId: 'c1',
      displayName: 'Acme Builders',
      held: '1000.00',
      billed: '400.00',
      open: '600.00',
      glOpen: '600.00',
      documents: [
        { invoiceId: 'i1', refNumber: '1001', date: '2026-09-01T00:00:00.000Z', kind: 'held', amount: '1000.00' },
        { invoiceId: 'i2', refNumber: '1010', date: '2026-11-01T00:00:00.000Z', kind: 'billed', amount: '400.00' },
      ],
    },
    { customerId: 'c2', displayName: 'Beta Corp', held: '200.00', billed: '200.00', open: '0.00', glOpen: '0.00', documents: [] },
  ],
  totalHeld: '1200.00',
  totalBilled: '600.00',
  totalOpen: '600.00',
  accountBalance: '600.00',
  ties: true,
};

domTest('Retainage: what is held ties to the account; Bill retainage refuses too much, asks over the credit limit, creates the invoice', async () => {
  let posts = 0;
  const calls = stubFetch({
    'GET /api/invoices/retainage': RETAINAGE,
    'GET /api/doc-numbers': { nextNumber: '1045' },
    'POST /api/invoices/retainage': (call: FetchCall) => {
      posts++;
      if (!(call.body as { overrideCreditLimit?: boolean }).overrideCreditLimit) {
        return reply(409, {
          error: "Credit limit exceeded: this customer's balance would be 5250.00, which is 250.00 over their credit limit of 5000.00. Save anyway?",
          code: 'CREDIT_LIMIT',
          details: { warning: 'CREDIT_LIMIT' },
        });
      }
      return { id: 'inv-new', invoiceNumber: 1045, refNumber: '1045' };
    },
  });
  await mount(
    <>
      <Toaster />
      <RetainagePage />
    </>,
  );
  await until(() => rowWith('Acme Builders'), 'the customers with retainage');
  check(gets(calls, `/api/invoices/retainage?asOf=${todayISO()}`).length >= 1, 'read as of today');
  check(textOf().includes('Still held: $600.00'), 'what is still held');
  check(textOf().includes('Matches Retainage Receivable ($600.00)'), 'it ties to the account');
  check(textOf(rowWith('Beta Corp')).includes('All billed'), 'a customer with nothing held left');
  equal($$('button').filter((b) => textOf(b) === 'Bill retainage').length, 1, 'only the customer with retainage held can be billed');

  // Another date asks again.
  await setValue($<HTMLInputElement>('#ret-asof'), '2026-10-31', 'As of');
  await until(() => gets(calls, '/api/invoices/retainage?asOf=2026-10-31').length === 1, 'read as of that date');

  // The invoices behind it.
  await click($$('button[aria-expanded]').find((b) => textOf(b) === 'Acme Builders') ?? null, 'open Acme Builders');
  await until(() => textOf().includes('Invoice #1001') && textOf().includes('Held back'), 'the invoice that held it');
  check(textOf().includes('Invoice #1010') && textOf().includes('Billed'), 'the invoice that billed some');

  await click(button('Bill retainage'), 'Bill retainage');
  const box = await until(() => dialogTitled('Bill retainage — Acme Builders'), 'the Bill retainage window');
  await until(() => $<HTMLInputElement>('#ret-number', box)?.value === '1045', 'the next invoice number');
  equal($<HTMLInputElement>('#ret-amount', box)?.value, '600.00', 'all of it by default');

  // More than is held: refused.
  await setValue($<HTMLInputElement>('#ret-amount', box), '700', 'the amount');
  await click(button('Create invoice', box), 'Create invoice');
  await until(() => textOf().includes('Only $600.00 is still held for Acme Builders.'), 'the amount is refused');
  equal(posts, 0, 'nothing is billed');

  // Part of it, over the credit limit: asked, then saved anyway.
  await setValue($<HTMLInputElement>('#ret-amount', box), '250', 'the amount');
  await setValue($<HTMLInputElement>('#ret-date', box), '2026-12-19', 'the invoice date');
  await setValue($<HTMLInputElement>('#ret-memo', box), 'Phase 1 accepted', 'the memo');
  await click(button('Create invoice', box), 'Create invoice');
  const limit = await until(() => dialogTitled('Over the credit limit'), 'the credit limit question');
  check(textOf(limit).includes('250.00 over their credit limit'), 'by how much');
  await click(button('Save anyway', limit), 'Save anyway');
  await until(() => posts === 2, 'saved again with the override');
  const [first, second] = sent(calls, 'POST', '/api/invoices/retainage');
  equal(
    JSON.stringify(first),
    JSON.stringify({ customerId: 'c1', date: '2026-12-19', amount: '250', memo: 'Phase 1 accepted', allowDuplicateNumber: false, overrideCreditLimit: false }),
    'the first save (the suggested number is left to the server)',
  );
  equal(second.overrideCreditLimit, true, 'the second save overrides the limit');
  await until(() => textOf().includes('Invoice #1045 created for the released retainage.'), 'the invoice is created');
  await until(() => !dialogTitled('Bill retainage'), 'the window closes');
  await unmount();
});

// ---------------------------------------------------------------------------
// Statement Charges
// ---------------------------------------------------------------------------

domTest('Statement Charges: a charge is added from an item, edited and voided', async () => {
  const charge = (id: string, customerId: string, customerName: string, n: number, status: string, total: string, balanceDue: string, description: string) => ({
    id,
    customerId,
    customerName,
    invoiceNumber: n,
    date: '2026-11-01T00:00:00.000Z',
    dueDate: '2026-11-30T00:00:00.000Z',
    status,
    total,
    balanceDue,
    memo: null,
    line: { itemId: null, itemName: null, description, quantity: '1.0000', rate: total },
  });
  const charges = [
    charge('sc-1', 'c1', 'Acme Builders', 2001, 'open', '120.00', '120.00', 'Late fee'),
    charge('sc-2', 'c2', 'Beta Corp', 2002, 'partial', '90.00', '40.00', 'Storage'),
    charge('sc-3', 'c1', 'Acme Builders', 2003, 'void', '0.00', '0.00', 'Entered twice'),
  ];
  const calls = stubFetch({
    'GET /api/customers': [
      { id: 'c1', displayName: 'Acme Builders' },
      { id: 'c2', displayName: 'Beta Corp' },
    ],
    'GET /api/items': {
      items: [
        { id: 'it-1', name: 'Monthly Service', type: 'service', salesPrice: '75.00', description: 'Monthly service fee' },
        { id: 'it-d', name: 'Loyalty Discount', type: 'discount', salesPrice: null },
      ],
    },
    'GET /api/invoices/statement-charges': (call: FetchCall) => {
      const customerId = new URL(call.path, 'http://x').searchParams.get('customerId');
      return { charges: charges.filter((c) => !customerId || c.customerId === customerId) };
    },
    'POST /api/invoices/statement-charges': { id: 'sc-4' },
    'PUT /api/invoices/statement-charges/sc-1': { id: 'sc-1' },
    'DELETE /api/invoices/sc-1': { ok: true },
  });
  await mount(
    <>
      <Toaster />
      <StatementChargesPage />
    </>,
  );
  await until(() => rowWith('Late fee') && rowWith('Storage') && rowWith('Entered twice'), "every customer's charges");
  check($('[aria-label="Void charge"]', rowWith('Late fee')!), 'an unpaid charge can be voided');
  check($('[aria-label="Edit charge"]', rowWith('Storage')!) && !$('[aria-label="Void charge"]', rowWith('Storage')!), 'a part-paid charge can be edited, not voided');
  check(!$('button', rowWith('Entered twice')!), 'a void charge has no actions');
  await until(() => $('#sc-item option[value="it-1"]'), 'the item list');
  check(!$('#sc-item option[value="it-d"]'), 'a discount item is not offered');

  // No customer: refused.
  await setValue($<HTMLInputElement>('#sc-rate'), '10', 'the rate');
  await click(button('Add charge'), 'Add charge');
  await until(() => textOf().includes('Pick a customer.'), 'the customer is asked for');
  equal(sent(calls, 'POST', '/api/invoices/statement-charges').length, 0, 'nothing is saved');
  await setValue($<HTMLInputElement>('#sc-rate'), '', 'the rate');

  // Add: the item fills the description and rate; 2 of them.
  await setValue($<HTMLSelectElement>('#sc-cust'), 'c1', 'the customer');
  await until(() => gets(calls, '/api/invoices/statement-charges?customerId=c1').length === 1, "the customer's charges");
  await until(() => !rowWith('Storage'), "only the customer's charges are listed");
  await setValue($<HTMLSelectElement>('#sc-item'), 'it-1', 'the item');
  equal($<HTMLInputElement>('#sc-desc')?.value, 'Monthly service fee', "the item's description");
  equal($<HTMLInputElement>('#sc-rate')?.value, '75', "the item's price");
  await setValue($<HTMLInputElement>('#sc-qty'), '2', 'the quantity');
  await until(() => textOf().includes('Amount $150.00'), 'the amount');
  await setValue($<HTMLInputElement>('#sc-date'), '2026-12-01', 'the date');
  await setValue($<HTMLInputElement>('#sc-due'), '2026-12-31', 'the due date');
  await click(button('Add charge'), 'Add charge');
  const added = await until(() => sent(calls, 'POST', '/api/invoices/statement-charges')[0], 'the charge is added');
  equal(
    JSON.stringify(added),
    JSON.stringify({ customerId: 'c1', date: '2026-12-01', dueDate: '2026-12-31', itemId: 'it-1', description: 'Monthly service fee', quantity: '2', rate: '75', overrideCreditLimit: false }),
    'the charge saved',
  );
  await until(() => textOf().includes('Statement charge added.'), 'the charge is confirmed');
  await until(() => $<HTMLSelectElement>('#sc-item')?.value === '' && $<HTMLInputElement>('#sc-rate')?.value === '', 'the form is cleared for the next one');

  // Edit the late fee.
  await click($('[aria-label="Edit charge"]', rowWith('Late fee')!), 'Edit the late fee');
  await until(() => button('Save changes'), 'the form holds the charge');
  check($<HTMLSelectElement>('#sc-cust')?.disabled, 'the customer of a saved charge cannot change');
  equal($<HTMLInputElement>('#sc-desc')?.value, 'Late fee', 'its description');
  equal($<HTMLInputElement>('#sc-rate')?.value, '120', 'its rate');
  equal($<HTMLInputElement>('#sc-date')?.value, '2026-11-01', 'its date');
  await setValue($<HTMLInputElement>('#sc-rate'), '135', 'the rate');
  await click(button('Save changes'), 'Save changes');
  const edited = await until(() => sent(calls, 'PUT', '/api/invoices/statement-charges/sc-1')[0], 'the charge is saved');
  equal(edited.rate, '135', 'the new rate');
  equal(edited.description, 'Late fee', 'the description kept');
  equal(edited.dueDate, '2026-11-30', 'the due date kept');
  await until(() => textOf().includes('Statement charge updated.'), 'the change is confirmed');
  await until(() => button('Add charge'), 'the form is back to adding');

  // Void it: asked first.
  await click($('[aria-label="Void charge"]', rowWith('Late fee')!), 'Void the late fee');
  const asked = await until(() => dialogTitled('Void statement charge'), 'the void question');
  check($$('[role="dialog"]').length === 1 && calls.every((c) => c.method !== 'DELETE'), 'nothing is voided before the answer');
  await click(button('Void charge', asked), 'Void charge');
  await until(() => calls.some((c) => c.method === 'DELETE' && c.path === '/api/invoices/sc-1'), 'the charge is voided');
  await until(() => textOf().includes('Statement charge voided.'), 'the void is confirmed');
  await unmount();
});

// ---------------------------------------------------------------------------
// Batch Invoicing
// ---------------------------------------------------------------------------

domTest('Batch Invoicing: a billing group picks its customers, invoices are created, and one over its limit billed anyway', async () => {
  let batches = 0;
  const calls = stubFetch({
    'GET /api/billing-groups': { groups: [{ id: 'g1', name: 'Monthly clients', customerIds: ['c1', 'c3'] }] },
    'GET /api/customers': [
      { id: 'c1', displayName: 'Acme Builders', isActive: true },
      { id: 'c2', displayName: 'Beta Corp', isActive: true },
      { id: 'c3', displayName: 'Gone Co', isActive: false },
    ],
    'GET /api/type-lists/customer': { types: [] },
    'GET /api/items': {
      items: [{ id: 'it-1', name: 'Monthly Service', type: 'service', description: 'Monthly service fee', salesPrice: '75.00', taxable: true, isActive: true }],
    },
    'GET /api/tax-rates': [],
    'POST /api/pricing/quote': { quotes: [] },
    'PATCH /api/billing-groups/g1': { id: 'g1' },
    'POST /api/billing-groups': (call: FetchCall) => ({ id: 'g2', ...(call.body as object) }),
    'POST /api/invoices/batch': () => {
      batches++;
      return batches === 1
        ? {
            created: [{ customerId: 'c1', customerName: 'Acme Builders', invoiceNumber: 1101, total: '125.00' }],
            skipped: [{ customerId: 'c2', customerName: 'Beta Corp', reason: 'Beta Corp would be $25.00 over the credit limit.', code: 'CREDIT_LIMIT' }],
          }
        : { created: [{ customerId: 'c2', customerName: 'Beta Corp', invoiceNumber: 1102, total: '125.00' }], skipped: [] };
    },
  });
  await mount(
    <>
      <Toaster />
      <BatchInvoicingPage />
    </>,
  );
  const pickBox = (name: string) => boxLabelled(name);
  await until(() => $('#bi-group option[value="g1"]') && pickBox('Beta Corp'), 'the billing groups and customers');
  check(!pickBox('Gone Co'), 'an inactive customer is not offered');

  // The group picks its active customer and says one is left out.
  await setValue($<HTMLSelectElement>('#bi-group'), 'g1', 'the billing group');
  await until(() => pickBox('Acme Builders')?.checked, "the group's customer is picked");
  await until(() => textOf().includes('1 inactive customer is in this group and not picked.'), 'the inactive member is named');
  check(!pickBox('Beta Corp')?.checked, 'another customer is not picked');
  await click(pickBox('Beta Corp'), 'pick Beta Corp');
  await until(() => textOf().includes('2 picked'), 'two picked');

  // The group keeps the new selection.
  await click(button('Save picked customers to this group'), 'Save picked customers to this group');
  const updated = await until(() => sent(calls, 'PATCH', '/api/billing-groups/g1')[0], 'the group is updated');
  equal(JSON.stringify(updated), JSON.stringify({ customerIds: ['c1', 'c2'] }), 'its customers');
  await until(() => textOf().includes('"Monthly clients" now has 2 customers.'), 'the group is confirmed');

  // What to bill: the item at each customer's own price, and a typed setup fee.
  $<HTMLInputElement>('[aria-label="Line 1 item"]')!.focus();
  await settle();
  await typeText('Monthly Service');
  await press('Tab');
  const rows = () => $$('[data-grid-row]');
  await until(() => $<HTMLInputElement>('input[placeholder="Description"]', rows()[0])?.value === 'Monthly service fee', 'the item fills the line');
  await click(button('Add Line'), 'Add Line');
  await until(() => rows().length === 2, 'a second line');
  await setValue($<HTMLInputElement>('input[placeholder="Description"]', rows()[1]), 'Setup fee', 'the description');
  await setValue($<HTMLInputElement>('input[placeholder="Rate"]', rows()[1]), '50', 'the rate');
  await setValue($<HTMLInputElement>('#bi-date'), '2026-12-01', 'the invoice date');
  await setValue($<HTMLSelectElement>('#bi-tax'), 'none', 'no tax');
  await setValue($<HTMLInputElement>('#bi-memo'), 'December', 'the memo');
  await click(boxLabelled('To be emailed'), 'To be emailed');
  await until(() => textOf().includes('About $125.00 each'), 'what each invoice comes to');

  await click(button('Create 2 invoices'), 'Create 2 invoices');
  const first = await until(() => sent(calls, 'POST', '/api/invoices/batch')[0], 'the invoices are created');
  equal(
    JSON.stringify(first),
    JSON.stringify({
      customerIds: ['c1', 'c2'],
      date: '2026-12-01',
      dueDate: null,
      memo: 'December',
      toBePrinted: false,
      toBeEmailed: true,
      overrideCreditLimit: false,
      useCustomerTaxRate: false,
      taxRateId: null,
      lines: [
        { itemId: 'it-1', description: 'Monthly service fee', quantity: '1', rate: null, taxable: true },
        { itemId: null, description: 'Setup fee', quantity: '1', rate: '50', taxable: true },
      ],
    }),
    'the batch sent (the item rate left to each customer)',
  );
  await until(() => textOf().includes('1 invoice created.'), 'the count');
  check(textOf().includes('Invoice #1101'), 'the invoice made');
  check(textOf().includes('Beta Corp would be $25.00 over the credit limit.'), 'why the other was not');
  check(textOf().includes('1 customer is over the credit limit (still picked).'), 'the customer over the limit');
  await until(() => textOf().includes('1 picked') && pickBox('Beta Corp')?.checked && !pickBox('Acme Builders')?.checked, 'only the customer left is picked');

  await click(button('Bill them anyway'), 'Bill them anyway');
  const second = await until(() => sent(calls, 'POST', '/api/invoices/batch')[1], 'billed anyway');
  equal(JSON.stringify(second.customerIds), JSON.stringify(['c2']), 'only the customer over the limit');
  equal(second.overrideCreditLimit, true, 'with the override');
  await until(() => textOf().includes('Invoice #1102'), 'its invoice');

  // <Add New>: the selection is saved as a new group (everyone was billed, so nobody is picked).
  await until(() => textOf().includes('0 picked'), 'nobody left to bill');
  await click(pickBox('Acme Builders'), 'pick Acme Builders');
  await setValue($<HTMLSelectElement>('#bi-group'), '__add_new__', '<Add New>');
  const box = await until(() => dialogTitled('New billing group'), 'the new group window');
  await setValue($<HTMLInputElement>('#bi-group-name', box), 'Year-end', 'the group name');
  await click(button('Save', box), 'Save');
  const created = await until(() => sent(calls, 'POST', '/api/billing-groups')[0], 'the group is saved');
  equal(created.name, 'Year-end', 'its name');
  equal(JSON.stringify(created.customerIds), JSON.stringify(['c1']), 'the customer picked');
  await until(() => !dialogTitled('New billing group'), 'the window closes');
  await unmount();
});

runDomTests();
