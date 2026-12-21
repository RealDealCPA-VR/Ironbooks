// Gap audit batch B057 (F35-01), driven in a browser window (test/gapfixB057.dom.test.ts):
// Preferences > Accounting "Warn me when a transaction has no class" only worked on bills,
// checks / expenses, invoices and journal entries. Sales receipts, credit memos, estimates, vendor
// credits and purchase orders saved with no class and no warning. Each of those forms now asks
// first (lib/formPrefs.ts confirmClassAssigned): Cancel keeps the form open and sends nothing, OK
// saves anyway, and a transaction that has its class saves without a question.
import * as React from 'react';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import CreditMemosPage from '@/app/credit-memos/page';
import EstimatesPage from '@/app/estimates/page';
import VendorCreditsPage from '@/app/vendor-credits/page';
import PurchaseOrdersPage from '@/app/purchase-orders/page';
import { Toaster } from '@/components/ui';
import { refreshPreferences } from '@/lib/usePreferences';
import { $, button, check, click, domTest, equal, mount, runDomTests, settle, stubFetch, textOf, unmount, until, type FetchCall } from './kit';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const CUST = id(1);
const ITEM = id(2);
const CLASS_A = id(3);
const VENDOR = id(4);
const EXPENSE = id(5);
const SR = id(10);
const CM = id(11);
const EST = id(12);
const VC = id(13);
const PO = id(14);

/** Class tracking on, with "Warn me when a transaction has no class". */
const PREFS = { company: { classTrackingEnabled: true, warnUnassignedClass: true }, my: {} };
const customers = [{ id: CUST, displayName: 'Acme', isActive: true }];
const vendors = [{ id: VENDOR, displayName: 'Supplier' }];
const items = [{ id: ITEM, name: 'Consulting', type: 'service', salesPrice: '100', taxable: false, isActive: true }];
const classes = [{ id: CLASS_A, name: 'East', isActive: true }];
const accounts = [{ id: EXPENSE, code: '6000', name: 'Supplies', type: 'expense', subtype: 'operating_expenses' }];

const saves = (calls: FetchCall[], path: string) => calls.filter((c) => (c.method === 'PATCH' || c.method === 'POST') && c.path === path);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
/** The open form shows a field holding `value` (its saved line has loaded). */
const formShows = (value: string) => Array.from(dialog()?.querySelectorAll('input') ?? []).some((i) => i.value === value);

async function setField(el: Element | null, value: string, what: string) {
  check(el, `missing ${what}`);
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  await settle();
}

/** Answer window.confirm with `answer.value` (recording each question) until `restore` runs. */
function answerConfirm(): { asked: string[]; answer: { value: boolean }; restore: () => void } {
  const real = window.confirm;
  const asked: string[] = [];
  const answer = { value: false };
  window.confirm = (message?: string) => {
    asked.push(String(message ?? ''));
    return answer.value;
  };
  return { asked, answer, restore: () => (window.confirm = real) };
}

/**
 * Save & Close with no class: the form asks; Cancel sends nothing and keeps the form open; OK
 * saves. `expect` is a piece of the question.
 */
async function cancelThenSaveAnyway(calls: FetchCall[], path: string, expect: string) {
  const c = answerConfirm();
  try {
    await click(button('Save & Close', dialog() ?? document), 'Save & Close');
    await until(() => c.asked.length === 1, 'saving with no class asks first');
    check(c.asked[0].includes(expect), `the question says what has no class (got "${c.asked[0]}")`);
    check(c.asked[0].includes('Save anyway?'), 'the question offers to save anyway');
    await settle(150);
    equal(saves(calls, path).length, 0, 'Cancel sends nothing');
    check(dialog(), 'Cancel keeps the form open');

    c.answer.value = true;
    await click(button('Save & Close', dialog() ?? document), 'Save & Close again');
    await until(() => saves(calls, path).length === 1, 'OK saves anyway');
    equal(c.asked.length, 2, 'asked once for each save');
  } finally {
    c.restore();
  }
}

async function open(page: React.ReactNode) {
  await mount(
    <>
      {page}
      <Toaster />
    </>,
  );
  // The preferences are kept for the page load: read this test's answer.
  await refreshPreferences();
}

domTest('Sales receipt: no class asks first; with the receipt class it saves without asking', async () => {
  const receipt = {
    id: SR,
    receiptNumber: 9,
    refNumber: 'SR-9',
    customerId: CUST,
    date: '2026-11-14T00:00:00.000Z',
    paymentMethod: 'cash',
    depositAccountId: null,
    reference: null,
    taxRateId: null,
    classId: null,
    memo: null,
    subtotal: '100.00',
    taxAmount: '0.00',
    total: '100.00',
    status: 'paid',
  };
  const calls = stubFetch({
    'GET /api/sales-receipts': [receipt],
    [`GET /api/sales-receipts/${SR}`]: { ...receipt, lines: [{ itemId: ITEM, description: 'Consulting', quantity: '1', rate: '100', taxable: false }] },
    [`PATCH /api/sales-receipts/${SR}`]: receipt,
    'GET /api/customers': customers,
    'GET /api/items': { items },
    'GET /api/accounts': [],
    'GET /api/tax-rates': [],
    'GET /api/classes': classes,
    'GET /api/preferences': PREFS,
  });
  await open(<SalesReceiptsPage />);
  const path = `/api/sales-receipts/${SR}`;

  // Cancel, then pick the receipt's class: it saves with no second question.
  const c = answerConfirm();
  try {
    await click(await until(() => $('[aria-label="Edit sales receipt"]'), 'the row Edit button'), 'Edit sales receipt');
    await until(() => textOf().includes('Edit Sales Receipt #SR-9'), 'the receipt opens');
    await settle(150);
    await click(button('Save & Close', dialog() ?? document), 'Save & Close');
    await until(() => c.asked.length === 1, 'saving with no class asks first');
    check(c.asked[0].includes('This transaction has no class'), `the question (got "${c.asked[0]}")`);
    await settle(150);
    equal(saves(calls, path).length, 0, 'Cancel sends nothing');

    await setField(await until(() => $('#sr-class'), 'the Class field'), CLASS_A, 'the class');
    await click(button('Save & Close', dialog() ?? document), 'Save & Close with a class');
    const sent = await until(() => saves(calls, path)[0], 'the receipt saves');
    equal((sent.body as Record<string, unknown>).classId, CLASS_A, 'the class is sent');
    equal(c.asked.length, 1, 'no question once the receipt has a class');
  } finally {
    c.restore();
  }

  // And with no class, OK saves anyway.
  await unmount();
  const again = stubFetch({
    'GET /api/sales-receipts': [receipt],
    [`GET /api/sales-receipts/${SR}`]: { ...receipt, lines: [{ itemId: ITEM, description: 'Consulting', quantity: '1', rate: '100', taxable: false }] },
    [`PATCH /api/sales-receipts/${SR}`]: receipt,
    'GET /api/customers': customers,
    'GET /api/items': { items },
    'GET /api/accounts': [],
    'GET /api/tax-rates': [],
    'GET /api/classes': classes,
    'GET /api/preferences': PREFS,
  });
  await open(<SalesReceiptsPage />);
  await click(await until(() => $('[aria-label="Edit sales receipt"]'), 'the row Edit button'), 'Edit sales receipt');
  await until(() => textOf().includes('Edit Sales Receipt #SR-9'), 'the receipt opens');
  await settle(150);
  await cancelThenSaveAnyway(again, path, 'This transaction has no class');
  await unmount();
});

domTest('Credit memo: no memo class and no line class asks first, naming the memo', async () => {
  const memo = {
    id: CM,
    memoNumber: 5,
    refNumber: 'CM-5',
    customerId: CUST,
    date: '2026-11-14T00:00:00.000Z',
    subtotal: '100.00',
    taxAmount: '0.00',
    total: '100.00',
    unapplied: '100.00',
    status: 'open',
    memo: null,
  };
  const calls = stubFetch({
    'GET /api/credit-memos': [memo],
    [`GET /api/credit-memos/${CM}`]: {
      ...memo,
      taxRateId: null,
      classId: null,
      jobId: null,
      lines: [{ itemId: ITEM, description: 'Consulting', quantity: '1', rate: '100', taxable: false, classId: null, jobId: null, restock: false }],
      applications: [],
    },
    [`PATCH /api/credit-memos/${CM}`]: memo,
    'GET /api/customers': customers,
    'GET /api/accounts': [],
    'GET /api/items': { items },
    'GET /api/tax-rates': [],
    'GET /api/classes': classes,
    'GET /api/jobs': [],
    'GET /api/preferences': PREFS,
  });
  await open(<CreditMemosPage />);
  await click(await until(() => $('[aria-label="Edit credit memo"]'), 'the row Edit button'), 'Edit credit memo');
  await until(() => textOf().includes('Edit Credit Memo #CM-5'), 'the memo opens');
  await settle(150);
  // The form has no line Class column, so the question is about the memo, not its lines.
  await cancelThenSaveAnyway(calls, `/api/credit-memos/${CM}`, 'This transaction has no class');
  await unmount();
});

domTest('Estimate: a line with no class asks first', async () => {
  const estimate = {
    id: EST,
    estimateNumber: 1001,
    refNumber: '1001',
    customerId: CUST,
    date: '2026-03-01T00:00:00.000Z',
    expirationDate: null,
    taxRateId: null,
    memo: null,
    subtotal: '100.00',
    taxAmount: '0.00',
    total: '100.00',
    amountInvoiced: '0.00',
    status: 'pending',
    convertedInvoiceId: null,
    customerMessageId: null,
  };
  const calls = stubFetch({
    'GET /api/estimates': [estimate],
    [`GET /api/estimates/${EST}`]: {
      ...estimate,
      lines: [{ id: id(100), itemId: null, description: 'Design', quantity: '1', rate: '100', amount: '100.00', taxable: false, classId: null, salesTaxCodeId: null }],
    },
    [`PATCH /api/estimates/${EST}`]: estimate,
    'GET /api/customers': customers,
    'GET /api/classes': classes,
    'GET /api/preferences': PREFS,
  });
  await open(<EstimatesPage />);
  await click(await until(() => button('Edit estimate'), 'the row Edit button'), 'Edit estimate');
  await until(() => textOf().includes('Edit Estimate #'), 'the estimate form opens');
  await settle(150);
  await cancelThenSaveAnyway(calls, `/api/estimates/${EST}`, 'One line has no class');
  await unmount();
});

domTest('Vendor credit: a line with no class asks first', async () => {
  const credit = {
    id: VC,
    vendorId: VENDOR,
    date: '2026-11-14T00:00:00.000Z',
    status: 'open',
    total: '40.00',
    unapplied: '40.00',
    refundedAmount: '0.00',
    memo: null,
    refNumber: 'VC-1',
    currency: null,
    exchangeRate: null,
  };
  const calls = stubFetch({
    'GET /api/vendor-credits': [credit],
    [`GET /api/vendor-credits/${VC}`]: {
      ...credit,
      lines: [
        { accountId: EXPENSE, itemId: null, quantity: null, unitCost: null, description: 'Paper', amount: '40.00', classId: null, customerId: null, jobId: null },
      ],
      applications: [],
    },
    [`PATCH /api/vendor-credits/${VC}`]: credit,
    'GET /api/vendors': vendors,
    'GET /api/accounts': accounts,
    'GET /api/bills': [],
    'GET /api/items': { items: [] },
    'GET /api/classes': classes,
    'GET /api/customers': [],
    'GET /api/jobs': [],
    'GET /api/preferences': PREFS,
  });
  await open(<VendorCreditsPage />);
  await click(await until(() => button('Edit'), 'the row Edit button'), 'Edit');
  await until(() => formShows('Paper'), 'the credit opens with its line');
  await settle(150);
  await cancelThenSaveAnyway(calls, `/api/vendor-credits/${VC}`, 'One line has no class');
  await unmount();
});

domTest('Purchase order: a line with no class asks first', async () => {
  const po = {
    id: PO,
    poNumber: 3,
    refNumber: 'PO-3',
    vendorId: VENDOR,
    date: '2026-03-03T00:00:00.000Z',
    expectedDate: null,
    total: '40.00',
    status: 'open',
    convertedBillId: null,
    memo: null,
  };
  const calls = stubFetch({
    'GET /api/purchase-orders': [po],
    [`GET /api/purchase-orders/${PO}`]: {
      ...po,
      shipTo: null,
      shipToCustomerId: null,
      lines: [
        { id: id(200), itemId: null, accountId: EXPENSE, description: 'Paper', quantity: '4', rate: '10', amount: '40.00', quantityBilled: '0', lineOrder: 0, customerId: null, jobId: null, classId: null },
      ],
    },
    [`PATCH /api/purchase-orders/${PO}`]: po,
    'GET /api/vendors': vendors,
    'GET /api/accounts': accounts,
    'GET /api/items': { items: [] },
    'GET /api/customers': [],
    'GET /api/jobs': [],
    'GET /api/classes': classes,
    'GET /api/preferences': PREFS,
  });
  await open(<PurchaseOrdersPage />);
  await until(() => textOf().includes('PO-3'), 'the PO is listed');
  await click(await until(() => button('Edit'), 'the row Edit button'), 'Edit');
  await until(() => formShows('Paper'), 'the PO opens with its line');
  await settle(200);
  await cancelThenSaveAnyway(calls, `/api/purchase-orders/${PO}`, 'One line has no class');
  await unmount();
});

void runDomTests();
