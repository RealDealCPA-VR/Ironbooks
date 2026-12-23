'use client';
/**
 * The right-hand side of the Customer and Vendor Centers (QuickBooks layout): the name chosen in
 * the list on the left, its contact details and balance, and its transactions below.
 *
 * Transactions come from the standard Transaction List by Customer / by Vendor report, filtered to
 * the one name (GET /api/reports/std/transaction-list-by-*), so they match what the report shows.
 * The transaction list has the same keys as every other list (useListKeys): arrows move, Enter or
 * a double-click opens the transaction (EntryDetailModal), Ctrl+Y / Ctrl+H work on the
 * highlighted row.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MAIL_LINK_PROPS } from '@/lib/mailLink';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ChevronDown, FileText, Pencil, Plus } from 'lucide-react';
import { Badge, Button, Card, Select, Spinner } from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { HIDDEN_BALANCE_TITLE, balanceText } from '@/lib/permissions/balances';
import { LIST_ACTIVE_ATTR, navigateGuarded, quickReportHref, setActiveListRow, useListKeys } from '@/lib/shortcuts';
import { PREFILL_PATHS, stashPrefill, type PrefillKind } from '@/lib/commands/prefill';
import { usePickerKeys } from '@/lib/menuKeys';
import { sourceFormHref } from '@/lib/reports/drilldown';
import type { CellValue, StdReport, StdRow } from '@/lib/reports/types';

export type CenterKind = 'customer' | 'vendor';

export interface CenterRecord {
  id: string;
  displayName: string;
  companyName?: string | null;
  email?: string | null;
  phone?: string | null;
  /** null with `balanceHidden` when the role has no View Balance (prefsperms). */
  balance: string | null;
  balanceHidden?: boolean;
  isActive: boolean;
  termsLabel?: string | null;
}

/** The QuickBooks Center "Dates" choices (report date macros). */
export const CENTER_DATE_CHOICES = [
  { value: 'all', label: 'All' },
  { value: 'this_fiscal_year', label: 'This Fiscal Year' },
  { value: 'this_fiscal_year_to_date', label: 'This Fiscal Year-to-date' },
  { value: 'last_fiscal_year', label: 'Last Fiscal Year' },
  { value: 'this_quarter', label: 'This Quarter' },
  { value: 'last_quarter', label: 'Last Quarter' },
  { value: 'this_month', label: 'This Month' },
  { value: 'last_month', label: 'Last Month' },
] as const;

const COLUMNS: ReadonlyArray<{ key: string; header: string; money?: boolean; date?: boolean }> = [
  { key: 'type', header: 'Type' },
  { key: 'num', header: 'Num' },
  { key: 'date', header: 'Date', date: true },
  { key: 'memo', header: 'Memo' },
  { key: 'account', header: 'Account' },
  { key: 'amount', header: 'Amount', money: true },
];

/** The report URL for one name's transactions over a Center date choice. */
export function centerTransactionsUrl(kind: CenterKind, id: string, dates: string): string {
  const param = kind === 'customer' ? 'customerId' : 'vendorId';
  return `/api/reports/std/transaction-list-by-${kind}?dates=${encodeURIComponent(dates)}&${param}=${encodeURIComponent(id)}`;
}

/** The transaction rows of a by-name transaction list (headings, totals and spacers dropped). */
export function centerTransactionRows(report: StdReport): StdRow[] {
  return report.rows.filter((r) => r.kind === 'data');
}

/** Rows of the Center's name list carry their record id in this attribute. */
export const CENTER_ROW_ATTR = 'data-center-id';

const LAYOUT_KEY = 'ironbooks.centerLayout';
export type CenterLayout = 'center' | 'list';

/**
 * Center layout (name list beside the chosen name's transactions, the QuickBooks default) or the
 * full-width list with every column. The choice is kept on this computer.
 */
export function useCenterLayout(): [CenterLayout, (l: CenterLayout) => void] {
  const [layout, setLayoutState] = useState<CenterLayout>('center');
  useEffect(() => {
    try {
      if (window.localStorage.getItem(LAYOUT_KEY) === 'list') setLayoutState('list');
    } catch {
      /* storage off: keep the default */
    }
  }, []);
  const setLayout = useCallback((l: CenterLayout) => {
    setLayoutState(l);
    try {
      window.localStorage.setItem(LAYOUT_KEY, l);
    } catch {
      /* storage off: this visit only */
    }
  }, []);
  return [layout, setLayout];
}

/**
 * Which name is chosen in a Center's list: the highlighted row (arrows, type-ahead or a click move
 * it, lib/shortcuts.ts useListKeys). The first row is chosen when the list loads, as QuickBooks
 * does. Spread `ref` on an element that is always rendered around the list.
 */
export function useCenterSelection(ids: readonly string[], enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const idsKey = ids.join(',');

  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    const read = () => {
      const row = root.querySelector<HTMLElement>(`[${LIST_ACTIVE_ATTR}][${CENTER_ROW_ATTR}]`);
      if (row) setSelectedId(row.getAttribute(CENTER_ROW_ATTR));
    };
    const observer = new MutationObserver(read);
    observer.observe(root, { subtree: true, attributes: true, attributeFilter: [LIST_ACTIVE_ATTR] });
    read();
    return () => observer.disconnect();
  }, [enabled]);

  // A new list (first load, Show inactive, a name added or removed): keep the chosen name when
  // it is still there, else choose the first.
  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled) return;
    const rows = Array.from(root.querySelectorAll<HTMLElement>(`tr[${CENTER_ROW_ATTR}]`));
    if (!rows.length) {
      setSelectedId(null);
      return;
    }
    const keep = rows.find((r) => r.getAttribute(CENTER_ROW_ATTR) === selectedId) ?? rows[0];
    const list = keep.closest<HTMLElement>('[data-list]');
    if (list) setActiveListRow(list, keep, false);
    setSelectedId(keep.getAttribute(CENTER_ROW_ATTR));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, enabled]);

  return { ref, selectedId };
}

function fmtDate(v: CellValue): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return v == null ? '' : String(v);
  return `${v.slice(5, 7)}/${v.slice(8, 10)}/${v.slice(0, 4)}`;
}

function cellText(c: (typeof COLUMNS)[number], v: CellValue): string {
  if (v == null || v === '') return '';
  if (c.money) return formatCurrency(String(v));
  if (c.date) return fmtDate(v);
  return String(v);
}

export default function CenterDetail({
  kind,
  record,
  onEdit,
}: {
  kind: CenterKind;
  record: CenterRecord | null;
  onEdit: (id: string) => void;
}) {
  const router = useRouter();
  const [dates, setDates] = useState<string>('all');
  const [txnTypeFilter, setTxnTypeFilter] = useState<string>('');
  const [rows, setRows] = useState<StdRow[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [txnMenuOpen, setTxnMenuOpen] = useState(false);
  const txnMenuRef = useRef<HTMLDivElement>(null);
  const txnPicker = usePickerKeys<HTMLDivElement>();
  const listKeys = useListKeys<HTMLDivElement>();
  const recordId = record?.id ?? null;

  useEffect(() => {
    setTxnTypeFilter('');
  }, [recordId]);

  useEffect(() => {
    if (!txnMenuOpen) return;
    function onDown(e: MouseEvent) {
      if (txnMenuRef.current && !txnMenuRef.current.contains(e.target as Node)) setTxnMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        e.preventDefault();
        setTxnMenuOpen(false);
      }
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [txnMenuOpen]);

  const distinctTypes = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) {
      const t = String(r.cells.type ?? '').trim();
      if (t) set.add(t);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [rows]);

  const filteredRows = useMemo(
    () => (txnTypeFilter ? rows.filter((r) => String(r.cells.type ?? '').trim() === txnTypeFilter) : rows),
    [rows, txnTypeFilter],
  );

  useEffect(() => {
    if (!recordId) {
      setRows([]);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    api
      .get<StdReport>(centerTransactionsUrl(kind, recordId, dates))
      .then((report) => {
        if (cancelled) return;
        setRows(centerTransactionRows(report));
        setTruncated(!!report.truncated);
      })
      .catch((err) => {
        if (cancelled) return;
        setRows([]);
        setError(
          err instanceof ApiError && err.status === 403
            ? 'You do not have access to these reports, so the transactions cannot be shown.'
            : err instanceof Error
              ? err.message
              : 'Could not load the transactions.',
        );
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [kind, recordId, dates]);

  if (!record) {
    return (
      <Card className="flex min-h-[16rem] items-center justify-center p-6 text-sm text-navy/50">
        Choose a {kind} on the left to see its transactions.
      </Card>
    );
  }

  const noun = kind === 'customer' ? 'Customer' : 'Vendor';
  const newForm = kind === 'customer' ? { label: 'New Invoice', kind: 'invoice' as const } : { label: 'Enter Bill', kind: 'bill' as const };
  const go = (href: string) => navigateGuarded(href, (h) => router.push(h));

  function startPrefillForm(formKind: PrefillKind) {
    if (!record) return;
    const prefill =
      kind === 'customer'
        ? { kind: formKind, customerId: record.id, lines: [] }
        : { kind: formKind, vendorId: record.id, lines: [] };
    stashPrefill(window.sessionStorage, prefill);
    setTxnMenuOpen(false);
    go(PREFILL_PATHS[formKind]);
  }

  const moreTransactions: Array<{ label: string; onSelect: () => void }> =
    kind === 'customer'
      ? [
          { label: 'Receive Payment', onSelect: () => startPrefillForm('payment') },
          { label: 'Create Estimate', onSelect: () => startPrefillForm('estimate') },
          { label: 'Enter Sales Receipt', onSelect: () => startPrefillForm('sales_receipt') },
          {
            label: 'Create Sales Order',
            onSelect: () => {
              setTxnMenuOpen(false);
              go(`/sales-orders?new=1&customerId=${encodeURIComponent(record.id)}`);
            },
          },
          {
            label: 'Credit Memo / Refund',
            onSelect: () => {
              setTxnMenuOpen(false);
              go(`/credit-memos?new=1&customerId=${encodeURIComponent(record.id)}`);
            },
          },
        ]
      : [
          {
            label: 'Pay Bills',
            onSelect: () => {
              setTxnMenuOpen(false);
              go(`/pay-bills?vendorId=${encodeURIComponent(record.id)}`);
            },
          },
          { label: 'Write Check', onSelect: () => startPrefillForm('expense') },
          {
            label: 'Create Purchase Order',
            onSelect: () => {
              setTxnMenuOpen(false);
              go(`/purchase-orders?new=1&vendorId=${encodeURIComponent(record.id)}`);
            },
          },
          {
            label: 'Vendor Credit',
            onSelect: () => {
              setTxnMenuOpen(false);
              go(`/vendor-credits?new=1&vendorId=${encodeURIComponent(record.id)}`);
            },
          },
        ];

  return (
    <Card className="flex flex-col p-0 overflow-hidden" aria-label={`${noun} information`}>
      <div className="border-b border-slate-200 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="truncate text-lg font-semibold text-navy" data-center-name>
              {record.displayName}
            </h2>
            {record.companyName && <p className="text-sm text-navy/60">{record.companyName}</p>}
            <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-sm">
              {record.phone && (
                <>
                  <dt className="text-navy/50">Phone</dt>
                  <dd className="text-navy">{record.phone}</dd>
                </>
              )}
              {record.email && (
                <>
                  <dt className="text-navy/50">Email</dt>
                  <dd className="truncate">
                    <a href={`mailto:${record.email}`} {...MAIL_LINK_PROPS} className="text-electric hover:underline">
                      {record.email}
                    </a>
                  </dd>
                </>
              )}
              {record.termsLabel && (
                <>
                  <dt className="text-navy/50">Terms</dt>
                  <dd className="text-navy">{record.termsLabel}</dd>
                </>
              )}
            </dl>
          </div>
          <div className="text-right">
            <p className="text-xs text-navy/50">Open balance</p>
            <p
              className="text-xl font-semibold tabular-nums text-navy"
              data-center-balance
              title={record.balanceHidden ? HIDDEN_BALANCE_TITLE : undefined}
            >
              {balanceText(record.balance, formatCurrency, record.balanceHidden)}
            </p>
            {!record.isActive && <Badge tone="neutral">Inactive</Badge>}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onClick={() => onEdit(record.id)} title={`Edit ${noun.toLowerCase()} (Ctrl+E)`}>
            <Pencil className="h-3.5 w-3.5" /> Edit {noun}
          </Button>
          {record.isActive && (
            <div className="relative inline-flex" ref={txnMenuRef}>
              <Button
                size="sm"
                variant="secondary"
                className="rounded-r-none border-r-0"
                onClick={() => startPrefillForm(newForm.kind)}
                title={`${newForm.label} for this ${noun.toLowerCase()} (Ctrl+U)`}
              >
                <Plus className="h-3.5 w-3.5" /> {newForm.label}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="rounded-l-none px-2"
                aria-label="More new transactions"
                aria-haspopup="menu"
                aria-expanded={txnMenuOpen}
                onClick={() => setTxnMenuOpen((v) => !v)}
              >
                <ChevronDown className="h-3.5 w-3.5" />
              </Button>
              {txnMenuOpen && (
                <div
                  role="menu"
                  aria-label={`New ${noun.toLowerCase()} transaction`}
                  onKeyDown={txnPicker.onKeyDown}
                  className="absolute left-0 top-full mt-1 w-52 rounded-xl bg-white shadow-xl border border-slate-200 py-1 z-30"
                >
                  {moreTransactions.map((t) => (
                    <button
                      key={t.label}
                      type="button"
                      role="menuitem"
                      onClick={t.onSelect}
                      className="block w-full text-left px-3.5 py-2 text-sm text-navy hover:bg-electric/5 hover:text-electric focus:bg-electric/10 outline-none"
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <Link href={quickReportHref(kind, record.id)}>
            <Button size="sm" variant="secondary" title="QuickReport (Ctrl+Q)">
              <FileText className="h-3.5 w-3.5" /> QuickReport
            </Button>
          </Link>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 px-4 py-2">
        <h3 className="text-sm font-semibold text-navy">Transactions</h3>
        <div className="flex flex-wrap items-center gap-3">
          {distinctTypes.length > 1 && (
            <label className="flex items-center gap-1.5 text-xs text-navy/60">
              Show
              <Select
                aria-label="Transaction type"
                className="w-auto py-1 text-xs"
                value={txnTypeFilter}
                onChange={(e) => setTxnTypeFilter(e.target.value)}
              >
                <option value="">All transactions</option>
                {distinctTypes.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </Select>
            </label>
          )}
          <label className="flex items-center gap-1.5 text-xs text-navy/60">
            Dates
            <Select
              aria-label="Transaction dates"
              className="w-auto py-1 text-xs"
              value={dates}
              onChange={(e) => setDates(e.target.value)}
            >
              {CENTER_DATE_CHOICES.map((d) => (
                <option key={d.value} value={d.value}>
                  {d.label}
                </option>
              ))}
            </Select>
          </label>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-12 text-navy/40">
          <Spinner className="h-5 w-5" />
        </div>
      ) : error ? (
        <p className="p-4 text-sm text-red-600">{error}</p>
      ) : filteredRows.length === 0 ? (
        <p className="p-4 text-sm text-navy/50">No transactions for these filters.</p>
      ) : (
        <div className="max-h-[60vh] overflow-auto" aria-label="Transactions" {...listKeys}>
          <table className="w-full border-collapse text-sm">
            <thead className="sticky top-0 bg-white">
              <tr>
                {COLUMNS.map((c) => (
                  <th
                    key={c.key}
                    scope="col"
                    className={`border-b border-slate-200 px-3 py-1.5 text-xs font-semibold text-navy/55 ${c.money ? 'text-right' : 'text-left'}`}
                  >
                    {c.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filteredRows.map((r) => (
                <tr
                  key={r.id}
                  className={`border-b border-slate-100 text-navy hover:bg-electric/[.04] ${r.entryId ? 'cursor-pointer' : ''}`}
                  data-journal-entry={r.entryId ?? undefined}
                  onDoubleClick={
                    r.entryId
                      ? () => go(sourceFormHref(r.entryId!, kind === 'customer' ? '/customers' : '/vendors'))
                      : undefined
                  }
                >
                  {COLUMNS.map((c) => (
                    <td
                      key={c.key}
                      className={`whitespace-nowrap px-3 py-1 ${c.money ? 'text-right tabular-nums' : ''} ${c.key === 'memo' ? 'max-w-[14rem] truncate' : ''}`}
                    >
                      {cellText(c, r.cells[c.key] ?? null)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {truncated && (
            <p className="p-3 text-xs text-navy/60">Only the first part of the list is shown. Narrow the dates to see everything.</p>
          )}
        </div>
      )}
    </Card>
  );
}
