import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import {
  countTypeaheadMatches,
  filterTypeahead,
  type TypeaheadOption,
} from '@/lib/typeahead';
import { centerTransactionsUrl } from '@/components/lists/CenterDetail';

const read = (rel: string) => fs.readFileSync(path.resolve(process.cwd(), rel), 'utf8');

describe('lib/typeahead multi-word matching & counts', () => {
  const accounts: TypeaheadOption[] = [
    { id: '1', value: '6200 – Office & Admin Supplies', terms: ['6200', 'Office & Admin Supplies'] },
    { id: '2', value: '6210 – Office Rent', terms: ['6210', 'Office Rent'] },
    { id: '3', value: '6300 – Software Subscriptions', terms: ['6300', 'Software Subscriptions'] },
    { id: '4', value: '1000 – Operating Checking', terms: ['1000', 'Operating Checking'] },
    { id: '5', value: '6400 – Admin Consulting', terms: ['6400', 'Admin Consulting'] },
  ];

  it('matches multi-word queries across non-adjacent tokens in any order', () => {
    expect(filterTypeahead(accounts, 'office sup').map((o) => o.id)).toEqual(['1']);
    expect(filterTypeahead(accounts, 'sup office').map((o) => o.id)).toEqual(['1']);
    expect(filterTypeahead(accounts, '6200 supplies').map((o) => o.id)).toEqual(['1']);
    expect(filterTypeahead(accounts, 'admin office').map((o) => o.id)).toEqual(['1']);
    expect(filterTypeahead(accounts, 'office zzz')).toEqual([]);
  });

  it('keeps single-token prefix/word ranking ahead of multi-word fallback', () => {
    const res = filterTypeahead(accounts, 'office').map((o) => o.id);
    expect(res).toEqual(['1', '2']);
  });

  it('countTypeaheadMatches returns total matching options independent of max truncation', () => {
    const many: TypeaheadOption[] = Array.from({ length: 65 }, (_, i) => ({
      id: `a-${i}`,
      value: `${6000 + i} – Expense ${i}`,
      terms: [String(6000 + i), `Expense ${i}`],
    }));
    expect(filterTypeahead(many, 'expense', 50)).toHaveLength(50);
    expect(countTypeaheadMatches(many, 'expense')).toBe(65);
    expect(countTypeaheadMatches(many, '')).toBe(65);
    expect(countTypeaheadMatches(many, 'expense 1')).toBeGreaterThan(1);
    expect(countTypeaheadMatches(many, 'no-such-match')).toBe(0);
  });
});

describe('CenterDetail job-aware transaction URLs', () => {
  it('filters strictly by customerJobId when a job is selected', () => {
    expect(centerTransactionsUrl('customer', 'cust-1', 'all', 'job-9')).toBe(
      '/api/reports/std/transaction-list-by-customer?dates=all&customerJobId=job-9',
    );
  });

  it('uses customerId / vendorId when no job is selected', () => {
    expect(centerTransactionsUrl('customer', 'cust-1', 'this_quarter')).toBe(
      '/api/reports/std/transaction-list-by-customer?dates=this_quarter&customerId=cust-1',
    );
    expect(centerTransactionsUrl('vendor', 'vend-2', 'last_month')).toBe(
      '/api/reports/std/transaction-list-by-vendor?dates=last_month&vendorId=vend-2',
    );
  });
});

describe('Shared UI & form primitive UX contracts', () => {
  it('Typeahead portals listbox, exposes chevron + browseAll, auto-scrolls, and supports footerAction', () => {
    const src = read('components/Typeahead.tsx');
    expect(src).toContain('createPortal(');
    expect(src).toContain('aria-label="Toggle options"');
    expect(src).toContain('browseAll');
    expect(src).toContain("scrollIntoView?.({ block: 'nearest' })");
    expect(src).toContain('footerAction');
    expect(src).toContain('countTypeaheadMatches');
  });

  it('TypeaheadSelect suppresses Quick Add when blurring onto Cancel / Close / modal backdrop', () => {
    const src = read('components/TypeaheadSelect.tsx');
    expect(src).toContain('isCancelTarget');
    expect(src).toContain('data-modal-backdrop');
    expect(src).toContain('cancellingRef');
    expect(src).toContain("addEventListener('pointerdown'");
  });

  it('Modal portals to document.body, stops nested form submit propagation, and exports SearchInput & SortableTh', () => {
    const src = read('components/ui.tsx');
    expect(src).toContain('createPortal(');
    expect(src).toContain('onSubmit={(e) => e.stopPropagation()}');
    expect(src).toContain('data-modal-backdrop=""');
    expect(src).toContain('export const SearchInput');
    expect(src).toContain('data-filter-form=""');
    expect(src).toContain('export function SortableTh');
    expect(src).toContain('aria-sort=');
  });

  it('PricedLinesEditor marks Qty as notMoney and uses stable row keys', () => {
    const src = read('components/PricedLinesEditor.tsx');
    expect(src).toContain('notMoney');
    expect(src).toContain('keyForLine');
    expect(src).toContain('addLabel="item"');
  });

  it('Quick-add and simple list modals wrap fields in <form onSubmit> for Enter-to-submit', () => {
    expect(read('components/NewNameModal.tsx')).toContain('id="new-name-modal-form"');
    expect(read('components/ItemQuickAddModal.tsx')).toContain('id="item-quick-add-form"');
    expect(read('components/lists/SimpleListEditor.tsx')).toContain('id="simple-list-modal-form"');
  });

  it('BankRuleEditor uses AccountSelect instead of native account <Select>', () => {
    const src = read('components/BankRuleEditor.tsx');
    expect(src).toContain('<AccountSelect');
    expect(src).toContain('id="rule-account"');
  });
});

describe('Operational workflow UX contracts', () => {
  it('zero native window.alert or window.confirm remain in upgraded payroll/dialog pages', () => {
    const files = [
      'app/employees/page.tsx',
      'app/employees/EditPaycheckModal.tsx',
      'app/pay-stubs/page.tsx',
      'app/pay-liabilities/page.tsx',
      'app/sales-tax/page.tsx',
      'app/attachments/page.tsx',
      'app/ai-settings/page.tsx',
    ];
    for (const file of files) {
      const src = read(file);
      expect(src, `${file} should not call window.alert/confirm`).not.toMatch(/window\.(alert|confirm)\(/);
    }
  });

  it('Customer Center supports selectable Job rows wired to CenterDetail', () => {
    const src = read('app/customers/page.tsx');
    expect(src).toContain('[CENTER_ROW_ATTR]: `job:${j.id}`');
    expect(src).toContain('job={selectedJob}');
    expect(src).toContain('LoadFailed');
  });

  it('Estimates, Sales Orders, and Purchase Orders use NameField, URL prefill, View Invoice/Bill links, and SearchInput', () => {
    const est = read('app/estimates/page.tsx');
    expect(est).toContain('<NameField');
    expect(est).toContain('View Invoice');
    expect(est).toContain('SearchInput');
    expect(est).toContain('LoadFailed');

    const so = read('app/sales-orders/page.tsx');
    expect(so).toContain('<NameField');
    expect(so).toContain("get('customerId')");
    expect(so).toContain('View Invoice');
    expect(so).toContain('SearchInput');
    expect(so).toContain('LoadFailed');

    const po = read('app/purchase-orders/page.tsx');
    expect(po).toContain('<NameField');
    expect(po).toContain("get('vendorId')");
    expect(po).toContain('View Bill');
    expect(po).toContain('SearchInput');
    expect(po).toContain('LoadFailed');
  });

  it('Time Tracking links Invoiced badges directly to the invoice and includes SearchInput + LoadFailed', () => {
    const src = read('app/time-tracking/page.tsx');
    expect(src).toContain('href={`/invoices?focus=${e.invoicedInvoiceId}`}');
    expect(src).toContain('SearchInput');
    expect(src).toContain('LoadFailed');
  });

  it('CenterDetail exposes Transactions/Notes/Attachments tabs and inline search + clickable Type/Open links', () => {
    const src = read('components/lists/CenterDetail.tsx');
    expect(src).toContain('EntityNotes');
    expect(src).toContain('AttachmentPanel');
    expect(src).toContain('sourceFormHref');
    expect(src).toContain('data-filter-form=""');
  });

  it('Reconcile uses sticky progress bar, collapsible AccountSelect adjustments, optimistic row toggle, and account return URL', () => {
    const src = read('app/reconcile/page.tsx');
    expect(src).toContain('sticky top-[var(--titlebar-h,0px)]');
    expect(src).toContain('<AccountSelect');
    expect(src).toContain('Service charge / interest');
    expect(src).toContain('/reconcile?account=');
    expect(src).toContain('LoadFailed');
    expect(src).not.toMatch(/\blet displayCurrency\b/);
  });

  it('Banking, Bank Feeds, Bank Rules, Lists, Fiscal Periods, Fixed Assets, and Collections Center include UX upgrades', () => {
    const banking = read('app/banking/page.tsx');
    expect(banking).not.toContain('function AddRuleModal');
    expect(banking).toContain('emptyDraft()');
    expect(banking).toContain('LoadFailed');
    expect(banking).toContain('}, [importBankAccountId, importSummary]);');

    expect(read('app/bank-feeds/page.tsx')).toContain('waiting for review');
    expect(read('app/bank-rules/page.tsx')).toContain('SearchInput');
    expect(read('app/bank-rules/page.tsx')).toContain('LoadFailed');
    expect(read('app/lists/page.tsx')).toContain('useSearchParams');
    expect(read('app/fiscal-periods/page.tsx')).toContain('LoadFailed');
    expect(read('app/fiscal-periods/page.tsx')).toContain('<form');
    expect(read('app/fixed-assets/page.tsx')).toContain('SearchInput');
    expect(read('app/fixed-assets/page.tsx')).toContain('LoadFailed');
    expect(read('app/collections-center/page.tsx')).toContain('SearchInput');
  });
});
