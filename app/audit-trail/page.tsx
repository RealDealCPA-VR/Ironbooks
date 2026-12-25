'use client';

import { useEffect, useState, useCallback } from 'react';
import Link from 'next/link';
import { FileClock, ChevronDown, ChevronRight, Copy } from 'lucide-react';
import {
  Button,
  Card,
  Input,
  Select,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  PageHeader,
  EmptyState,
  Spinner,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatDate } from '@/lib/utils';
import { localDayEndIso, localDayStartIso } from '@/lib/dates';
import { AUDIT_ENTITY_TYPE_OPTIONS, auditEntityLabel } from '@/lib/auditEntityTypes';
import { entityDrillHref } from '@/lib/entityDrillHref';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface AuditLogRow {
  id: string;
  action: string;
  entityType: string;
  entityId: string;
  actorName: string | null;
  actorId: string | null;
  createdAt: string;
  oldValues?: unknown;
  newValues?: unknown;
  llmReasoning?: string | null;
  /**
   * The entry in words, where the server gives it (lib/services/auditTrail.ts AuditLogRow.summary):
   * a person's approval of an agent's reveal ("Revealed full SSNs and tax IDs of … to agent …,
   * approved by …"), or "Details hidden …" for a reader who may not see what it was about. Left
   * out of every other entry, which shows as it always has.
   */
  summary?: string;
}

interface ListResult {
  rows: AuditLogRow[];
  total: number;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PAGE_SIZE = 25;

/** An audit entry's id (audit_logs.id is a UUID). */
const ENTRY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A message as a sentence, so the next step can follow it ("Internal server error" gets its period). */
function sentence(s: string): string {
  const t = s.trim();
  return /[.!?]$/.test(t) ? t : `${t}.`;
}

const ACTION_OPTIONS = [
  { value: '', label: 'All actions' },
  { value: 'create', label: 'Create' },
  { value: 'update', label: 'Update' },
  { value: 'delete', label: 'Delete' },
  { value: 'void', label: 'Void' },
  { value: 'llm_correction', label: 'AI Correction' },
];

// The kinds the services write (lib/auditEntityTypes.ts): a received payment is 'payment_received'
// and a bill payment 'bill_payment' (the old 'payment' choice matched nothing).
const ENTITY_TYPE_OPTIONS = [{ value: '', label: 'All entities' }, ...AUDIT_ENTITY_TYPE_OPTIONS];

const ACTION_TONES: Record<string, 'success' | 'info' | 'warning' | 'danger' | 'neutral'> = {
  create: 'success',
  update: 'info',
  delete: 'danger',
  void: 'warning',
  llm_correction: 'neutral',
};

// ---------------------------------------------------------------------------
// Entity label resolution — show document numbers / names instead of raw UUIDs.
// The audit list endpoint only carries entityType/entityId, so we resolve labels
// client-side from the corresponding list endpoints (fetched once, in parallel).
// ---------------------------------------------------------------------------

type AnyRow = Record<string, unknown>;
const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));

const LABEL_SOURCES: Record<
  string,
  { url: string; rows: (d: unknown) => AnyRow[]; label: (r: AnyRow) => string; href?: (id: string) => string }
> = {
  account: {
    url: '/api/accounts',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => `${str(r.code)} · ${str(r.name)}`,
  },
  invoice: {
    url: '/api/invoices',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => `Invoice #${str(r.refNumber || r.invoiceNumber)}`,
  },
  bill: {
    url: '/api/bills',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => (r.billNumber ? `Bill #${str(r.billNumber)}` : 'Bill'),
  },
  customer: {
    url: '/api/customers',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => str(r.displayName),
  },
  vendor: {
    url: '/api/vendors',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => str(r.displayName) || str(r.name),
  },
  employee: {
    url: '/api/employees',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => `${str(r.firstName)} ${str(r.lastName)}`.trim(),
  },
  journal_entry: {
    url: '/api/journal-entries',
    rows: (d) => ((d as { entries?: AnyRow[] })?.entries ?? []),
    label: (r) => `JE #${str(r.entryNumber)}`,
  },
  payment_received: {
    url: '/api/payments?limit=500',
    rows: (d) => ((d as { payments?: AnyRow[] })?.payments ?? []),
    label: (r) =>
      [r.customerName ? `Payment from ${str(r.customerName)}` : 'Payment', r.reference ? `#${str(r.reference)}` : '']
        .filter(Boolean)
        .join(' '),
    href: (id) => `/payments?focus=${id}`,
  },
  bill_payment: {
    url: '/api/bill-payments?limit=500',
    rows: (d) => ((d as { payments?: AnyRow[] })?.payments ?? []),
    label: (r) => (r.reference ? `Bill Payment #${str(r.reference)}` : 'Bill Payment'),
  },
  expense: {
    url: '/api/expenses?includeVoided=true',
    rows: (d) => ((d as { expenses?: AnyRow[] })?.expenses ?? []),
    label: (r) => [r.reference ? `Check/Exp #${str(r.reference)}` : 'Check/Expense', r.vendorName || r.payeeName ? `(${str(r.vendorName || r.payeeName)})` : ''].filter(Boolean).join(' '),
  },
  deposit: {
    url: '/api/deposits',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => (r.accountName ? `Deposit to ${str(r.accountName)}` : 'Deposit'),
  },
  credit_memo: {
    url: '/api/credit-memos',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => `Credit Memo #${str(r.refNumber || r.memoNumber)}`,
  },
  vendor_credit: {
    url: '/api/vendor-credits',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => (r.refNumber ? `Vendor Credit #${str(r.refNumber)}` : 'Vendor Credit'),
  },
  sales_receipt: {
    url: '/api/sales-receipts',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: (r) => `Sales Receipt #${str(r.refNumber || r.receiptNumber)}`,
  },
  transfer: {
    url: '/api/transfers',
    rows: (d) => (Array.isArray(d) ? (d as AnyRow[]) : []),
    label: () => 'Transfer',
  },
};

/** key: `${entityType}:${entityId}` -> human label */
type LabelMap = Map<string, { label: string; href?: string }>;

async function buildLabelMap(): Promise<LabelMap> {
  const map: LabelMap = new Map();
  await Promise.allSettled(
    Object.entries(LABEL_SOURCES).map(async ([type, source]) => {
      const data = await api.get<unknown>(source.url);
      for (const row of source.rows(data)) {
        if (typeof row.id !== 'string') continue;
        const label = source.label(row);
        if (!label) continue;
        map.set(`${type}:${row.id}`, {
          label,
          href: source.href?.(row.id) ?? entityDrillHref(type, row.id, '/audit-trail') ?? undefined,
        });
      }
    }),
  );
  return map;
}

function copyId(id: string) {
  navigator.clipboard
    ?.writeText(id)
    .then(() => toast('Record ID copied to clipboard', 'info'))
    .catch(() => toast('Could not copy ID', 'danger'));
}

// ---------------------------------------------------------------------------
// Helper: JSON diff viewer
// ---------------------------------------------------------------------------

function JsonDiff({ label, value }: { label: string; value: unknown }) {
  if (value === null || value === undefined) return null;
  return (
    <div className="mb-3">
      <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">{label}</p>
      <pre className="text-xs bg-slate-50 border border-slate-200 rounded-lg p-3 overflow-x-auto text-navy/80 whitespace-pre-wrap break-words">
        {JSON.stringify(value, null, 2)}
      </pre>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Expandable row component
// ---------------------------------------------------------------------------

function AuditRow({
  row,
  entityLabels,
  startOpen = false,
  focused = false,
}: {
  row: AuditLogRow;
  entityLabels: LabelMap;
  /** Open from the start: `row` is the full entry (from the detail endpoint). */
  startOpen?: boolean;
  /** The entry the address names (?id=): marked so the eye finds it. */
  focused?: boolean;
}) {
  const [expanded, setExpanded] = useState(startOpen);
  const [detail, setDetail] = useState<AuditLogRow | null>(startOpen ? row : null);
  const [loading, setLoading] = useState(false);

  async function toggleExpand() {
    if (!expanded && !detail) {
      setLoading(true);
      try {
        // The list endpoint trims oldValues/newValues for performance, so fetch the full
        // record from the detail endpoint when the row doesn't already carry them.
        if (row.oldValues !== undefined || row.newValues !== undefined) {
          setDetail(row);
        } else {
          const full = await api.get<AuditLogRow>(`/api/audit-trail/${row.id}`);
          setDetail(full);
        }
      } catch (err) {
        // A read that failed is not an entry with nothing recorded: the row stays closed, the
        // reason is said, and clicking it again asks again.
        toast(err instanceof ApiError ? err.message : 'The details could not be loaded. Click the row to try again.', 'danger');
        setLoading(false);
        return;
      }
      setLoading(false);
    }
    setExpanded((v) => !v);
  }

  const actionTone = ACTION_TONES[row.action] ?? 'neutral';
  const actionLabel =
    ACTION_OPTIONS.find((o) => o.value === row.action)?.label ?? row.action;
  const dateStr = formatDate(row.createdAt);
  const timeStr = formatDate(row.createdAt, 'HH:mm:ss');

  const shownDetail = detail ?? row;
  const entity = entityLabels.get(`${row.entityType}:${row.entityId}`);
  const fallbackHref =
    entity?.href ??
    (row.entityType === 'payment_received'
      ? `/payments?focus=${row.entityId}`
      : entityDrillHref(row.entityType, row.entityId, '/audit-trail'));
  // The server's own words for the entry, as text (never markup): the list's, or the full entry's.
  const summary = shownDetail.summary || row.summary || '';

  return (
    <>
      <Tr
        className={`cursor-pointer select-none${focused ? ' bg-electric/5' : ''}`}
        onClick={toggleExpand}
        data-audit-row={row.id}
        data-focused={focused ? 'true' : undefined}
      >
        <Td className="w-6 pr-0">
          {expanded ? (
            <ChevronDown className="h-3.5 w-3.5 text-navy/40" />
          ) : (
            <ChevronRight className="h-3.5 w-3.5 text-navy/40" />
          )}
        </Td>
        <Td className="tabular-nums text-xs text-navy/60 whitespace-nowrap">
          <span className="block">{dateStr}</span>
          <span className="block text-navy/40">{timeStr}</span>
        </Td>
        <Td>
          <span className="text-sm text-navy/80">{row.actorName ?? <em className="text-navy/40">System</em>}</span>
        </Td>
        <Td>
          <Badge tone={actionTone}>{actionLabel}</Badge>
        </Td>
        <Td>
          <span className="text-sm font-medium text-navy">
            {auditEntityLabel(row.entityType)}
          </span>
        </Td>
        <Td>
          {entity ? (
            fallbackHref ? (
              <Link
                href={fallbackHref}
                onClick={(e) => e.stopPropagation()}
                className="text-sm font-medium text-electric hover:underline"
              >
                {entity.label}
              </Link>
            ) : (
              <span className="text-sm text-navy/80">{entity.label}</span>
            )
          ) : (
            <span className="inline-flex items-center gap-2">
              {fallbackHref && (
                <Link
                  href={fallbackHref}
                  onClick={(e) => e.stopPropagation()}
                  className="text-sm font-medium text-electric hover:underline"
                >
                  Open {auditEntityLabel(row.entityType)}
                </Link>
              )}
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  copyId(row.entityId);
                }}
                title="Copy record ID"
                className="inline-flex items-center gap-1 text-xs text-navy/50 hover:text-navy"
              >
                <Copy className="h-3 w-3" />
                Copy ID
              </button>
            </span>
          )}
          {summary && (
            <span className="mt-0.5 block text-xs text-navy/60" data-audit-summary="">
              {summary}
            </span>
          )}
        </Td>
      </Tr>

      {expanded && (
        <tr>
          <td colSpan={6} className="px-4 pb-4 pt-0 bg-slate-50/80 border-b border-slate-100">
            <div className="rounded-xl border border-slate-200 bg-white p-4 mt-1">
              {loading ? (
                <div className="flex items-center gap-2 text-sm text-navy/40">
                  <Spinner className="h-4 w-4" /> Loading details...
                </div>
              ) : (
                <>
                  {summary && (
                    <p className="mb-3 text-sm font-medium text-navy" data-audit-summary-detail="">
                      {summary}
                    </p>
                  )}
                  {shownDetail.oldValues == null && shownDetail.newValues == null ? (
                    <p className="text-sm text-navy/40 italic">No value snapshot recorded.</p>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <JsonDiff label="Before" value={shownDetail.oldValues ?? null} />
                      <JsonDiff label="After" value={shownDetail.newValues ?? null} />
                    </div>
                  )}
                  {shownDetail.llmReasoning && (
                    <div className="mt-3">
                      <p className="text-xs font-semibold text-navy/50 uppercase tracking-wide mb-1">
                        AI Reasoning
                      </p>
                      <p className="text-sm text-navy/70 bg-gold/10 border border-gold/20 rounded-lg p-3">
                        {shownDetail.llmReasoning}
                      </p>
                    </div>
                  )}
                </>
              )}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function AuditTrailPage() {
  const [rows, setRows] = useState<AuditLogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(0);

  // Human labels for entity references (entityType:entityId -> document number / name).
  const [entityLabels, setEntityLabels] = useState<LabelMap>(new Map());

  // The entry an address names (?id=, e.g. the Agents tab's Activity links): opened at the top,
  // expanded and scrolled to, above the whole trail. Not found (or not one this person may see):
  // said once, and the trail is shown as usual. Any other failure (a dropped connection, a server
  // error) is said in its own words with Try again, never as "not found", since the entry may well
  // be there. A row of the trail is marked only once the entry itself has loaded.
  const [focusId, setFocusId] = useState<string | null>(null);
  const [focused, setFocused] = useState<AuditLogRow | null>(null);
  const [focusMissing, setFocusMissing] = useState(false);
  const [focusError, setFocusError] = useState('');
  const [focusTry, setFocusTry] = useState(0);

  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('id');
    if (!id) return;
    setFocusId(id);
    setFocusError('');
    // Every entry's id has this form; any other text names no entry at all, so it is "not found"
    // without asking (the server cannot even look one up, and would answer with an error).
    if (!ENTRY_ID.test(id)) {
      setFocusMissing(true);
      return;
    }
    let cancelled = false;
    api
      .get<AuditLogRow>(`/api/audit-trail/${encodeURIComponent(id)}`)
      .then((r) => {
        if (!cancelled) setFocused(r);
      })
      .catch((err) => {
        if (cancelled) return;
        // Not there, or about records this person may not see (the server answers both alike).
        if (err instanceof ApiError && (err.status === 404 || err.status === 403)) setFocusMissing(true);
        // Anything else (no connection, a busy file, a server error): the entry may well be there.
        else setFocusError(sentence(err instanceof Error && err.message ? err.message : 'The entry could not be loaded.'));
      });
    return () => {
      cancelled = true;
    };
  }, [focusTry]);

  useEffect(() => {
    if (focused) document.querySelector('[data-audit-focus]')?.scrollIntoView({ block: 'start' });
  }, [focused]);

  // Filters
  const [filterAction, setFilterAction] = useState('');
  const [filterEntityType, setFilterEntityType] = useState('');
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');

  const totalPages = Math.ceil(total / PAGE_SIZE);

  const fetchLogs = useCallback(async (currentPage: number) => {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (filterAction) params.set('action', filterAction);
      if (filterEntityType) params.set('entityType', filterEntityType);
      // Local start / end of the picked days (audit timestamps are real instants).
      const fromIso = localDayStartIso(filterFrom);
      const toIso = localDayEndIso(filterTo);
      if (fromIso) params.set('from', fromIso);
      if (toIso) params.set('to', toIso);
      params.set('limit', String(PAGE_SIZE));
      params.set('offset', String(currentPage * PAGE_SIZE));

      const result = await api.get<ListResult>(`/api/audit-trail?${params.toString()}`);
      setRows(result.rows);
      setTotal(result.total);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Failed to load audit trail', 'danger');
    } finally {
      setLoading(false);
    }
  }, [filterAction, filterEntityType, filterFrom, filterTo]);

  // Single fetch effect: filter changes recreate fetchLogs (and reset the page in
  // their handlers), page changes re-run it — exactly one request per change.
  useEffect(() => {
    fetchLogs(page);
  }, [page, fetchLogs]);

  // Entity labels load once, in parallel, and tolerate partial failures.
  useEffect(() => {
    let cancelled = false;
    buildLabelMap().then((map) => {
      if (!cancelled) setEntityLabels(map);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  /** Update a filter and jump back to the first page (one fetch via the effect). */
  function applyFilter(setter: (v: string) => void) {
    return (value: string) => {
      setPage(0);
      setter(value);
    };
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Audit Trail"
        icon={FileClock}
        action={
          <span className="text-sm text-navy/50">
            {total.toLocaleString()} event{total !== 1 ? 's' : ''}
          </span>
        }
      />

      {/* ---- Filters ---- */}
      <Card data-filter-form="" className="p-4 mb-6">
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 items-end">
          <div>
            <Label htmlFor="filterAction">Action</Label>
            <Select
              id="filterAction"
              value={filterAction}
              onChange={(e) => applyFilter(setFilterAction)(e.target.value)}
            >
              {ACTION_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <Label htmlFor="filterEntityType">Entity Type</Label>
            <Select
              id="filterEntityType"
              value={filterEntityType}
              onChange={(e) => applyFilter(setFilterEntityType)(e.target.value)}
            >
              {ENTITY_TYPE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </Select>
          </div>

          <div>
            <Label htmlFor="filterFrom">From Date</Label>
            <Input
              id="filterFrom"
              type="date"
              value={filterFrom}
              onChange={(e) => applyFilter(setFilterFrom)(e.target.value)}
            />
          </div>

          <div>
            <Label htmlFor="filterTo">To Date</Label>
            <Input
              id="filterTo"
              type="date"
              value={filterTo}
              onChange={(e) => applyFilter(setFilterTo)(e.target.value)}
            />
          </div>
        </div>

        <div className="flex justify-end mt-4 gap-2">
          <Button
            variant="secondary"
            onClick={() => {
              setPage(0);
              setFilterAction('');
              setFilterEntityType('');
              setFilterFrom('');
              setFilterTo('');
            }}
          >
            Clear
          </Button>
        </div>
      </Card>

      {/* ---- The entry the address names (?id=) ---- */}
      {focusId && (focused || focusMissing || focusError) && (
        <Card className="mb-6" data-audit-focus={focusId}>
          <div className="flex items-center justify-between gap-2 px-4 pt-4">
            <p className="text-sm font-semibold text-navy">
              {focused ? 'The entry you opened' : focusMissing ? 'Entry not found' : 'The entry could not be opened'}
            </p>
            <div className="flex gap-2">
              {!focused && !focusMissing && (
                <Button variant="secondary" size="sm" onClick={() => setFocusTry((n) => n + 1)}>
                  Try again
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setFocusId(null);
                  setFocused(null);
                  setFocusMissing(false);
                  setFocusError('');
                  window.history.replaceState(null, '', window.location.pathname);
                }}
              >
                Close
              </Button>
            </div>
          </div>
          {focused ? (
            <Table>
              <tbody>
                <AuditRow row={focused} entityLabels={entityLabels} startOpen focused />
              </tbody>
            </Table>
          ) : focusMissing ? (
            <p className="px-4 pb-4 pt-1 text-sm text-navy/60">
              That entry is not in this company&apos;s audit trail, or it is about records you may not see. The whole trail is below.
            </p>
          ) : (
            <p className="px-4 pb-4 pt-1 text-sm text-red-600" data-audit-focus-error="">
              {focusError} Try again, or find the entry in the trail below.
            </p>
          )}
        </Card>
      )}

      {/* ---- Table ---- */}
      <Card>
        {loading ? (
          <div className="flex items-center justify-center gap-2 p-12 text-navy/40 text-sm">
            <Spinner className="h-4 w-4" /> Loading audit trail...
          </div>
        ) : rows.length === 0 ? (
          <EmptyState
            icon={FileClock}
            title="No audit events found"
            message="No audit log entries match your filters."
          />
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th className="w-6" />
                  <Th>Date / Time</Th>
                  <Th>User</Th>
                  <Th>Action</Th>
                  <Th>Entity Type</Th>
                  <Th>Record</Th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <AuditRow key={row.id} row={row} entityLabels={entityLabels} focused={focused !== null && row.id === focused.id} />
                ))}
              </tbody>
            </Table>

            {/* ---- Pagination ---- */}
            {totalPages > 1 && (
              <div className="flex items-center justify-between px-4 py-3 border-t border-slate-100">
                <p className="text-sm text-navy/50">
                  Page {page + 1} of {totalPages} &mdash;{' '}
                  {(page * PAGE_SIZE + 1).toLocaleString()}
                  {' – '}
                  {Math.min((page + 1) * PAGE_SIZE, total).toLocaleString()} of{' '}
                  {total.toLocaleString()}
                </p>
                <div className="flex gap-2">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setPage((p) => Math.max(0, p - 1))}
                    disabled={page === 0}
                  >
                    Previous
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
                    disabled={page >= totalPages - 1}
                  >
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>
    </main>
  );
}
