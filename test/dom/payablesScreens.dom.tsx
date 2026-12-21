// Gap audit F37-09: no screen test mounted these payables screens. Driven here in a browser window
// (test/payablesScreens.dom.test.ts):
//  - Print Checks: two queued checks are checked, printed as one PDF, and only recorded after
//    "Did check(s) print OK?"; a check ticked Reprint stays in the list;
//  - Receive Items: items are received against a purchase order, for what is left on it;
//  - Enter Bill for Received Items: a received line is billed with the preview's total;
//  - Expense Reports: a report is created, submitted and reimbursed (after its question).
import * as React from 'react';
import PrintChecksPage from '@/app/print-checks/page';
import ItemReceiptsPage from '@/app/item-receipts/page';
import ReceiveBillPage from '@/app/receive-bill/page';
import ExpenseReportsPage from '@/app/expense-reports/page';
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

const posts = (calls: FetchCall[], path: string) => calls.filter((c) => c.method === 'POST' && c.path === path).map((c) => c.body as Record<string, unknown>);
const dialogTitled = (title: string) => $$('[role="dialog"]').find((d) => textOf(d.querySelector('h2')) === title) ?? null;

// ---------------------------------------------------------------------------
// Print Checks
// ---------------------------------------------------------------------------

domTest('Print Checks: a run is checked, printed as one PDF and recorded only after "printed OK"', async () => {
  const queued = (id: string, payee: string, amount: string, bank = 'bank-1', bankName = 'Checking') => ({
    source: 'expense',
    id,
    date: '2026-11-20T00:00:00.000Z',
    payee,
    amount,
    memo: null,
    paymentAccountId: bank,
    paymentAccountName: bankName,
  });
  const calls = stubFetch({
    'GET /api/print-queue': { items: [queued('e1', 'Shell Oil', '45.00'), queued('e2', 'Landlord LLC', '1200.00'), queued('e3', 'Other Bank Payee', '10.00', 'bank-2', 'Savings')] },
    'GET /api/print-queue/paychecks': { paychecks: [] },
    'GET /api/print-queue/refunds': { items: [] },
    'GET /api/checks/settings': {},
    'GET /api/check-numbers/next': { next: '1001' },
    'POST /api/print-queue/run': { ok: true },
    'POST /api/checks/pdf': { pdf: true },
    'POST /api/print-queue/confirm': {
      printed: [{ source: 'expense', id: 'e1', checkNumber: '1001' }],
      reprint: [{ source: 'expense', id: 'e2' }],
    },
  });
  // The printed PDF opens in a new window: note it instead.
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
        <PrintChecksPage />
      </>,
    );
    await until(() => $('[aria-label="Select check to Shell Oil"]'), 'the queue of the first bank account');
    check(!$('[aria-label="Select check to Other Bank Payee"]'), 'one bank account at a time');
    await until(() => $<HTMLInputElement>('#next-number')?.value === '1001', 'the next check number of that account');

    await click($('[aria-label="Select check to Shell Oil"]'), 'tick Shell Oil');
    await click($('[aria-label="Select check to Landlord LLC"]'), 'tick Landlord LLC');
    await click(await until(() => button('Print selected (2)'), 'Print selected (2)'), 'Print selected');

    // 1. The run is checked with one number per check; 2. one PDF; 3. the question.
    const run = await until(() => posts(calls, '/api/print-queue/run')[0], 'the run is checked');
    equal(JSON.stringify((run.items as Array<{ checkNumber: string }>).map((i) => i.checkNumber)), JSON.stringify(['1001', '1002']), 'numbered from the next check');
    const pdf = await until(() => posts(calls, '/api/checks/pdf')[0], 'the checks are printed');
    equal((pdf.items as unknown[]).length, 2, 'both checks in one PDF');
    await until(() => opened.length === 1, 'the PDF opens');
    const asked = await until(() => dialogTitled('Did check(s) print OK?'), 'the "printed OK" question');
    equal(posts(calls, '/api/print-queue/confirm').length, 0, 'nothing is recorded before the answer');

    // Landlord's check jammed: ticked Reprint, then OK.
    await click($('[aria-label="Reprint check 1002"]', asked), 'Reprint 1002');
    await click(button('OK', asked), 'OK');
    const confirmed = await until(() => posts(calls, '/api/print-queue/confirm')[0], 'the answer is recorded');
    const items = confirmed.items as Array<{ id: string; checkNumber: string; reprint: boolean }>;
    equal(items.find((i) => i.id === 'e1')?.reprint, false, 'Shell Oil printed');
    equal(items.find((i) => i.id === 'e2')?.reprint, true, 'Landlord to reprint');
    await until(() => !dialogTitled('Did check(s) print OK?'), 'the question closes');
    await until(() => textOf().includes('Check #1001 recorded.'), 'the printed check is recorded');
    await until(() => !$('[aria-label="Select check to Shell Oil"]'), 'the printed check leaves the list');
    check(($('[aria-label="Select check to Landlord LLC"]') as HTMLInputElement | null)?.checked, 'the check to reprint stays, ticked');
    equal($<HTMLInputElement>('#next-number')?.value, '1003', 'the next check is after the paper the run used');
    check(textOf().includes('Just Printed'), 'the printed check can still be put back to reprint');
  } finally {
    window.open = realOpen;
  }
  await unmount();
});

// ---------------------------------------------------------------------------
// Receive Items
// ---------------------------------------------------------------------------

domTest('Receive Items: items received against a purchase order are recorded with what is left on it', async () => {
  const receipts: Array<Record<string, unknown>> = [];
  const calls = stubFetch({
    'GET /api/item-receipts': () => receipts,
    'GET /api/vendors': [{ id: 'v-1', displayName: 'Widget Supply' }],
    'GET /api/items': { items: [{ id: 'it-1', name: 'Widget', type: 'inventory', purchaseCost: '5.00', trackingMode: null }] },
    'GET /api/purchase-orders': [{ id: 'po-1', poNumber: 7, refNumber: null, vendorId: 'v-1', status: 'partial' }],
    'GET /api/purchase-orders/po-1': {
      id: 'po-1',
      poNumber: 7,
      refNumber: null,
      vendorId: 'v-1',
      status: 'partial',
      lines: [
        { id: 'pol-1', itemId: 'it-1', description: 'Widget', quantity: '10', rate: '5.00', quantityBilled: '4' },
        { id: 'pol-2', itemId: null, description: 'Freight', quantity: '1', rate: '20.00', quantityBilled: '0' },
      ],
    },
    'GET /api/inventory-sites': [],
    'GET /api/inventory-sites/bins': [],
    'POST /api/item-receipts': (call: FetchCall) => {
      const b = call.body as Record<string, unknown>;
      const r = { id: 'ir-1', vendorId: b.vendorId, purchaseOrderId: b.purchaseOrderId, date: `${b.date}T00:00:00.000Z`, reference: b.reference ?? null, status: 'open', total: '25.00', memo: null, convertedBillId: null };
      receipts.push(r);
      return r;
    },
  });
  await mount(
    <>
      <Toaster />
      <ItemReceiptsPage />
    </>,
  );
  await until(() => textOf().includes('No item receipts yet'), 'the empty list');
  await click(button(/Receive Items/), 'Receive Items');
  const box = await until(() => dialogTitled('Receive Items'), 'the Receive Items form');
  await until(() => $('#ir-vendor option[value="v-1"]', box), 'the vendor list');
  await setValue($<HTMLSelectElement>('#ir-vendor', box), 'v-1', 'the vendor');
  await until(() => $('#ir-po option[value="po-1"]', box), "the vendor's open purchase order");
  await setValue($<HTMLSelectElement>('#ir-po', box), 'po-1', 'the purchase order');
  // Only the item line, with what is still to come: 10 ordered, 4 already billed.
  const qty = await until(() => $<HTMLInputElement>('[data-grid-row] input[placeholder="1"]', box), 'the line from the purchase order');
  equal($$('[data-grid-row]', box).length, 1, 'one line: the item, not the freight');
  equal(qty.value, '6', 'the quantity still to receive');
  equal($<HTMLInputElement>('[data-grid-row] input[placeholder="0.00"]', box)?.value, '5.00', 'at the PO price');
  await setValue(qty, '5', 'a partial receipt');
  await setValue($<HTMLInputElement>('#ir-ref', box), 'PS-77', 'the packing slip');
  check(textOf(box).includes('$25.00'), 'the receipt total');
  await click(button('Receive Items', box), 'Receive Items (save)');
  const sent = await until(() => calls.find((c) => c.method === 'POST' && c.path === '/api/item-receipts')?.body as Record<string, unknown> | undefined, 'the receipt is sent');
  equal(sent.vendorId, 'v-1', 'for the vendor');
  equal(sent.purchaseOrderId, 'po-1', 'against the purchase order');
  equal(sent.reference, 'PS-77', 'with the packing slip');
  const lines = sent.lines as Array<Record<string, unknown>>;
  equal(lines.length, 1, 'one line');
  equal(lines[0].itemId, 'it-1', 'the item');
  equal(lines[0].quantity, '5', 'the quantity received');
  equal(lines[0].unitCost, '5.00', 'the cost');
  await until(() => textOf().includes('Item receipt recorded — stock received.'), 'the receipt is recorded');
  await until(() => !dialogTitled('Receive Items'), 'the form closes');
  await until(() => $$('table tbody tr').some((r) => textOf(r).includes('Widget Supply') && textOf(r).includes('Awaiting Bill')), 'the receipt waits for its bill');
  await unmount();
});

// ---------------------------------------------------------------------------
// Enter Bill for Received Items
// ---------------------------------------------------------------------------

domTest('Enter Bill for Received Items: a received line is billed with the preview total', async () => {
  const line = {
    receiptId: 'ir-1',
    receiptDate: '2026-11-15T00:00:00.000Z',
    reference: 'PS-77',
    purchaseOrderId: null,
    poNumber: null,
    poRef: null,
    lineId: 'irl-1',
    itemId: 'it-1',
    itemName: 'Widget',
    itemType: 'inventory',
    description: 'Widget',
    quantityReceived: '10',
    quantityBilled: '0',
    quantityOpen: '10',
    receiptUnitCost: '5.00',
    poUnitCost: null,
    poQuantityOrdered: null,
  };
  let billed = false;
  const calls = stubFetch({
    'GET /api/vendors': [{ id: 'v-1', displayName: 'Widget Supply' }],
    'GET /api/receiving/open-lines': () => ({ lines: billed ? [] : [line] }),
    'POST /api/receiving/bill': (call: FetchCall) => {
      const b = call.body as { preview?: boolean; lines: Array<{ quantity: string; unitCost: string }> };
      const total = (Number(b.lines[0]?.quantity ?? 0) * Number(b.lines[0]?.unitCost ?? 0)).toFixed(2);
      if (b.preview) {
        return {
          lines: [{ receiptLineId: 'irl-1', quantityRemaining: '0', quantityWrittenOff: '0', accrualAmount: '50.00', billAmount: total, priceVariance: (Number(total) - 50).toFixed(2), poPriceVariance: null, writeOffVariance: '0', varianceMode: 'inventory', inventoryVariance: '0', expensedVariance: '0' }],
          billTotal: total,
          accrualRelieved: '50.00',
          totalVariance: (Number(total) - 50).toFixed(2),
          postingLines: [{ accountId: 'ap', accountName: 'Accounts Payable', debit: null, credit: total, memo: '' }],
        };
      }
      billed = true;
      return { total };
    },
  });
  await mount(
    <>
      <Toaster />
      <ReceiveBillPage />
    </>,
  );
  await until(() => $('#rb-vendor option[value="v-1"]'), 'the vendor list');
  await setValue($<HTMLSelectElement>('#rb-vendor'), 'v-1', 'the vendor');
  await click(await until(() => $('[aria-label="Bill Widget"]'), 'the received line'), 'Bill Widget');
  await setValue($<HTMLInputElement>('[aria-label="Bill unit cost for Widget"]'), '5.50', 'the bill cost');
  await setValue($<HTMLInputElement>('#rb-num'), 'INV-889', 'the vendor bill number');
  await until(() => textOf().includes('Bill total (owed to vendor)') && textOf().includes('$55.00'), 'the preview of the bill');
  check(textOf().includes('Price +$5.00 to item cost'), 'the price variance is shown on the line');
  await click(button('Save bill'), 'Save bill');
  const saved = await until(() => posts(calls, '/api/receiving/bill').find((b) => !b.preview), 'the bill is saved');
  equal(saved.vendorId, 'v-1', 'for the vendor');
  equal(saved.billNumber, 'INV-889', 'with the bill number');
  const lines = saved.lines as Array<{ receiptLineId: string; quantity: string; unitCost: string }>;
  equal(lines.length, 1, 'one line');
  equal(lines[0].receiptLineId, 'irl-1', 'the received line');
  equal(lines[0].quantity, '10', 'everything received');
  equal(lines[0].unitCost, '5.50', 'at the bill cost');
  await until(() => textOf().includes('Bill saved for $55.00.'), 'the bill is saved');
  await until(() => textOf().includes('Nothing waiting for a bill'), 'nothing is left to bill');
  await unmount();
});

// ---------------------------------------------------------------------------
// Expense Reports
// ---------------------------------------------------------------------------

domTest('Expense Reports: a report is created, submitted and reimbursed after its question', async () => {
  const reports: Array<Record<string, unknown>> = [];
  const calls = stubFetch({
    'GET /api/expense-reports': () => reports,
    'GET /api/employees': [{ id: 'emp-1', firstName: 'Pat', lastName: 'Lee', isActive: true }],
    'GET /api/accounts': [
      { id: 'travel', code: '6400', name: 'Travel', type: 'expense' },
      { id: 'bank', code: '1000', name: 'Checking', type: 'asset' },
    ],
    'POST /api/expense-reports': (call: FetchCall) => {
      const b = call.body as { employeeId: string; title?: string; lines: Array<{ amount: string }> };
      const r = { id: 'er-1', employeeId: b.employeeId, title: b.title ?? null, status: 'draft', total: b.lines.reduce((s, l) => s + Number(l.amount), 0).toFixed(2), submittedAt: null, postedEntryId: null, createdAt: '2026-12-01T00:00:00.000Z' };
      reports.push(r);
      return r;
    },
    'POST /api/expense-reports/er-1': (call: FetchCall) => {
      const action = (call.body as { action: string }).action;
      reports[0].status = action === 'submit' ? 'submitted' : 'reimbursed';
      return reports[0];
    },
  });
  await mount(
    <>
      <Toaster />
      <ExpenseReportsPage />
    </>,
  );
  await until(() => textOf().includes('No expense reports yet'), 'the empty list');
  await click(button('New Report'), 'New Report');
  const box = await until(() => dialogTitled('New Expense Report'), 'the new report form');
  await until(() => $('#nr-employee option[value="emp-1"]', box), 'the employee list');
  await setValue($<HTMLSelectElement>('#nr-employee', box), 'emp-1', 'the employee');
  await setValue($<HTMLInputElement>('#nr-title', box), 'Denver trip', 'the title');
  await setValue($<HTMLSelectElement>('#nr-acc-0', box), 'travel', 'the line account');
  await setValue($<HTMLInputElement>('#nr-desc-0', box), 'Hotel', 'the line description');
  await setValue($<HTMLInputElement>('#nr-amt-0', box), '240.50', 'the line amount');
  check(textOf(box).includes('Total: $240.50'), 'the total of the lines');
  await click(button('Create Report', box), 'Create Report');
  const created = await until(() => posts(calls, '/api/expense-reports')[0], 'the report is created');
  equal(created.employeeId, 'emp-1', 'for the employee');
  equal(created.title, 'Denver trip', 'with its title');
  const lines = created.lines as Array<Record<string, unknown>>;
  equal(lines[0].accountId, 'travel', 'line account');
  equal(lines[0].amount, '240.50', 'line amount');
  await until(() => !dialogTitled('New Expense Report'), 'the form closes');

  const row = () => $$('table tbody tr').find((r) => textOf(r).includes('Denver trip')) ?? null;
  await until(() => row() && textOf(row()).includes('Pat Lee') && textOf(row()).includes('Draft'), 'the draft report in the list');
  await click(button(/Submit/, row()!), 'Submit');
  await until(() => posts(calls, '/api/expense-reports/er-1').some((b) => b.action === 'submit'), 'the report is submitted');
  await until(() => row() && textOf(row()).includes('Submitted'), 'the report shows as submitted');

  await click(button(/Reimburse/, row()!), 'Reimburse');
  const asked = await until(() => dialogTitled('Reimburse report?'), 'the Reimburse question');
  check(textOf(asked).includes('Reimburse Pat Lee for $240.50?'), `it names the employee and the amount (got "${textOf(asked)}")`);
  equal(posts(calls, '/api/expense-reports/er-1').filter((b) => b.action === 'reimburse').length, 0, 'nothing is posted before the answer');
  await click(button('Reimburse', asked), 'confirm Reimburse');
  await until(() => posts(calls, '/api/expense-reports/er-1').some((b) => b.action === 'reimburse'), 'the report is reimbursed');
  await until(() => row() && textOf(row()).includes('Reimbursed'), 'the report shows as reimbursed');
  await unmount();
});

runDomTests();
