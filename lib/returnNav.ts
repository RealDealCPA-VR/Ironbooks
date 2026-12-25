/**
 * Return-navigation helpers (pure — safe for client and server components).
 *
 * When a user QuickZooms from an Account Register (or Reconcile, Bank Review,
 * a report, Find, etc.) into a transaction form to recategorize or split it, the
 * originating path travels in `?back=<safe relative path>` so the modification
 * screen can offer a direct "Back to Register" / "Save & Back to Register" path.
 */
import { safeBackHref } from '@/lib/reports/drilldown';
import { CATALOG_BY_KEY } from '@/lib/reports/catalog';

export interface ReturnTarget {
  href: string;
  /** Button label for navigating back without saving (e.g. "Back to Register"). */
  label: string;
  /** Button label for saving and returning in one click (e.g. "Save & Back to Register"). */
  saveLabel: string;
}

/** Map of dedicated `/reports/<slug>` routes whose display title differs from (or isn't in) `CATALOG_BY_KEY`. */
const REPORT_SLUG_TITLES: Readonly<Record<string, string>> = {
  'profit-loss': 'Profit & Loss',
  'balance-sheet': 'Balance Sheet',
  'trial-balance': 'Trial Balance',
  'general-ledger': 'General Ledger',
  'open-invoices': 'Open Invoices',
  'profit-loss-cash': 'Profit & Loss (Cash Basis)',
  'balance-sheet-cash': 'Balance Sheet (Cash Basis)',
  'balance-sheet-classified': 'Classified Balance Sheet',
  'cash-flow': 'Statement of Cash Flows',
  'ar-aging': 'A/R Aging Summary',
  'ap-aging': 'A/P Aging Summary',
  'transaction-detail': 'Transaction Detail by Account',
  'pl-comparative': 'Profit & Loss Prev Year Comparison',
  'pl-monthly': 'Profit & Loss by Month',
  'pl-percent': 'Profit & Loss % of Income',
  'sales-by-customer': 'Sales by Customer Summary',
  'sales-by-item': 'Sales by Item Summary',
  'sales-by-rep': 'Sales by Rep Summary',
  'purchases-by-item': 'Purchases by Item Summary',
  'purchases-by-vendor': 'Purchases by Vendor Summary',
  'inventory-valuation': 'Inventory Valuation Summary',
  'inventory-sites': 'Inventory Stock Status by Site',
  'sales-tax': 'Sales Tax Liability',
  collections: 'Collections Report',
  'voided-deleted': 'Voided/Deleted Transactions',
  reconciliation: 'Reconciliation Report',
  statements: 'Customer Statements',
  '1099': '1099 Summary',
  '1099-efile': '1099 Data File',
  builder: 'Report Builder',
  graphs: 'Graphs',
  pivot: 'Advanced Reporting',
  consolidated: 'Combined Company Reports',
  memorized: 'Saved Reports',
  commented: 'Commented Reports',
  schedules: 'Report Schedules',
  'conversion-report-card': 'Conversion Report Card',
};

/** Resolve an exact report title for `/reports/std/<key>`, `/reports/<slug>`, or `/reports/drilldown?report=<key>`. */
export function reportTitleForPath(path: string, search = ''): string | null {
  if (path === '/reports') return 'Report Center';
  if (path === '/reports/drilldown') {
    const key = new URLSearchParams(search).get('report');
    const title = key ? (CATALOG_BY_KEY[key]?.title ?? REPORT_SLUG_TITLES[key]) : null;
    return title ? `${title} Drilldown` : 'Report Drilldown';
  }
  const std = /^\/reports\/std\/([^/?#]+)/.exec(path);
  if (std) {
    const key = decodeURIComponent(std[1]);
    return CATALOG_BY_KEY[key]?.title ?? null;
  }
  const slug = /^\/reports\/([^/?#]+)/.exec(path);
  if (slug) {
    const key = decodeURIComponent(slug[1]);
    if (key === 'open') return 'Transaction';
    return REPORT_SLUG_TITLES[key] ?? CATALOG_BY_KEY[key]?.title ?? null;
  }
  return null;
}

/**
 * Append a validated `?back=` query parameter to an in-app href while keeping
 * existing query parameters and hashes intact. Invalid/external back targets
 * are ignored.
 */
export function withBackHref(href: string, back?: string | null): string {
  const safe = safeBackHref(back);
  if (!safe) return href;
  try {
    const u = new URL(href, 'http://ironbooks.local');
    if (!u.searchParams.has('back')) u.searchParams.set('back', safe);
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return href;
  }
}

/**
 * Build a return URL pointing back to an Account Register, preserving any
 * active date filter, search, sort order, and highlighted transaction row (`?entry=`).
 */
export function registerReturnHref(
  accountId: string,
  opts?: {
    from?: string | null;
    to?: string | null;
    entryId?: string | null;
    search?: string | null;
    sortBy?: string | null;
  },
): string {
  const qs = new URLSearchParams();
  if (opts?.from) qs.set('from', opts.from);
  if (opts?.to) qs.set('to', opts.to);
  if (opts?.entryId) qs.set('entry', opts.entryId);
  if (opts?.search) qs.set('search', opts.search);
  if (opts?.sortBy) qs.set('sortBy', opts.sortBy);
  const tail = qs.toString();
  return `/registers/${encodeURIComponent(accountId)}${tail ? `?${tail}` : ''}`;
}

/** Plain-language label describing where a safe `?back=` URL returns to. */
export function returnLabelFor(back: string | null | undefined): string {
  const safe = safeBackHref(back);
  if (!safe) return 'Back';
  const [pathAndQuery] = safe.split('#');
  const qIdx = pathAndQuery.indexOf('?');
  const path = qIdx >= 0 ? pathAndQuery.slice(0, qIdx) : pathAndQuery;
  const search = qIdx >= 0 ? pathAndQuery.slice(qIdx) : '';

  if (path.startsWith('/registers/')) return 'Back to Register';
  if (path === '/registers') return 'Back to Registers';
  if (path === '/reconcile' || path.startsWith('/reconcile/')) return 'Back to Reconcile';
  if (path === '/bank-review' || path.startsWith('/bank-review/')) return 'Back to Bank Review';
  if (path === '/reports' || path.startsWith('/reports/')) {
    const reportTitle = reportTitleForPath(path, search);
    return reportTitle ? `Back to ${reportTitle}` : 'Back to Report';
  }
  if (path === '/find' || path.startsWith('/find/')) return 'Back to Find';
  if (path === '/audit-trail' || path.startsWith('/audit-trail/')) return 'Back to Audit Trail';
  if (path === '/transaction-log' || path.startsWith('/transaction-log/')) return 'Back to Transaction Log';
  if (path === '/accounts' || path.startsWith('/accounts/')) return 'Back to Chart of Accounts';
  if (path === '/transactions' || path.startsWith('/transactions/')) return 'Back to Transactions';
  if (path === '/customers' || path.startsWith('/customers/')) return 'Back to Customers';
  if (path === '/vendors' || path.startsWith('/vendors/')) return 'Back to Vendors';
  if (path === '/journal' || path.startsWith('/journal/')) return 'Back to Journal';
  if (path === '/agent-requests' || path.startsWith('/agent-requests/')) return 'Back to Agent Requests';
  if (path === '/accountant/reclassify') return 'Back to Reclassify Transactions';
  if (path === '/accountant/working-trial-balance') return 'Back to Working Trial Balance';
  if (path === '/accountant' || path.startsWith('/accountant/')) return 'Back to Accountant Center';
  return 'Back';
}

/** Label for a one-click save-and-return button (e.g. "Save & Back to Register"). */
export function saveAndReturnLabelFor(back: string | null | undefined): string {
  const label = returnLabelFor(back);
  return label === 'Back' ? 'Save & Return' : `Save & ${label}`;
}

/** Parse a safe `ReturnTarget` from a query string (e.g. `window.location.search`). */
export function returnTargetFromSearch(search: string, currentPathname?: string | null): ReturnTarget | null {
  const raw = new URLSearchParams(search).get('back');
  const href = safeBackHref(raw);
  if (!href) return null;
  const targetPath = href.split(/[?#]/)[0];
  if (currentPathname && targetPath === currentPathname) return null;
  return {
    href,
    label: returnLabelFor(href),
    saveLabel: saveAndReturnLabelFor(href),
  };
}
