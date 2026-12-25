'use client';
/**
 * EntryDetailModal — QuickZoom journal-entry detail view.
 *
 * Given a journalEntryId, fetches GET /api/journal-entries/<id> and shows the
 * entry header (number, date, status, reference, description), its lines
 * (account, memo, debit, credit) with totals, the void status, and — when the
 * entry's sourceRef maps to a known document type — a link to the source page.
 *
 * Also exports `sourceRefLink`, the shared sourceRef → route mapping used by
 * register/report rows to decide between "open source document" and "open this
 * modal".
 *
 * History section (txn-history): fetches GET /api/journal-entries/<id>/history
 * and renders the QB "Transaction History" linked-transactions tree — e.g. an
 * invoice with its estimate source, payments applied (and the deposits that
 * banked them), credit memos, and COGS entries; manual entries show
 * reversal/replacement links.
 *
 * components/KeyboardCommands.tsx also opens it for the selected register / journal / report
 * row: QB Ctrl+Y (Transaction Journal) and Ctrl+H (Transaction History, focus="history").
 *
 * Applied to (gap audit F28-07): for a posted entry with customer or vendor lines, what those A/R
 * and A/P lines were applied to or paid by (GET /api/payments/journal-items and
 * /api/bill-payments/journal-items ?journalEntryId=). One that no payment holds (Pay Bills that
 * applied credits only, an agent) has an Unapply button: nothing else can take it off, and the entry
 * cannot be voided or edited while it is applied. One saved with a payment is changed in that payment.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CornerDownRight, ExternalLink, History, Lock } from 'lucide-react';
import { Badge, Button, Modal, Table, Th, Td, Tr, toast, toastError } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/format';
import { sourceFormHref } from '@/lib/reports/drilldown';
import { withBackHref } from '@/lib/returnNav';

// ---------------------------------------------------------------------------
// sourceRef → route mapping (QuickZoom to the source document)
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DIRECT_ROUTES: Record<string, { path: string; param: 'open' | 'focus'; label: string }> = {
  invoice: { path: '/invoices', param: 'open', label: 'Invoice' },
  'invoice-cogs': { path: '/invoices', param: 'open', label: 'Invoice' },
  bill: { path: '/bills', param: 'open', label: 'Bill' },
  deposit: { path: '/deposits', param: 'open', label: 'Deposit' },
  expense: { path: '/expenses', param: 'focus', label: 'Check / Expense' },
  expense_report: { path: '/expense-reports', param: 'open', label: 'Expense Report' },
  credit_memo: { path: '/credit-memos', param: 'open', label: 'Credit Memo' },
  'creditmemo-cogs': { path: '/credit-memos', param: 'open', label: 'Credit Memo' },
  vendor_credit: { path: '/vendor-credits', param: 'focus', label: 'Vendor Credit' },
  salesreceipt: { path: '/sales-receipts', param: 'open', label: 'Sales Receipt' },
  sales_receipt: { path: '/sales-receipts', param: 'open', label: 'Sales Receipt' },
  payment: { path: '/payments', param: 'open', label: 'Payment Received' },
  bounced: { path: '/payments', param: 'open', label: 'Payment Received' },
  paycheck: { path: '/pay-stubs', param: 'open', label: 'Paycheck' },
  transfer: { path: '/transfers', param: 'open', label: 'Transfer' },
  item_receipt: { path: '/item-receipts', param: 'open', label: 'Item Receipt' },
  item_receipt_void: { path: '/item-receipts', param: 'open', label: 'Item Receipt' },
  item_receipt_edit: { path: '/item-receipts', param: 'open', label: 'Item Receipt' },
  item: { path: '/items', param: 'focus', label: 'Item Adjustment' },
  item_opening: { path: '/items', param: 'focus', label: 'Item Opening' },
};

const PAGE_ROUTES: Record<string, { href: string; label: string }> = {
  bank_transaction: { href: '/bank-review', label: 'Bank Transaction' },
  fixed_asset: { href: '/fixed-assets', label: 'Fixed Asset' },
  customer: { href: '/payments', label: 'Payment Received' },
  vendor: { href: '/pay-bills', label: 'Bill Payment' },
  account: { href: '/accounts', label: 'Account Opening Balance' },
  reconciliation: { href: '/reports/reconciliation', label: 'Reconciliation' },
  loan: { href: '/loans', label: 'Loan' },
  tax_agency: { href: '/sales-tax', label: 'Sales Tax' },
  sales_tax_adj: { href: '/sales-tax', label: 'Sales Tax Adjustment' },
};

/**
 * Map a journal entry sourceRef (e.g. "expense:<id>", "invoice:<id>") to the exact
 * editable source document form (preserving the record UUID). When `entryId` is given
 * and the prefix requires a postedEntryId lookup (such as `customer:` received payments,
 * `vendor:` bill payments, or `manual` journal entries), routes through `/reports/open`.
 *
 * When `opts.directOnly` is true (used by Account Register double-click), only entries that
 * open a real editable document form return a link — generic list pages and system/adjustment
 * entries return null so the caller opens `EntryDetailModal` in-place.
 */
export function sourceRefLink(
  sourceRef: string | null | undefined,
  entryId?: string | null,
  back?: string | null,
  opts?: { directOnly?: boolean },
): { href: string; label: string } | null {
  if (!sourceRef || sourceRef === 'manual') {
    if (entryId && UUID_RE.test(entryId)) {
      return { href: withBackHref(`/journal?open=${entryId}`, back), label: 'Journal Entry' };
    }
    return null;
  }
  const [prefix, rawId] = sourceRef.split(':');
  const id = rawId && UUID_RE.test(rawId) ? rawId : null;
  const direct = DIRECT_ROUTES[prefix];
  if (direct) {
    if (!id && opts?.directOnly) return null;
    return {
      href: withBackHref(id ? `${direct.path}?${direct.param}=${id}` : direct.path, back),
      label: direct.label,
    };
  }
  // Customer payments (`customer:<customerId>`) and bill payments (`vendor:<vendorId>`) carry
  // the party id in sourceRef rather than the payment id; /reports/open resolves the exact record.
  if ((prefix === 'customer' || prefix === 'vendor') && entryId && UUID_RE.test(entryId)) {
    return {
      href: sourceFormHref(entryId, back),
      label: prefix === 'customer' ? 'Payment Received' : 'Bill Payment',
    };
  }
  if (opts?.directOnly) return null;
  const page = PAGE_ROUTES[prefix];
  if (page) return { href: withBackHref(page.href, back), label: page.label };
  if (entryId && UUID_RE.test(entryId)) {
    return { href: sourceFormHref(entryId, back), label: 'Transaction' };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Types (mirror GET /api/journal-entries/[id])
// ---------------------------------------------------------------------------

interface EntryLine {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  debit: string | null;
  credit: string | null;
  memo: string | null;
  classId: string | null;
  className: string | null;
  /** QB "Name" column: customer / vendor / employee / other (null when blank). */
  entityType?: string | null;
  entityName?: string | null;
}

interface EntryReconciled {
  isReconciled: true;
  reconciliationId: string;
  statementDate: string;
  glAccountName?: string;
  reconciledAmount?: string;
  reconciledLines?: Array<{ lineId: string; accountId: string; accountName: string }>;
}

interface EntryDetail {
  id: string;
  entryNumber: number;
  date: string;
  description: string;
  reference: string | null;
  status: string;
  sourceRef: string | null;
  createdAt: string;
  voidedAt: string | null;
  reconciled?: EntryReconciled | null;
  lines: EntryLine[];
}

/** Mirrors lib/services/linkedTransactions.ts LinkedTransaction. */
interface LinkedTransaction {
  kind: string;
  id: string;
  label: string;
  date: string;
  amount: string;
  route: string;
  children?: LinkedTransaction[];
}

/** Mirrors lib/services/journalApplications.ts EntryApplicationRow, with the side it was read from. */
interface EntryApplication {
  id: string;
  kind: string;
  amount: string;
  date: string;
  label: string;
  withPayment: boolean;
  side: 'ar' | 'ap';
}

/** A/R applications are read and removed on the customers' route, A/P ones on the vendors'. */
const APPLICATION_ROUTES = { ar: '/api/payments/journal-items', ap: '/api/bill-payments/journal-items' } as const;

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

function statusTone(status: string): 'success' | 'void' | 'neutral' {
  if (status === 'posted') return 'success';
  if (status === 'void') return 'void';
  return 'neutral';
}

// Entry dates are calendar days: formatDate (lib/format.ts) shows them without the UTC
// off-by-one that `new Date(iso).toLocaleDateString()` had in US time zones.

export interface EntryDetailModalProps {
  /** Journal entry to show; null hides the modal. */
  entryId: string | null;
  onClose: () => void;
  /**
   * What the user asked for: 'journal' (QB Ctrl+Y, Transaction Journal: the lines, the default)
   * or 'history' (Ctrl+H, Transaction History: scrolls to the linked-transactions section).
   */
  focus?: 'journal' | 'history';
  /** Return URL carried onto "Open <source>" links (e.g. the register the user came from). */
  back?: string | null;
  /** Optional callback invoked when the user mutates the entry in-place (e.g. Unapply). */
  onMutated?: () => void;
}

/** One row in the History tree: indented label link + date + amount. */
function HistoryRow({
  node,
  depth,
  back,
  onNavigate,
}: {
  node: LinkedTransaction;
  depth: number;
  back?: string | null;
  onNavigate: () => void;
}) {
  return (
    <>
      <div
        className="flex items-center gap-3 py-1.5 border-b border-navy/5 last:border-b-0 text-sm"
        style={{ paddingLeft: `${depth * 20}px` }}
      >
        {depth > 0 && <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-navy/30" />}
        <Link
          href={withBackHref(node.route, back)}
          onClick={onNavigate}
          className="text-electric font-medium hover:underline truncate"
          title={node.label}
        >
          {node.label}
        </Link>
        <span className="text-xs text-navy/40 whitespace-nowrap">{formatDate(node.date)}</span>
        <span className="ml-auto tabular-nums text-navy/70">{formatCurrency(node.amount)}</span>
      </div>
      {(node.children ?? []).map((c) => (
        <HistoryRow key={`${c.kind}:${c.id}`} node={c} depth={depth + 1} back={back} onNavigate={onNavigate} />
      ))}
    </>
  );
}

export default function EntryDetailModal({
  entryId,
  onClose,
  focus = 'journal',
  back,
  onMutated,
}: EntryDetailModalProps) {
  const router = useRouter();
  const [entry, setEntry] = useState<EntryDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<LinkedTransaction | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const [applications, setApplications] = useState<EntryApplication[]>([]);
  const [unapplying, setUnapplying] = useState<string | null>(null);

  /** What a posted entry's customer (A/R) and vendor (A/P) lines were applied to or paid by. */
  const loadApplications = useCallback(async (e: EntryDetail): Promise<EntryApplication[]> => {
    const sides: Array<'ar' | 'ap'> = [];
    if (e.status === 'posted') {
      if (e.lines.some((l) => l.entityType === 'customer')) sides.push('ar');
      if (e.lines.some((l) => l.entityType === 'vendor')) sides.push('ap');
    }
    const lists = await Promise.all(
      sides.map((side) =>
        api
          .get<{ applications: Omit<EntryApplication, 'side'>[] }>(`${APPLICATION_ROUTES[side]}?journalEntryId=${e.id}`)
          .then((d) => (d.applications ?? []).map((a) => ({ ...a, side })))
          // Without the right to view customers (vendors) there is nothing here to show or unapply.
          .catch(() => [] as EntryApplication[]),
      ),
    );
    return lists.flat();
  }, []);

  useEffect(() => {
    setApplications([]);
    if (!entry) return;
    let cancelled = false;
    void loadApplications(entry).then((list) => {
      if (!cancelled) setApplications(list);
    });
    return () => {
      cancelled = true;
    };
  }, [entry, loadApplications]);

  async function unapply(a: EntryApplication) {
    if (!entry) return;
    setUnapplying(a.id);
    try {
      await api.post(APPLICATION_ROUTES[a.side], { action: 'unapply', applicationId: a.id });
      toast(`${formatCurrency(a.amount)} unapplied from ${a.label}.`, 'success');
      setApplications(await loadApplications(entry));
      onMutated?.();
    } catch (err) {
      toastError(err, 'Could not unapply it.');
    } finally {
      setUnapplying(null);
    }
  }

  useEffect(() => {
    if (!entryId) {
      setEntry(null);
      setError(null);
      setHistory(null);
      setHistoryError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    setEntry(null);
    api
      .get<{ entry: EntryDetail }>(`/api/journal-entries/${entryId}`)
      .then((data) => {
        if (!cancelled) setEntry(data.entry);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof ApiError ? err.message : 'Failed to load journal entry.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    // Linked-transactions history (independent of the entry fetch; failure here
    // should not block the entry detail).
    setHistoryLoading(true);
    setHistoryError(null);
    setHistory(null);
    api
      .get<{ history: LinkedTransaction }>(`/api/journal-entries/${entryId}/history`)
      .then((data) => {
        if (!cancelled) setHistory(data.history);
      })
      .catch((err) => {
        if (!cancelled) {
          setHistoryError(
            err instanceof ApiError ? err.message : 'Failed to load transaction history.',
          );
        }
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [entryId]);

  // Ctrl+H: bring the History section into view once it has loaded.
  useEffect(() => {
    if (focus === 'history' && entry && !historyLoading) historyRef.current?.scrollIntoView({ block: 'nearest' });
  }, [focus, entry, historyLoading]);

  const totalDebit = (entry?.lines ?? []).reduce((acc, l) => acc + Number(l.debit ?? 0), 0);
  const totalCredit = (entry?.lines ?? []).reduce((acc, l) => acc + Number(l.credit ?? 0), 0);
  const source = sourceRefLink(entry?.sourceRef, entry?.id, back);
  const reconciledLineIds = new Set((entry?.reconciled?.reconciledLines ?? []).map((r) => r.lineId));
  const showNameColumn = (entry?.lines ?? []).some((l) => Boolean(l.entityName || l.entityType));

  // Quick keyboard open: pressing Enter inside the read-only detail modal jumps to the source form.
  useEffect(() => {
    if (!entryId || !source) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Enter' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (t && ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
      e.preventDefault();
      onClose();
      router.push(source!.href);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [entryId, source, onClose, router]);

  return (
    <Modal
      open={!!entryId}
      onClose={onClose}
      size="lg"
      confirmChanges={false}
      showReturnLink={false}
      title={entry ? `Journal Entry #${entry.entryNumber}` : 'Journal Entry'}
      footer={
        <div className="flex items-center justify-between w-full gap-2">
          <div>
            {source && (
              <Link href={source.href} onClick={onClose}>
                <Button variant="secondary" title={`Open ${source.label} (Enter)`}>
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open {source.label}
                </Button>
              </Link>
            )}
          </div>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      {loading && <div className="py-10 text-center text-navy/40 text-sm">Loading entry…</div>}

      {error && !loading && (
        <div className="py-10 text-center text-red-500 text-sm">{error}</div>
      )}

      {entry && !loading && (
        <>
          {/* Header */}
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 mb-5 text-sm">
            <div>
              <div className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Date</div>
              <div className="text-navy">{formatDate(entry.date)}</div>
            </div>
            <div>
              <div className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Status</div>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={statusTone(entry.status)}>
                  {entry.status === 'void' ? 'Voided' : entry.status.charAt(0).toUpperCase() + entry.status.slice(1)}
                </Badge>
                {entry.reconciled?.isReconciled && (
                  <Badge tone="warning" className="inline-flex items-center gap-1">
                    <Lock className="h-3 w-3" aria-hidden="true" />
                    Reconciled {formatDate(entry.reconciled.statementDate)}
                  </Badge>
                )}
                {entry.voidedAt && (
                  <span className="text-xs text-navy/40">on {formatDate(entry.voidedAt)}</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Reference</div>
              <div className="text-navy">{entry.reference ?? '—'}</div>
            </div>
            <div>
              <div className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Source</div>
              {source ? (
                <Link
                  href={source.href}
                  onClick={onClose}
                  className="inline-flex items-center gap-1 text-electric font-medium hover:underline"
                >
                  {source.label}
                  <ExternalLink className="h-3.5 w-3.5" />
                </Link>
              ) : (
                <span className="text-navy/60">
                  {entry.sourceRef === 'manual' || !entry.sourceRef ? 'Manual entry' : entry.sourceRef}
                </span>
              )}
            </div>
            <div className="col-span-2">
              <div className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Description</div>
              <div className="text-navy">{entry.description}</div>
            </div>
          </div>

          {/* Lines */}
          <Table>
            <thead>
              <tr>
                <Th>Account</Th>
                {showNameColumn && <Th>Name</Th>}
                <Th>Memo</Th>
                <Th>Class</Th>
                <Th numeric>Debit</Th>
                <Th numeric>Credit</Th>
              </tr>
            </thead>
            <tbody>
              {entry.lines.map((l) => (
                <Tr key={l.id}>
                  <Td className="text-sm">
                    <span className="font-mono text-xs text-navy/50 mr-1.5">{l.accountCode}</span>
                    {l.accountName}
                    {reconciledLineIds.has(l.id) && (
                      <span
                        className="ml-1.5 inline-flex items-center text-[11px] font-semibold text-amber-700"
                        title="Cleared in a completed bank reconciliation"
                      >
                        ✔
                      </span>
                    )}
                  </Td>
                  {showNameColumn && (
                    <Td className="text-sm text-navy/70">{l.entityName ?? l.entityType ?? ''}</Td>
                  )}
                  <Td className="text-sm text-navy/60">{l.memo ?? ''}</Td>
                  <Td className="text-sm text-navy/60">{l.className ?? ''}</Td>
                  <Td numeric className="text-sm">
                    {l.debit ? formatCurrency(l.debit) : ''}
                  </Td>
                  <Td numeric className="text-sm">
                    {l.credit ? formatCurrency(l.credit) : ''}
                  </Td>
                </Tr>
              ))}
            </tbody>
            <tfoot>
              <tr className="border-t-2 border-navy/20">
                <td className="py-2 px-4 font-bold text-navy text-sm" colSpan={showNameColumn ? 4 : 3}>
                  Totals
                </td>
                <td className="py-2 px-4 text-right tabular-nums font-bold text-navy text-sm">
                  {formatCurrency(totalDebit)}
                </td>
                <td className="py-2 px-4 text-right tabular-nums font-bold text-navy text-sm">
                  {formatCurrency(totalCredit)}
                </td>
              </tr>
            </tfoot>
          </Table>

          {/* Payments and credits applied to the entry's customer / vendor lines (F28-07) */}
          {applications.length > 0 && (
            <div className="mt-6" data-entry-applications="">
              <div className="mb-2 text-xs font-semibold text-navy/50 uppercase tracking-wide">
                Payments and credits applied
              </div>
              <div className="rounded-lg border border-navy/10 px-3 py-1">
                {applications.map((a) => (
                  <div
                    key={a.id}
                    data-application={a.id}
                    className="flex items-center gap-3 py-1.5 border-b border-navy/5 last:border-b-0 text-sm"
                  >
                    <span className="text-navy truncate">{a.label}</span>
                    <span className="text-xs text-navy/40 whitespace-nowrap">{formatDate(a.date)}</span>
                    {a.withPayment && a.kind !== 'payment' && a.kind !== 'bill_payment' && (
                      <span className="text-xs text-navy/40 whitespace-nowrap">(with a payment)</span>
                    )}
                    <span className="ml-auto tabular-nums text-navy/70">{formatCurrency(a.amount)}</span>
                    {!a.withPayment && (
                      <Button
                        variant="ghost"
                        size="sm"
                        loading={unapplying === a.id}
                        disabled={unapplying !== null}
                        onClick={() => void unapply(a)}
                      >
                        Unapply
                      </Button>
                    )}
                  </div>
                ))}
              </div>
              {applications.some((a) => a.withPayment) && (
                <p className="mt-1 text-xs text-navy/50">
                  An amount saved with a payment is changed by editing that payment in Receive Payments or Pay Bills.
                </p>
              )}
            </div>
          )}

          {/* History — QB linked-transactions tree */}
          <div ref={historyRef} className="mt-6">
            <div className="flex items-center gap-1.5 mb-2 text-xs font-semibold text-navy/50 uppercase tracking-wide">
              <History className="h-3.5 w-3.5" />
              History
            </div>
            {historyLoading && (
              <div className="py-3 text-sm text-navy/40">Loading transaction history…</div>
            )}
            {historyError && !historyLoading && (
              <div className="py-3 text-sm text-red-500">{historyError}</div>
            )}
            {history && !historyLoading && !historyError && (
              <div className="rounded-lg border border-navy/10 px-3 py-1">
                <HistoryRow node={history} depth={0} back={back} onNavigate={onClose} />
                {(history.children ?? []).length === 0 && (
                  <div className="py-1.5 text-sm text-navy/40">
                    No linked transactions.
                  </div>
                )}
              </div>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}
