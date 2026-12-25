'use client';
/**
 * <TransactionDrawer> — dockable Quick-Peek Transaction Drawer & Modal inspector.
 *
 * Inspects full transaction details, balanced journal lines, reconciled badges, applied payments,
 * and linked transaction history (`GET /api/journal-entries/:id` + `/history`), PLUS:
 *  - Inline quick **Reclassify Account / Class** per eligible line (`POST /api/accountant/reclassify`)
 *    without closing the drawer or losing scroll position on the report/register underneath;
 *  - **Open Full Source Form** (`sourceRefLink`) and **Pop out** to a new window (`tearOffWindow`);
 *  - **Dock Mode toggle** ("Side panel" vs "Modal") persisted via `useInspectMode()` (`ib-inspect-mode`
 *    cookie + `localStorage` fallback);
 *  - Emits `emitCrossWindowDataChange()` and invokes `onMutated?.()` on any mutation (reclassify or
 *    unapply) so live reports and registers recalculate in-place across all open windows.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ArrowLeftRight,
  CornerDownRight,
  ExternalLink,
  History,
  Lock,
  Maximize2,
  PanelRight,
  Pencil,
} from 'lucide-react';
import { Badge, Button, Modal, Select, Table, Td, Th, Tr, toast, toastError } from '@/components/ui';
import { SideDrawer } from '@/components/SideDrawer';
import { AccountSelect } from '@/components/AccountSelect';
import { sourceRefLink } from '@/components/EntryDetailModal';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import { api, ApiError } from '@/lib/client';
import { emitCrossWindowDataChange } from '@/lib/crossWindowSync';
import { formatDate } from '@/lib/format';
import { formatCurrency } from '@/lib/money';
import { subledgerAccountReason } from '@/lib/registerEntryPlan';
import { withBackHref } from '@/lib/returnNav';
import { canDo, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { tearOffWindow } from '@/lib/windowList';

// ---------------------------------------------------------------------------
// Persisted inspect mode ("Side panel" vs "Modal")
// ---------------------------------------------------------------------------

export type InspectMode = 'drawer' | 'modal';

export const INSPECT_MODE_COOKIE = 'ib-inspect-mode';
const INSPECT_MODE_EVENT = 'ib-inspect-mode-change';

export function parseInspectMode(raw: string | null | undefined): InspectMode {
  return raw === 'modal' ? 'modal' : 'drawer';
}

export function readInspectMode(): InspectMode {
  if (typeof document !== 'undefined') {
    try {
      const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${INSPECT_MODE_COOKIE}=([^;]*)`));
      if (m) return parseInspectMode(decodeURIComponent(m[1]));
    } catch {
      /* ignore cookie read errors */
    }
  }
  if (typeof window !== 'undefined') {
    try {
      const stored = window.localStorage?.getItem(INSPECT_MODE_COOKIE);
      if (stored) return parseInspectMode(stored);
    } catch {
      /* ignore storage errors */
    }
  }
  return 'drawer';
}

export function writeInspectMode(mode: InspectMode): void {
  const clean: InspectMode = parseInspectMode(mode);
  if (typeof document !== 'undefined') {
    try {
      document.cookie = `${INSPECT_MODE_COOKIE}=${encodeURIComponent(clean)}; path=/; max-age=31536000; SameSite=Lax`;
    } catch {
      /* ignore */
    }
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage?.setItem(INSPECT_MODE_COOKIE, clean);
    } catch {
      /* ignore */
    }
    try {
      window.dispatchEvent(new CustomEvent(INSPECT_MODE_EVENT, { detail: { mode: clean } }));
    } catch {
      /* ignore */
    }
  }
}

/**
 * Persisted preference for inspecting transactions ("drawer" = docked right-hand Side panel,
 * "modal" = centered Modal). Stored in `ib-inspect-mode` cookie + localStorage fallback.
 */
export function useInspectMode(): [InspectMode, (mode: InspectMode) => void] {
  const [mode, setModeState] = useState<InspectMode>('drawer');

  useEffect(() => {
    const sync = () => setModeState(readInspectMode());
    sync();
    window.addEventListener(INSPECT_MODE_EVENT, sync);
    return () => window.removeEventListener(INSPECT_MODE_EVENT, sync);
  }, []);

  const setMode = useCallback((next: InspectMode) => {
    writeInspectMode(next);
    setModeState(parseInspectMode(next));
  }, []);

  return [mode, setMode];
}

// ---------------------------------------------------------------------------
// Types (mirror GET /api/journal-entries/[id], /history, /api/accounts, /classes)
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

interface LinkedTransaction {
  kind: string;
  id: string;
  label: string;
  date: string;
  amount: string;
  route: string;
  children?: LinkedTransaction[];
}

interface EntryApplication {
  id: string;
  kind: string;
  amount: string;
  date: string;
  label: string;
  withPayment: boolean;
  side: 'ar' | 'ap';
}

interface AccountOption {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isActive?: boolean;
}

interface ClassOption {
  id: string;
  name: string;
  isActive?: boolean;
}

interface ReclassifyResponse {
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated?: number;
  skipped?: Array<{ lineId: string; entryNumber: number; reason: string; code: string }>;
}

const APPLICATION_ROUTES = {
  ar: '/api/payments/journal-items',
  ap: '/api/bill-payments/journal-items',
} as const;

/** Mirror of control accounts excluded from account-level reclassification (lib/services/accountant/reclassify.ts). */
const CONTROL_SUBTYPES = new Set([
  'checking',
  'savings',
  'bank',
  'cash',
  'accounts_receivable',
  'accounts_payable',
  'credit_card',
  'inventory',
  'undeposited_funds',
  'non_posting',
]);
const CONTROL_TYPES = new Set(['bank', 'credit_card', 'accounts_receivable', 'accounts_payable']);
const CONTROL_CODES = new Set([
  '1000',
  '1010',
  '1050',
  '1200',
  '1250',
  '1300',
  '2000',
  '2050',
  '2100',
  '2200',
  '2300',
]);

export function isControlAccount(
  a: { code?: string | null; type?: string | null; subtype?: string | null; name?: string | null } | undefined,
): boolean {
  if (!a) return false;
  if (a.type && CONTROL_TYPES.has(a.type)) return true;
  if (a.subtype && CONTROL_SUBTYPES.has(a.subtype)) return true;
  if (a.code && CONTROL_CODES.has(a.code.trim())) return true;
  if (a.type) {
    const typed = { type: a.type, subtype: a.subtype ?? null, name: a.name ?? null };
    if (isBankAccount(typed) || isCreditCardAccount(typed) || Boolean(subledgerAccountReason(typed))) {
      return true;
    }
  }
  return false;
}

function statusTone(status: string): 'success' | 'void' | 'neutral' {
  if (status === 'posted') return 'success';
  if (status === 'void') return 'void';
  return 'neutral';
}

export interface TransactionDrawerProps {
  /** Journal entry ID to inspect; null hides the drawer/modal. */
  entryId: string | null;
  onClose: () => void;
  /** Optional focus section ('journal' default, or 'history' to scroll to linked history). */
  focus?: 'journal' | 'history';
  /** Return URL carried onto "Open <source>" links (e.g. the report or register). */
  back?: string | null;
  /** Called after any in-place mutation (reclassify / unapply) so callers refresh live totals. */
  onMutated?: () => void;
  /** Optional explicit override of the persisted dock mode. */
  mode?: InspectMode;
}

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
        className="flex items-center gap-3 border-b border-navy/5 py-1.5 text-sm last:border-b-0"
        style={{ paddingLeft: `${depth * 18}px` }}
      >
        {depth > 0 && <CornerDownRight className="h-3.5 w-3.5 shrink-0 text-navy/30" aria-hidden="true" />}
        <Link
          href={withBackHref(node.route, back)}
          onClick={onNavigate}
          className="truncate font-medium text-electric hover:underline"
          title={node.label}
        >
          {node.label}
        </Link>
        <span className="whitespace-nowrap text-xs text-navy/45">{formatDate(node.date)}</span>
        <span className="ml-auto tabular-nums text-navy/75">{formatCurrency(node.amount)}</span>
      </div>
      {(node.children ?? []).map((c) => (
        <HistoryRow key={`${c.kind}:${c.id}`} node={c} depth={depth + 1} back={back} onNavigate={onNavigate} />
      ))}
    </>
  );
}

export function TransactionDrawer({
  entryId,
  onClose,
  focus = 'journal',
  back,
  onMutated,
  mode: modeOverride,
}: TransactionDrawerProps) {
  const router = useRouter();
  const { me } = useMe(Boolean(entryId));
  const canReclassify = canDo(me, 'accounting', 'modify');
  const prefs = usePreferences(Boolean(entryId));
  const [persistedMode, setPersistedMode] = useInspectMode();
  const mode = modeOverride ?? persistedMode;

  const [entry, setEntry] = useState<EntryDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [history, setHistory] = useState<LinkedTransaction | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyRef = useRef<HTMLDivElement>(null);

  const [applications, setApplications] = useState<EntryApplication[]>([]);
  const [unapplying, setUnapplying] = useState<string | null>(null);

  // Inline Reclassify state (loaded lazily once the drawer opens)
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [classes, setClasses] = useState<ClassOption[]>([]);
  const [lookupsLoaded, setLookupsLoaded] = useState(false);
  const [editingLineId, setEditingLineId] = useState<string | null>(null);
  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetClassMode, setTargetClassMode] = useState<'keep' | 'clear' | string>('keep');
  const [reclassifying, setReclassifying] = useState(false);

  const loadEntry = useCallback(async (id: string): Promise<EntryDetail> => {
    const data = await api.get<{ entry: EntryDetail }>(`/api/journal-entries/${id}`);
    return data.entry;
  }, []);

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
          .catch(() => [] as EntryApplication[]),
      ),
    );
    return lists.flat();
  }, []);

  // Load entry + linked history whenever entryId changes.
  useEffect(() => {
    setEditingLineId(null);
    setTargetAccountId('');
    setTargetClassMode('keep');
    if (!entryId) {
      setEntry(null);
      setError(null);
      setHistory(null);
      setHistoryError(null);
      setApplications([]);
      return;
    }

    let cancelled = false;
    setLoading(true);
    setError(null);
    setEntry(null);
    loadEntry(entryId)
      .then((e) => {
        if (!cancelled) setEntry(e);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof ApiError ? err.message : 'Failed to load journal entry.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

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
          setHistoryError(err instanceof ApiError ? err.message : 'Failed to load transaction history.');
        }
      })
      .finally(() => {
        if (!cancelled) setHistoryLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [entryId, loadEntry]);

  // Load A/R & A/P applications when entry loads.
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

  // Lazily fetch accounts + classes once when the drawer opens for users who can reclassify.
  useEffect(() => {
    if (!entryId || !canReclassify || lookupsLoaded) return;
    let cancelled = false;
    Promise.all([
      api.get<AccountOption[]>('/api/accounts').catch(() => [] as AccountOption[]),
      api.get<ClassOption[]>('/api/classes').catch(() => [] as ClassOption[]),
    ]).then(([accts, cls]) => {
      if (cancelled) return;
      setAccounts(Array.isArray(accts) ? accts : []);
      setClasses(Array.isArray(cls) ? cls : []);
      setLookupsLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [entryId, canReclassify, lookupsLoaded]);

  useEffect(() => {
    if (focus === 'history' && entry && !historyLoading) {
      historyRef.current?.scrollIntoView({ block: 'nearest' });
    }
  }, [focus, entry, historyLoading]);

  const accountById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const activeClasses = useMemo(() => classes.filter((c) => c.isActive !== false), [classes]);
  const reconciledLineIds = useMemo(
    () => new Set((entry?.reconciled?.reconciledLines ?? []).map((r) => r.lineId)),
    [entry],
  );
  const totalDebit = useMemo(
    () => (entry?.lines ?? []).reduce((acc, l) => acc + Number(l.debit ?? 0), 0),
    [entry],
  );
  const totalCredit = useMemo(
    () => (entry?.lines ?? []).reduce((acc, l) => acc + Number(l.credit ?? 0), 0),
    [entry],
  );
  const source = sourceRefLink(entry?.sourceRef, entry?.id, back);
  const showNameColumn = (entry?.lines ?? []).some((l) => Boolean(l.entityName || l.entityType));
  const showClassPicker = prefs.company.classTrackingEnabled || activeClasses.length > 0;

  const showReclassifyCol = canReclassify && entry?.status === 'posted';

  // Enter jumps to full source form when not editing a line inline.
  // In non-blocking drawer mode, only act when focus is inside the drawer and no Modal is stacked
  // above it — never hijack Enter on an underlying report/register row.
  useEffect(() => {
    if (!entryId || !source || editingLineId) return;
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Enter' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      if (mode === 'drawer') {
        if (document.querySelector('[data-modal]') || !t?.closest('[data-side-drawer]')) return;
      }
      if (t && ['A', 'BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(t.tagName)) return;
      e.preventDefault();
      onClose();
      router.push(source!.href);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [entryId, source, editingLineId, mode, onClose, router]);

  function openReclassifyLine(line: EntryLine) {
    if (editingLineId === line.id) {
      setEditingLineId(null);
      return;
    }
    setEditingLineId(line.id);
    setTargetAccountId('');
    setTargetClassMode('keep');
  }

  async function applyReclassify(line: EntryLine) {
    if (!entry) return;
    const acctId = targetAccountId || undefined;
    const clsId =
      targetClassMode === 'clear' ? null : targetClassMode !== 'keep' ? targetClassMode : undefined;
    if (!acctId && clsId === undefined) return;

    setReclassifying(true);
    try {
      const body: Record<string, unknown> = {
        lineIds: [line.id],
        mode: 'all',
        ...(acctId ? { newAccountId: acctId } : {}),
        ...(clsId !== undefined ? { newClassId: clsId } : {}),
      };
      const res = await api.post<ReclassifyResponse>('/api/accountant/reclassify', body);
      if (res.linesChanged > 0) {
        toast('Line reclassified. Press Ctrl+Z to undo.', 'success');
        setEditingLineId(null);
        setTargetAccountId('');
        setTargetClassMode('keep');
        // Refresh the entry in-place so the drawer stays open with updated accounts/classes.
        const refreshed = await loadEntry(entry.id).catch(() => null);
        if (refreshed) setEntry(refreshed);
        emitCrossWindowDataChange('transaction-drawer:reclassify');
        onMutated?.();
      } else if (res.skipped?.length) {
        toast(res.skipped[0].reason || 'That line cannot be reclassified.', 'info');
      }
    } catch (err) {
      toastError(err, 'Could not reclassify this line.');
    } finally {
      setReclassifying(false);
    }
  }

  async function unapply(a: EntryApplication) {
    if (!entry) return;
    setUnapplying(a.id);
    try {
      await api.post(APPLICATION_ROUTES[a.side], { action: 'unapply', applicationId: a.id });
      toast(`${formatCurrency(a.amount)} unapplied from ${a.label}.`, 'success');
      setApplications(await loadApplications(entry));
      emitCrossWindowDataChange('transaction-drawer:unapply');
      onMutated?.();
    } catch (err) {
      toastError(err, 'Could not unapply it.');
    } finally {
      setUnapplying(null);
    }
  }

  const titleText = entry ? `Journal Entry #${entry.entryNumber}` : 'Transaction Details';

  const modeToggleButton = !modeOverride ? (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      onClick={() => setPersistedMode(mode === 'drawer' ? 'modal' : 'drawer')}
      aria-label={mode === 'drawer' ? 'Switch to modal view' : 'Switch to side panel view'}
      title={mode === 'drawer' ? 'Switch to centered modal' : 'Dock as right-hand side panel'}
      className="px-2 py-1 text-xs text-navy/70"
    >
      {mode === 'drawer' ? (
        <>
          <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Modal</span>
        </>
      ) : (
        <>
          <PanelRight className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Side panel</span>
        </>
      )}
    </Button>
  ) : null;

  const footerContent = (
    <div className="flex w-full flex-wrap items-center justify-between gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {source && (
          <>
            <Link href={source.href} onClick={onClose}>
              <Button variant="secondary" size="sm" title={`Open ${source.label} (Enter)`}>
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                Open {source.label}
              </Button>
            </Link>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => void tearOffWindow(source.href, source.label)}
              title={`Pop out ${source.label} in a new window`}
              aria-label={`Pop out ${source.label} in a new window`}
            >
              Pop out
            </Button>
          </>
        )}
      </div>
      <div className="flex items-center gap-2">
        {mode === 'modal' && modeToggleButton}
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      </div>
    </div>
  );

  const bodyContent = (
    <>
      {loading && <div className="py-10 text-center text-sm text-navy/45">Loading transaction…</div>}

      {error && !loading && <div className="py-10 text-center text-sm text-red-500">{error}</div>}

      {entry && !loading && (
        <div className="space-y-5">
          {/* Header metadata */}
          <div className="grid grid-cols-2 gap-x-5 gap-y-3 rounded-xl border border-slate-200/80 bg-slate-50/60 p-3.5 text-sm">
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Date</div>
              <div className="font-medium text-navy">{formatDate(entry.date)}</div>
            </div>
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Status</div>
              <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
                <Badge tone={statusTone(entry.status)}>
                  {entry.status === 'void'
                    ? 'Voided'
                    : entry.status.charAt(0).toUpperCase() + entry.status.slice(1)}
                </Badge>
                {entry.reconciled?.isReconciled && (
                  <Badge tone="warning" className="inline-flex items-center gap-1">
                    <Lock className="h-3 w-3" aria-hidden="true" />
                    Reconciled {formatDate(entry.reconciled.statementDate)}
                  </Badge>
                )}
                {entry.voidedAt && (
                  <span className="text-xs text-navy/45">on {formatDate(entry.voidedAt)}</span>
                )}
              </div>
            </div>
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Reference</div>
              <div className="text-navy">{entry.reference ?? '—'}</div>
            </div>
            <div>
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Source</div>
              {source ? (
                <Link
                  href={source.href}
                  onClick={onClose}
                  className="inline-flex items-center gap-1 font-medium text-electric hover:underline"
                >
                  {source.label}
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              ) : (
                <span className="text-navy/60">
                  {entry.sourceRef === 'manual' || !entry.sourceRef ? 'Manual entry' : entry.sourceRef}
                </span>
              )}
            </div>
            <div className="col-span-2">
              <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Description</div>
              <div className="text-navy">{entry.description}</div>
            </div>
          </div>

          {/* Balanced journal lines + quick inline Reclassify */}
          <div>
            <div className="mb-2 flex items-center justify-between gap-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-navy/50">Journal Lines</div>
              {showReclassifyCol && (
                <span className="inline-flex items-center gap-1 text-[11px] text-navy/45">
                  <ArrowLeftRight className="h-3 w-3" aria-hidden="true" />
                  Click Reclassify on an eligible line to move in-place
                </span>
              )}
            </div>
            <div className="overflow-hidden rounded-xl border border-slate-200">
              <Table listKeys={false}>
                <thead>
                  <tr className="bg-slate-50/80">
                    <Th className="px-3 py-2">Account</Th>
                    {showNameColumn && <Th className="px-2 py-2">Name</Th>}
                    <Th numeric className="px-2 py-2">Debit</Th>
                    <Th numeric className="px-2 py-2">Credit</Th>
                    {showReclassifyCol && <Th className="w-20 px-2 py-2 text-right">Edit</Th>}
                  </tr>
                </thead>
                <tbody>
                  {entry.lines.map((l) => {
                    const acct = accountById.get(l.accountId);
                    const isLineReconciled = reconciledLineIds.has(l.id);
                    const isLineControl = isControlAccount({
                      code: l.accountCode,
                      type: acct?.type,
                      subtype: acct?.subtype,
                      name: acct?.name ?? l.accountName,
                    });
                    const canAccountReclassify = showReclassifyCol && !isLineReconciled && !isLineControl;
                    const canClassReclassify = showReclassifyCol && !isLineControl && (showClassPicker || Boolean(l.classId));
                    const canEditLine = canAccountReclassify || canClassReclassify;
                    const isEditing = showReclassifyCol && editingLineId === l.id;

                    const targetChoices = accounts
                      .filter((a) => a.isActive !== false && !isControlAccount(a) && a.id !== l.accountId)
                      .map((a) => ({
                        id: a.id,
                        label: a.code ? `${a.code} · ${a.name}` : a.name,
                        terms: [a.code, a.name].filter(Boolean),
                      }));

                    const colSpan = 3 + (showNameColumn ? 1 : 0) + (showReclassifyCol ? 1 : 0);

                    return (
                      <Fragment key={l.id}>
                        <Tr className={isEditing ? 'bg-electric/[.05]' : undefined}>
                          <Td className="px-3 py-2 text-xs">
                            <div className="font-medium text-navy">
                              <span className="mr-1.5 font-mono text-[11px] text-navy/50">{l.accountCode}</span>
                              {l.accountName}
                              {isLineReconciled && (
                                <span
                                  className="ml-1.5 inline-flex items-center text-[11px] font-semibold text-amber-700"
                                  title="Cleared in a completed bank reconciliation"
                                >
                                  ✔
                                </span>
                              )}
                            </div>
                            {(l.memo || l.className) && (
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-navy/55">
                                {l.memo && <span className="truncate max-w-[220px]" title={l.memo}>{l.memo}</span>}
                                {l.className && <Badge tone="neutral">{l.className}</Badge>}
                              </div>
                            )}
                          </Td>
                          {showNameColumn && (
                            <Td className="px-2 py-2 text-xs text-navy/70">{l.entityName ?? l.entityType ?? ''}</Td>
                          )}
                          <Td numeric className="px-2 py-2 text-xs">
                            {l.debit ? formatCurrency(l.debit) : ''}
                          </Td>
                          <Td numeric className="px-2 py-2 text-xs">
                            {l.credit ? formatCurrency(l.credit) : ''}
                          </Td>
                          {showReclassifyCol && (
                            <Td className="px-2 py-2 text-right">
                              {canEditLine ? (
                                <button
                                  type="button"
                                  onClick={() => openReclassifyLine(l)}
                                  className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold text-electric hover:bg-electric/10"
                                  aria-expanded={isEditing}
                                  title="Quickly reclassify account or class in-place"
                                >
                                  <Pencil className="h-3 w-3" aria-hidden="true" />
                                  {isEditing ? 'Close' : 'Reclassify'}
                                </button>
                              ) : (
                                <span
                                  className="text-[11px] text-navy/35"
                                  title={
                                    isLineReconciled
                                      ? 'Reconciled line cannot change account'
                                      : 'Control account cannot be reclassified'
                                  }
                                >
                                  Locked
                                </span>
                              )}
                            </Td>
                          )}
                        </Tr>
                        {isEditing && (
                          <tr key={`${l.id}-reclassify`} className="bg-slate-50/90">
                            <td colSpan={colSpan} className="border-b border-slate-200 px-3 py-3">
                              <div className="space-y-2.5" data-inline-reclassify="">
                                {canAccountReclassify ? (
                                  <div>
                                    <label className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-navy/60">
                                      Move account to
                                    </label>
                                    <AccountSelect
                                      aria-label="New account"
                                      placeholder="Search target account…"
                                      value={targetAccountId}
                                      onChange={setTargetAccountId}
                                      choices={targetChoices}
                                      accounts={accounts}
                                      onAccountCreated={(a) =>
                                        setAccounts((prev) =>
                                          prev.some((x) => x.id === a.id) ? prev : [...prev, a as AccountOption],
                                        )
                                      }
                                    />
                                  </div>
                                ) : (
                                  <p className="text-xs text-navy/55">
                                    {isLineReconciled
                                      ? 'Account is locked because this line is reconciled. You can still update its class below.'
                                      : 'Control account cannot change accounts. You can still update its class below.'}
                                  </p>
                                )}

                                {canClassReclassify && (
                                  <div>
                                    <label
                                      htmlFor={`drawer-class-${l.id}`}
                                      className="mb-1 block text-[11px] font-semibold uppercase tracking-wide text-navy/60"
                                    >
                                      Change class
                                    </label>
                                    <Select
                                      id={`drawer-class-${l.id}`}
                                      value={targetClassMode}
                                      onChange={(e) => setTargetClassMode(e.target.value)}
                                    >
                                      <option value="keep">
                                        Keep current ({l.className ?? 'No class'})
                                      </option>
                                      <option value="clear">Clear class (No class)</option>
                                      {activeClasses.map((c) => (
                                        <option key={c.id} value={c.id}>
                                          {c.name}
                                        </option>
                                      ))}
                                    </Select>
                                  </div>
                                )}

                                <div className="flex items-center justify-end gap-2 pt-1">
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    disabled={reclassifying}
                                    onClick={() => setEditingLineId(null)}
                                  >
                                    Cancel
                                  </Button>
                                  <Button
                                    type="button"
                                    size="sm"
                                    loading={reclassifying}
                                    disabled={!targetAccountId && targetClassMode === 'keep'}
                                    onClick={() => void applyReclassify(l)}
                                  >
                                    Apply Reclassify
                                  </Button>
                                </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr className="border-t-2 border-navy/15 bg-slate-50/50">
                    <td className="px-3 py-2 text-xs font-bold text-navy" colSpan={showNameColumn ? 2 : 1}>
                      Totals
                    </td>
                    <td className="px-2 py-2 text-right text-xs font-bold tabular-nums text-navy">
                      {formatCurrency(totalDebit)}
                    </td>
                    <td className="px-2 py-2 text-right text-xs font-bold tabular-nums text-navy">
                      {formatCurrency(totalCredit)}
                    </td>
                    {showReclassifyCol && <td />}
                  </tr>
                </tfoot>
              </Table>
            </div>
          </div>

          {/* Applied payments / credits */}
          {applications.length > 0 && (
            <div data-entry-applications="">
              <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-navy/50">
                Payments and credits applied
              </div>
              <div className="rounded-xl border border-slate-200 px-3 py-1">
                {applications.map((a) => (
                  <div
                    key={a.id}
                    data-application={a.id}
                    className="flex items-center gap-3 border-b border-navy/5 py-1.5 text-sm last:border-b-0"
                  >
                    <span className="truncate text-navy">{a.label}</span>
                    <span className="whitespace-nowrap text-xs text-navy/45">{formatDate(a.date)}</span>
                    <span className="ml-auto tabular-nums text-navy/75">{formatCurrency(a.amount)}</span>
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
            </div>
          )}

          {/* Linked transaction history */}
          <div ref={historyRef}>
            <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-navy/50">
              <History className="h-3.5 w-3.5" aria-hidden="true" />
              Linked History
            </div>
            {historyLoading && <div className="py-2 text-sm text-navy/45">Loading transaction history…</div>}
            {historyError && !historyLoading && <div className="py-2 text-sm text-red-500">{historyError}</div>}
            {history && !historyLoading && !historyError && (
              <div className="rounded-xl border border-slate-200 px-3 py-1">
                <HistoryRow node={history} depth={0} back={back} onNavigate={onClose} />
                {(history.children ?? []).length === 0 && (
                  <div className="py-1.5 text-xs text-navy/45">No linked transactions.</div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );

  if (mode === 'modal') {
    return (
      <Modal
        open={Boolean(entryId)}
        onClose={onClose}
        size="lg"
        confirmChanges={false}
        showReturnLink={false}
        title={titleText}
        footer={footerContent}
      >
        {bodyContent}
      </Modal>
    );
  }

  return (
    <SideDrawer
      open={Boolean(entryId)}
      onClose={onClose}
      title={titleText}
      subtitle={entry ? `${formatDate(entry.date)} · ${entry.description}` : undefined}
      headerActions={modeToggleButton}
      footer={footerContent}
      width="lg"
    >
      {bodyContent}
    </SideDrawer>
  );
}

export default TransactionDrawer;
