import { describe, expect, it } from 'vitest';
import { entityDrillHref } from '@/lib/entityDrillHref';
import { sourceRefLink } from '@/components/EntryDetailModal';
import { reconciledAllocationDelta } from '@/components/ReconciledLockBanner';

const ID = '11111111-2222-4333-8444-555555555555';
const ENTRY_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const BACK = '/registers/99999999-9999-4999-8999-999999999999?search=rent&sortBy=amount';

describe('entityDrillHref', () => {
  it('builds deep-link routes with exact query params and ?back= for all transaction types', () => {
    expect(entityDrillHref('invoice', ID, '/audit-trail')).toBe(`/invoices?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('bill', ID, '/transaction-log')).toBe(`/bills?open=${ID}&back=%2Ftransaction-log`);
    expect(entityDrillHref('expense', ID, '/audit-trail')).toBe(`/expenses?focus=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('deposit', ID, '/audit-trail')).toBe(`/deposits?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('payment_received', ID, '/audit-trail')).toBe(`/payments?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('bill_payment', ID, '/audit-trail')).toBe(`/pay-bills?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('credit_memo', ID, '/audit-trail')).toBe(`/credit-memos?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('vendor_credit', ID, '/audit-trail')).toBe(`/vendor-credits?focus=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('sales_receipt', ID, '/audit-trail')).toBe(`/sales-receipts?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('transfer', ID, '/audit-trail')).toBe(`/transfers?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('journal_entry', ID, '/audit-trail')).toBe(`/journal?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('item_receipt', ID, '/audit-trail')).toBe(`/item-receipts?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('expense_report', ID, '/audit-trail')).toBe(`/expense-reports?open=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('customer', ID, '/audit-trail')).toBe(`/customers?focus=${ID}&back=%2Faudit-trail`);
    expect(entityDrillHref('account', ID, '/audit-trail')).toBe(`/accounts?focus=${ID}&back=%2Faudit-trail`);
  });

  it('drops invalid UUIDs and unsafe external ?back= targets', () => {
    expect(entityDrillHref('invoice', 'not-a-uuid', 'https://evil.example')).toBe('/invoices');
    expect(entityDrillHref('unknown_type', ID, '/audit-trail')).toBeNull();
  });
});

describe('sourceRefLink directOnly option', () => {
  it('returns direct form links for editable documents when directOnly is true', () => {
    expect(sourceRefLink(`invoice:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toEqual({
      href: `/invoices?open=${ID}&back=${encodeURIComponent(BACK)}`,
      label: 'Invoice',
    });
    expect(sourceRefLink(`expense:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toEqual({
      href: `/expenses?focus=${ID}&back=${encodeURIComponent(BACK)}`,
      label: 'Check / Expense',
    });
    expect(sourceRefLink('manual', ENTRY_ID, BACK, { directOnly: true })).toEqual({
      href: `/journal?open=${ENTRY_ID}&back=${encodeURIComponent(BACK)}`,
      label: 'Journal Entry',
    });
    expect(sourceRefLink(`customer:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toEqual({
      href: `/reports/open?entry=${ENTRY_ID}&back=${encodeURIComponent(BACK)}`,
      label: 'Payment Received',
    });
  });

  it('returns null for generic page routes and non-form system entries when directOnly is true', () => {
    expect(sourceRefLink(`account:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toBeNull();
    expect(sourceRefLink(`reconciliation:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toBeNull();
    expect(sourceRefLink(`loan:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toBeNull();
    expect(sourceRefLink(`bank_transaction:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toBeNull();
    expect(sourceRefLink(`reversal:${ID}`, ENTRY_ID, BACK, { directOnly: true })).toBeNull();
    expect(sourceRefLink('invoice:bad-id', ENTRY_ID, BACK, { directOnly: true })).toBeNull();
  });

  it('preserves full fallback links when directOnly is false/omitted', () => {
    expect(sourceRefLink(`account:${ID}`, ENTRY_ID, BACK)?.href).toBe(`/accounts?back=${encodeURIComponent(BACK)}`);
    expect(sourceRefLink(`reversal:${ID}`, ENTRY_ID, BACK)?.href).toBe(
      `/reports/open?entry=${ENTRY_ID}&back=${encodeURIComponent(BACK)}`,
    );
  });
});

describe('reconciledAllocationDelta', () => {
  it('computes exact decimal allocation deltas without float drift', () => {
    expect(reconciledAllocationDelta('100.00', 100)).toEqual({ remaining: '0.00', mismatch: false });
    expect(reconciledAllocationDelta('100.00', '99.99')).toEqual({ remaining: '0.01', mismatch: true });
    expect(reconciledAllocationDelta('100.00', 120.5)).toEqual({ remaining: '-20.50', mismatch: true });
    expect(reconciledAllocationDelta('0.30', 0.1 + 0.2)).toEqual({ remaining: '0.00', mismatch: false });
    expect(reconciledAllocationDelta(null, 50)).toBeNull();
  });
});
