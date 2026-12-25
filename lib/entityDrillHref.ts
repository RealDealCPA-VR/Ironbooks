/**
 * Shared deep-link builder from (entityType, entityId) to the exact transaction or list screen,
 * preserving `?back=` return context. Used by Audit Trail, Transaction Log, and History views.
 */
import { withBackHref } from '@/lib/returnNav';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Map an entityType + optional id to its direct editable form (or hosting list page). */
const ENTITY_ROUTE_BUILDERS: Record<string, (id: string | null) => string> = {
  // Core transaction forms (direct open by UUID)
  invoice: (id) => (id ? `/invoices?open=${id}` : '/invoices'),
  bill: (id) => (id ? `/bills?open=${id}` : '/bills'),
  expense: (id) => (id ? `/expenses?focus=${id}` : '/expenses'),
  check: (id) => (id ? `/expenses?focus=${id}` : '/expenses'),
  deposit: (id) => (id ? `/deposits?open=${id}` : '/deposits'),
  payment: (id) => (id ? `/payments?open=${id}` : '/payments'),
  payment_received: (id) => (id ? `/payments?open=${id}` : '/payments'),
  bill_payment: (id) => (id ? `/pay-bills?open=${id}` : '/pay-bills'),
  credit_memo: (id) => (id ? `/credit-memos?open=${id}` : '/credit-memos'),
  vendor_credit: (id) => (id ? `/vendor-credits?focus=${id}` : '/vendor-credits'),
  sales_receipt: (id) => (id ? `/sales-receipts?open=${id}` : '/sales-receipts'),
  salesreceipt: (id) => (id ? `/sales-receipts?open=${id}` : '/sales-receipts'),
  transfer: (id) => (id ? `/transfers?open=${id}` : '/transfers'),
  journal_entry: (id) => (id ? `/journal?open=${id}` : '/journal'),
  item_receipt: (id) => (id ? `/item-receipts?open=${id}` : '/item-receipts'),
  expense_report: (id) => (id ? `/expense-reports?open=${id}` : '/expense-reports'),

  // Non-posting orders & payroll
  estimate: (id) => (id ? `/estimates?open=${id}` : '/estimates'),
  sales_order: (id) => (id ? `/sales-orders?open=${id}` : '/sales-orders'),
  purchase_order: (id) => (id ? `/purchase-orders?open=${id}` : '/purchase-orders'),
  paycheck: (id) => (id ? `/pay-stubs?open=${id}` : '/pay-stubs'),

  // List entities
  customer: (id) => (id ? `/customers?focus=${id}` : '/customers'),
  vendor: (id) => (id ? `/vendors?focus=${id}` : '/vendors'),
  employee: (id) => (id ? `/employees?focus=${id}` : '/employees'),
  item: (id) => (id ? `/items?focus=${id}` : '/items'),
  account: (id) => (id ? `/accounts?focus=${id}` : '/accounts'),

  // Operational & setup pages
  time_entry: () => '/time-tracking',
  mileage_log: () => '/mileage',
  fixed_asset: () => '/fixed-assets',
  job: () => '/jobs',
  class: () => '/tracking',
  location: () => '/tracking',
  recurring_template: () => '/recurring',
  reconciliation: () => '/reconcile',
  fiscal_period: () => '/fiscal-periods',
  user_company: () => '/settings',
  company_settings: () => '/settings',
  bank_transaction: () => '/bank-review',
};

/**
 * Return the in-app deep-link for a given entity type & id (with optional `?back=` target),
 * or null if the entity type has no navigable page.
 */
export function entityDrillHref(
  entityType: string,
  entityId: string | null | undefined,
  back?: string | null,
): string | null {
  const builder = ENTITY_ROUTE_BUILDERS[entityType];
  if (!builder) return null;
  const safeId = entityId && UUID_RE.test(entityId) ? entityId : null;
  return withBackHref(builder(safeId), back);
}
