/**
 * The record types the Audit Trail screen (app/audit-trail/page.tsx) offers in its Entity Type
 * filter, with their names in words. Each value is an `entityType` the services write to
 * audit_logs (writeAudit): the filter sends it as is and GET /api/audit-trail matches it exactly,
 * so a value no service writes would always show an empty list. lib/auditEntityTypes.test.ts
 * checks every value against the services.
 *
 * A received payment is written as 'payment_received' and a bill payment as 'bill_payment' (the
 * screen used to offer 'payment', which nothing writes).
 */
export const AUDIT_ENTITY_TYPE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: 'account', label: 'Account' },
  { value: 'bill', label: 'Bill' },
  { value: 'bill_payment', label: 'Bill Payment' },
  { value: 'expense', label: 'Check / Expense' },
  { value: 'company', label: 'Company' },
  { value: 'credit_memo', label: 'Credit Memo' },
  { value: 'customer', label: 'Customer' },
  { value: 'deposit', label: 'Deposit' },
  { value: 'employee', label: 'Employee' },
  { value: 'estimate', label: 'Estimate' },
  { value: 'invoice', label: 'Invoice' },
  { value: 'item', label: 'Item' },
  { value: 'item_receipt', label: 'Item Receipt' },
  { value: 'journal_entry', label: 'Journal Entry' },
  { value: 'payment_check', label: 'Sales Tax / Liability Check' },
  { value: 'payment_received', label: 'Payment' },
  { value: 'paycheck', label: 'Paycheck' },
  { value: 'purchase_order', label: 'Purchase Order' },
  { value: 'reconciliation', label: 'Reconciliation' },
  { value: 'sales_order', label: 'Sales Order' },
  { value: 'sales_receipt', label: 'Sales Receipt' },
  { value: 'transfer', label: 'Transfer' },
  { value: 'user', label: 'User' },
  { value: 'vendor', label: 'Vendor' },
  { value: 'vendor_credit', label: 'Vendor Credit' },
];

/**
 * A record type in words: the filter's name for it, else the type itself made readable
 * ("price_level" → "Price level"), so a type outside the filter still reads as words.
 */
export function auditEntityLabel(entityType: string): string {
  const known = AUDIT_ENTITY_TYPE_OPTIONS.find((o) => o.value === entityType);
  if (known) return known.label;
  const words = entityType.replace(/_/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : entityType;
}
