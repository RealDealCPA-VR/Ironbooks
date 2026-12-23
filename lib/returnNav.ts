/**
 * Return-navigation helpers (pure — safe for client and server components).
 *
 * When a user QuickZooms from an Account Register (or Reconcile, Bank Review,
 * a report, etc.) into a transaction form to recategorize or split it, the
 * originating path travels in `?back=<safe relative path>` so the modification
 * screen can offer a direct "Back to Register" / "Save & Back to Register" path.
 */
import { safeBackHref } from '@/lib/reports/drilldown';

export interface ReturnTarget {
  href: string;
  /** Button label for navigating back without saving (e.g. "Back to Register"). */
  label: string;
  /** Button label for saving and returning in one click (e.g. "Save & Back to Register"). */
  saveLabel: string;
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
 * active date filter and highlighting the transaction row (`?entry=`) that was
 * opened for modification.
 */
export function registerReturnHref(
  accountId: string,
  opts?: { from?: string | null; to?: string | null; entryId?: string | null },
): string {
  const qs = new URLSearchParams();
  if (opts?.from) qs.set('from', opts.from);
  if (opts?.to) qs.set('to', opts.to);
  if (opts?.entryId) qs.set('entry', opts.entryId);
  const tail = qs.toString();
  return `/registers/${encodeURIComponent(accountId)}${tail ? `?${tail}` : ''}`;
}

/** Plain-language label describing where a safe `?back=` URL returns to. */
export function returnLabelFor(back: string | null | undefined): string {
  const safe = safeBackHref(back);
  if (!safe) return 'Back';
  const path = safe.split(/[?#]/)[0];
  if (path.startsWith('/registers/')) return 'Back to Register';
  if (path === '/registers') return 'Back to Registers';
  if (path === '/reconcile' || path.startsWith('/reconcile/')) return 'Back to Reconcile';
  if (path === '/bank-review' || path.startsWith('/bank-review/')) return 'Back to Bank Review';
  if (path === '/reports' || path.startsWith('/reports/')) return 'Back to Report';
  if (path === '/transactions' || path.startsWith('/transactions/')) return 'Back to Transactions';
  if (path === '/customers' || path.startsWith('/customers/')) return 'Back to Customers';
  if (path === '/vendors' || path.startsWith('/vendors/')) return 'Back to Vendors';
  if (path === '/journal' || path.startsWith('/journal/')) return 'Back to Journal';
  if (path === '/agent-requests' || path.startsWith('/agent-requests/')) return 'Back to Agent Requests';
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
