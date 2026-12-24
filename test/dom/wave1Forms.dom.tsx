// Wave 1 browser DOM tests:
//  - B1-1: Invoices, Sales Receipts, and Credit Memos round-trip line accountId on edit
//          and clear it when the user changes the line's itemId.
//  - S2-1: Budgets grid remounts uncontrolled cells after "Adjust amounts" / "Create from actuals"
//          so the new amounts appear immediately and blurring a cell never writes the old value back.
import * as React from 'react';
import InvoicesPage from '@/app/invoices/page';
import SalesReceiptsPage from '@/app/sales-receipts/page';
import CreditMemosPage from '@/app/credit-memos/page';
import BudgetsPage from '@/app/budgets/page';
import { $, $$, button, check, click, domTest, equal, focus, mount, runDomTests, settle, stubFetch, textOf, until, unmount, type FetchCall } from './kit';

const customers = [{ id: 'c1', displayName: 'Acme Corp', isActive: true, taxable: false }];
const items = [
  { id: 'it1', name: 'Consulting', type: 'service', description: 'Consulting', salesPrice: '150.00', taxable: false, isActive: true, quantityOnHand: null, unitOfMeasure: null },
];
const accounts = [
  { id: 'a-bank', code: '1000', name: 'Checking', type: 'asset', subtype: 'checking', isActive: true },
  { id: 'a-uf', code: '1050', name: 'Undeposited Funds', type: 'asset', subtype: 'undeposited_funds', isActive: true },
  { id: 'a-rev', code: '4000', name: 'Sales Income', type: 'revenue', subtype: 'sales', isActive: true },
];

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

const patches = (calls: FetchCall[]) => calls.filter((c) => c.method === 'PATCH' && !c.path.startsWith('/api/undo'));

// ---------------------------------------------------------------------------
// B1-1: Invoices form round-trips accountId and clears it when item changes
// ---------------------------------------------------------------------------

domTest('B1-1: Invoice edit round-trips line accountId and clears it when item changes', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const invSummary = {
    id: 'inv1',
    invoiceNumber: 1001,
    refNumber: '1001',
    customerId: 'c1',
    date: `${today}T00:00:00.000Z`,
    dueDate: `${today}T00:00:00.000Z`,
    total: '500.00',
    balanceDue: '500.00',
    status: 'open',
  };
  const invDetail = {
    ...invSummary,
    taxRateId: null,
    classId: null,
    discount: '0.00',
    discountType: 'amount',
    currency: null,
    exchangeRate: null,
    memo: 'Retainage release',
    customFields: null,
    lines: [
      {
        id: 'il1',
        itemId: null,
        accountId: 'acct-retainage',
        description: 'Release retainage',
        quantity: '1.0000',
        rate: '500.0000',
        taxable: false,
        jobId: null,
        itemName: null,
        itemType: null,
        unitOfMeasure: null,
      },
    ],
  };

  const calls = stubFetch({
    'GET /api/invoices': [invSummary],
    'GET /api/invoices/inv1': invDetail,
    'GET /api/customers': customers,
    'GET /api/email/status': { configured: false },
    'GET /api/items': { items },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/sales-reps': [],
    'GET /api/invoices/custom-fields': { fields: [] },
    'GET /api/preferences': { company: { salesTaxEnabled: false }, my: {} },
    'GET /api/customer-messages': [],
    'GET /api/sales-tax-codes': [],
    'GET /api/terms': [],
    'GET /api/form-templates': [],
    'PATCH /api/invoices/inv1': invSummary,
  });

  await mount(<InvoicesPage />);
  await until(() => textOf().includes('1001'), 'invoice listed');

  // 1) Open edit, change memo only, Save -> PATCH must send accountId: 'acct-retainage'.
  await click(await until(() => button(/Edit/i), 'Edit invoice button'), 'Edit invoice');
  await until(() => textOf().includes('Edit Invoice #1001'), 'Edit modal opens');
  await settle(150);

  await click(await until(() => button(/Save & Close/i, $('[role="dialog"]')!), 'Save & Close'), 'Save & Close');
  await until(() => patches(calls).length === 1, 'PATCH sent on memo-only save');
  const firstBody = patches(calls)[0].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(firstBody.lines[0].accountId, 'acct-retainage', 'B1-1: invoice PATCH keeps line accountId');

  await until(() => !$('[role="dialog"]'), 'modal closes');

  // 2) Open edit again, pick an Item on that line, Save -> PATCH must clear/omit accountId.
  await click(await until(() => button(/Edit/i), 'Edit invoice button 2'), 'Edit invoice 2');
  await until(() => textOf().includes('Edit Invoice #1001'), 'Edit modal opens 2');
  await settle(150);

  const dialog = $('[role="dialog"]')!;
  const itemInput = $$<HTMLInputElement>('input[list]', dialog)[0];
  check(itemInput, 'item input found');
  setInputValue(itemInput, 'Consulting');
  await settle(100);

  await click(button(/Save & Close/i, dialog), 'Save & Close 2');
  await until(() => patches(calls).length === 2, 'second PATCH sent');
  const secondBody = patches(calls)[1].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(secondBody.lines[0].itemId, 'it1', 'item changed to Consulting');
  equal(secondBody.lines[0].accountId ?? null, null, 'B1-1: invoice PATCH clears accountId when item changes');
  await unmount();
});

// ---------------------------------------------------------------------------
// B1-1: Sales Receipts form round-trips accountId and clears it on item change
// ---------------------------------------------------------------------------

domTest('B1-1: Sales Receipt edit round-trips line accountId and clears it when item changes', async () => {
  const srSummary = {
    id: 'sr1',
    receiptNumber: 2001,
    refNumber: '2001',
    customerId: 'c1',
    customerName: 'Acme Corp',
    date: '2026-03-02T00:00:00.000Z',
    method: 'cash',
    reference: null,
    subtotal: '250.00',
    taxAmount: '0.00',
    total: '250.00',
    status: 'paid',
  };
  const srDetail = {
    ...srSummary,
    depositAccountId: 'a-bank',
    taxRateId: null,
    memo: 'Counter fee',
    lines: [
      {
        itemId: null,
        accountId: 'acct-custom-fee',
        description: 'Custom fee',
        quantity: '1.0000',
        rate: '250.0000',
        taxable: false,
      },
    ],
  };

  const calls = stubFetch({
    'GET /api/sales-receipts': [srSummary],
    'GET /api/sales-receipts/sr1': srDetail,
    'GET /api/customers': customers,
    'GET /api/items': { items },
    'GET /api/accounts': accounts,
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/payment-methods': [],
    'GET /api/customer-messages': [],
    'GET /api/sales-tax-codes': [],
    'GET /api/preferences': { company: { salesTaxEnabled: false }, my: {} },
    'PATCH /api/sales-receipts/sr1': srSummary,
  });

  await mount(<SalesReceiptsPage />);
  await until(() => textOf().includes('2001'), 'sales receipt listed');

  // 1) Save unchanged -> PATCH carries accountId: 'acct-custom-fee'.
  await click(await until(() => button('Edit sales receipt'), 'Edit sales receipt'), 'Edit sales receipt');
  await until(() => textOf().includes('Edit Sales Receipt #2001'), 'SR edit modal opens');
  await settle(150);

  await click(button(/Save & Close/i, $('[role="dialog"]')!), 'Save & Close SR');
  await until(() => patches(calls).length === 1, 'SR PATCH 1 sent');
  const body1 = patches(calls)[0].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(body1.lines[0].accountId, 'acct-custom-fee', 'B1-1: sales receipt PATCH keeps line accountId');

  await until(() => !$('[role="dialog"]'), 'SR modal closes');

  // 2) Change itemId -> PATCH clears accountId.
  await click(await until(() => button('Edit sales receipt'), 'Edit sales receipt 2'), 'Edit sales receipt 2');
  await until(() => textOf().includes('Edit Sales Receipt #2001'), 'SR edit modal opens 2');
  await settle(150);

  const dialog = $('[role="dialog"]')!;
  const itemSelect = $<HTMLSelectElement>('select[aria-label="Item"]', dialog)!;
  check(itemSelect, 'SR item select found');
  setInputValue(itemSelect, 'it1');
  await settle(100);

  await click(button(/Save & Close/i, dialog), 'Save & Close SR 2');
  await until(() => patches(calls).length === 2, 'SR PATCH 2 sent');
  const body2 = patches(calls)[1].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(body2.lines[0].itemId, 'it1', 'SR item changed');
  equal(body2.lines[0].accountId ?? null, null, 'B1-1: sales receipt PATCH clears accountId when item changes');
  await unmount();
});

// ---------------------------------------------------------------------------
// B1-1: Credit Memos form round-trips accountId (Bad Debt) and clears on item change
// ---------------------------------------------------------------------------

domTest('B1-1: Credit Memo edit round-trips Bad Debt accountId and clears it when item changes', async () => {
  const cmSummary = {
    id: 'cm1',
    memoNumber: 3001,
    refNumber: '3001',
    customerId: 'c1',
    date: '2026-03-03T00:00:00.000Z',
    status: 'open',
    total: '500.00',
    unapplied: '500.00',
    refundedAmount: '0.00',
    memo: 'Write off',
  };
  const cmDetail = {
    ...cmSummary,
    taxRateId: null,
    classId: null,
    jobId: null,
    applications: [],
    lines: [
      {
        itemId: null,
        accountId: 'acct-bad-debt',
        description: 'Bad debt write-off',
        quantity: '1.0000',
        rate: '500.0000',
        taxable: false,
        restock: false,
      },
    ],
  };

  const calls = stubFetch({
    'GET /api/credit-memos': [cmSummary],
    'GET /api/credit-memos/cm1': cmDetail,
    'GET /api/customers': customers,
    'GET /api/invoices': [],
    'GET /api/accounts': accounts,
    'GET /api/items': { items },
    'GET /api/tax-rates': [],
    'GET /api/classes': [],
    'GET /api/jobs': [],
    'GET /api/customer-messages': [],
    'GET /api/sales-tax-codes': [],
    'GET /api/preferences': { company: { salesTaxEnabled: false }, my: {} },
    'PATCH /api/credit-memos/cm1': cmSummary,
  });

  await mount(<CreditMemosPage />);
  await until(() => textOf().includes('3001'), 'credit memo listed');

  // 1) Save unchanged -> PATCH carries accountId: 'acct-bad-debt'.
  await click(await until(() => button('Edit credit memo'), 'Edit credit memo'), 'Edit credit memo');
  await until(() => textOf().includes('Edit Credit Memo #3001'), 'CM edit modal opens');
  await settle(150);

  await click(button(/Save & Close/i, $('[role="dialog"]')!), 'Save & Close CM');
  await until(() => patches(calls).length === 1, 'CM PATCH 1 sent');
  const body1 = patches(calls)[0].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(body1.lines[0].accountId, 'acct-bad-debt', 'B1-1: credit memo PATCH keeps Bad Debt accountId');

  await until(() => !$('[role="dialog"]'), 'CM modal closes');

  // 2) Pick an item -> PATCH clears accountId.
  await click(await until(() => button('Edit credit memo'), 'Edit credit memo 2'), 'Edit credit memo 2');
  await until(() => textOf().includes('Edit Credit Memo #3001'), 'CM edit modal opens 2');
  await settle(150);

  const dialog = $('[role="dialog"]')!;
  const itemSelect = $<HTMLSelectElement>('select[aria-label="Line 1 item"]', dialog)!;
  check(itemSelect, 'CM item select found');
  setInputValue(itemSelect, 'it1');
  await settle(100);

  await click(button(/Save & Close/i, dialog), 'Save & Close CM 2');
  await until(() => patches(calls).length === 2, 'CM PATCH 2 sent');
  const body2 = patches(calls)[1].body as { lines: Array<{ accountId?: string | null; itemId?: string | null }> };
  equal(body2.lines[0].itemId, 'it1', 'CM item changed');
  equal(body2.lines[0].accountId ?? null, null, 'B1-1: credit memo PATCH clears accountId when item changes');
  await unmount();
});

// ---------------------------------------------------------------------------
// S2-1: Budgets grid remounts after Adjust amounts so cells show new values
//       and blur never writes the stale pre-tool value back.
// ---------------------------------------------------------------------------

domTest('S2-1: Budgets grid updates displayed cell values after Adjust amounts and blur does not overwrite', async () => {
  let janAmount = '1000.00';
  const budgetSummary = {
    id: 'b1',
    name: 'FY2026 Budget',
    fiscalYear: 2026,
    kind: 'profit_loss',
    isForecast: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const budgetDetail = () => ({
    ...budgetSummary,
    lines: [
      { id: 'bl1', budgetId: 'b1', accountId: 'a-rev', customerId: null, classId: null, month: 1, amount: janAmount },
    ],
  });

  const calls = stubFetch({
    'GET /api/budgets': [budgetSummary],
    'GET /api/budgets/b1': () => budgetDetail(),
    'GET /api/accounts': accounts,
    'GET /api/reports/filter-options': { customers: [], classes: [] },
    'GET /api/preferences': { company: { fiscalYearEnd: '12-31' }, my: {} },
    'POST /api/budgets/b1/adjust': () => {
      janAmount = '1100.00';
      return { lines: 1 };
    },
    'POST /api/budgets/b1/fill-from-actuals': () => {
      janAmount = '2500.00';
      return { lines: 1, fiscalYear: 2025 };
    },
    'PATCH /api/budgets/b1': () => ({ ok: true }),
  });

  await mount(<BudgetsPage />);
  await click(await until(() => button(/FY2026 Budget/), 'select FY2026 Budget'), 'select budget');

  const janInput = () => $<HTMLInputElement>('input[aria-label="Sales Income Jan"]');
  await until(() => janInput()?.value === '1000.00', 'initial Jan value is 1000.00');

  // Run Adjust amounts (+10%).
  await click(button(/Adjust amounts/i), 'Adjust amounts');
  await until(() => textOf().includes('Change by (%)'), 'Adjust dialog opens');
  const pctInput = $<HTMLInputElement>('#bt-pct')!;
  setInputValue(pctInput, '10');
  await settle(50);
  await click(button(/^Adjust$/, $('[role="dialog"]')!), 'Submit Adjust');

  // Grid cell MUST immediately show the new value 1100.00 (not stale 1000.00)!
  await until(() => janInput()?.value === '1100.00', 'S2-1: Jan cell displays 1100.00 after Adjust amounts');

  // Focusing and blurring the cell must NOT write 1000.00 back (zero PATCHes).
  await focus(janInput(), 'Jan cell');
  janInput()!.blur();
  await settle(150);
  equal(patches(calls).length, 0, 'S2-1: blur after Adjust amounts must not PATCH stale value back');

  // Also test Create from actuals (reloads to 2500.00).
  await click(button(/Create from actuals/i), 'Create from actuals');
  await until(() => textOf().includes('Actuals of fiscal year'), 'Fill dialog opens');
  await click(button(/Fill amounts/i, $('[role="dialog"]')!), 'Submit Fill amounts');
  await until(() => janInput()?.value === '2500.00', 'S2-1: Jan cell displays 2500.00 after Create from actuals');

  await focus(janInput(), 'Jan cell 2');
  janInput()!.blur();
  await settle(150);
  equal(patches(calls).length, 0, 'S2-1: blur after Create from actuals must not PATCH stale value back');
  await unmount();
});

runDomTests();
