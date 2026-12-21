// Gap audit F49-09 and F49-04, on the screens:
//  - Sales Reps: commission is figured on invoices only. The Commission Report says so, and after
//    a run names the sales receipts and credit memos of the dates that no rep's figures include.
//  - Form Templates: a header field or column the form does not record yet (now only a statement's
//    Message) says it prints nothing; the others say nothing. Batch B303 made the estimate Rep and
//    Project, the invoice Serviced column, the credit memo P.O. Number and the P.O. Ship Via and
//    F.O.B. print what the documents record (migrations 0104 to 0107), so they lost the note.
import * as React from 'react';
import SalesRepsPage from '@/app/sales-reps/page';
import TemplatesPage from '@/app/templates/page';
import { Toaster } from '@/components/ui';
import { $, $$, button, check, click, domTest, mount, runDomTests, settle, stubFetch, textOf, until } from './kit';

const REP = { id: 'rep1', name: 'Rita Rep', email: null, commissionRate: '0.1000', isActive: true };

domTest('Sales Reps: the commission report says what it cannot count', async () => {
  stubFetch({
    'GET /api/sales-reps': [REP],
    'GET /api/invoices': [],
    'GET /api/reports/commissions': {
      rows: [{ repId: 'rep1', name: 'Rita Rep', salesTotal: '1000.00', commissionRate: '0.1000', commission: '100.00' }],
      totals: { salesTotal: '1000.00', commission: '100.00' },
      notCounted: { salesReceipts: { count: 2, total: '500.00' }, creditMemos: { count: 1, total: '150.00' } },
    },
  });
  await mount(
    <>
      <Toaster />
      <SalesRepsPage />
    </>,
  );
  await until(() => textOf().includes('Rita Rep'), 'the rep list');
  check(
    textOf().includes('Commission is figured on invoices only. Sales receipts and credit memos carry no sales rep'),
    'the report says it counts invoices only, before it is run',
  );
  check(!$('[data-not-counted]'), 'nothing about left-out sales before a run');
  await click(button('Run Report'), 'Run Report');
  const note = await until(() => $('[data-not-counted]'), 'the left-out sales after a run');
  check(
    textOf(note) === 'Not in these figures: 2 sales receipts ($500.00) and 1 credit memo ($150.00) in these dates.',
    `the left-out sales are named (got "${textOf(note)}")`,
  );
});

domTest('Sales Reps: no left-out line when the dates have no receipts or credit memos', async () => {
  stubFetch({
    'GET /api/sales-reps': [REP],
    'GET /api/invoices': [],
    'GET /api/reports/commissions': {
      rows: [],
      totals: { salesTotal: '0.00', commission: '0.00' },
      notCounted: { salesReceipts: { count: 0, total: '0.00' }, creditMemos: { count: 0, total: '0.00' } },
    },
  });
  await mount(<SalesRepsPage />);
  await until(() => textOf().includes('Rita Rep'), 'the rep list');
  await click(button('Run Report'), 'Run Report');
  await until(() => textOf().includes('No invoices with assigned sales reps'), 'the empty report');
  await settle();
  check(!$('[data-not-counted]'), 'no left-out line when nothing was left out');
});

/** The label inputs of the header fields and columns that carry the "prints nothing" note. */
function flagged(): string[] {
  return $$('[data-not-recorded]').map((p) => p.parentElement?.querySelector('input')?.getAttribute('aria-label') ?? '?');
}

domTest('Form Templates: fields and columns the form does not record say they print nothing', async () => {
  stubFetch({ 'GET /api/form-templates': [] });
  await mount(
    <>
      <Toaster />
      <TemplatesPage />
    </>,
  );
  await until(() => textOf().includes('Header fields'), 'the designer');
  // Invoice (the first form): its Rep and Project print the invoice's sales rep and job, and the
  // Serviced column the line's service date, so nothing carries the note.
  await until(() => $<HTMLInputElement>('input[aria-label="Title for column serviceDate"]'), 'the invoice columns');
  check(flagged().length === 0, `invoice: nothing flagged (got ${JSON.stringify(flagged())})`);

  const select = $<HTMLSelectElement>('#tpl-form');
  check(select, 'the form picker');
  const pick = (formType: string) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, formType);
    select.dispatchEvent(new Event('change', { bubbles: true }));
  };

  // Estimate: Rep and Project print the estimate's sales rep and job.
  pick('estimate');
  await until(() => $<HTMLInputElement>('input[aria-label="Label for expirationDate"]'), 'the estimate fields');
  check($<HTMLInputElement>('input[aria-label="Label for rep"]'), 'the estimate offers Rep');
  check(flagged().length === 0, `estimate: nothing flagged (got ${JSON.stringify(flagged())})`);

  // Credit memo P.O. Number, and the purchase order's Ship Via and F.O.B.
  pick('credit_memo');
  await until(() => $<HTMLInputElement>('input[aria-label="Label for poNumber"]') && !$('input[aria-label="Label for expirationDate"]'), 'the credit memo fields');
  check(flagged().length === 0, `credit memo: nothing flagged (got ${JSON.stringify(flagged())})`);
  pick('purchase_order');
  await until(() => $<HTMLInputElement>('input[aria-label="Label for fob"]'), 'the purchase order fields');
  check(flagged().length === 0, `purchase order: nothing flagged (got ${JSON.stringify(flagged())})`);

  // Sales receipt: everything it offers prints.
  pick('sales_receipt');
  await until(() => $<HTMLInputElement>('input[aria-label="Label for method"]'), 'the sales receipt fields');
  check(flagged().length === 0, `sales receipt: nothing flagged (got ${JSON.stringify(flagged())})`);

  // Statement: its Message still prints nothing, and says so.
  pick('statement');
  await until(() => flagged().length > 0, 'the statement note');
  check(JSON.stringify(flagged()) === JSON.stringify(['Label for memo']), `statement: only Message is flagged (got ${JSON.stringify(flagged())})`);
  check(textOf($('[data-not-recorded]')) === 'This form does not record it yet, so it prints nothing.', 'the note says why');
});

runDomTests();
