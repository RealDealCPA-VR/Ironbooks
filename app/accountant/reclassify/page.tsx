'use client';

/**
 * Reclassify Transactions — Two-pane QuickBooks-Accountant-grade mass GL reclassification workspace.
 *
 * Left pane: searchable Chart of Accounts (P&L / B&S) with period activity, line counts, and
 * one-click presets ("All non-control accounts", "Uncategorized / Ask My Accountant", "No Class").
 * Clicking any account loads its posted lines immediately (never leaves stale rows behind).
 *
 * Right pane: rich filterable grid (Date presets, Type incl. Deposit & Bill Credit, Class / No Class,
 * Payee, Amount range, Cleared, Eligible-only), Payee/Name, Doc #, Split, Clr ✓, and pre-flight
 * eligibility badges (Item line, Reconciled, Closed fiscal period, Closing date).
 *
 * Bottom: sticky <ReclassifyBar> (searchable <AccountSelect> excluding control accounts, live
 * Debit/Credit/Net balance impact preview, skip-ineligible partial-success mode, closing-date
 * password retry, and 30s UndoToast / Ctrl+Z) + collapsible Recent Reclassifications 1-click Undo.
 */
import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronDown,
  ChevronRight,
  Filter,
  History,
  Info,
  Lock,
  RotateCcw,
  Search,
  Sparkles,
  Wand2,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
  Input,
  Label,
  PageHeader,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
  toastError,
} from '@/components/ui';
import EntryDetailModal from '@/components/EntryDetailModal';
import { Help } from '@/components/Help';
import { ReclassifyBar, type ReclassifyBarAccount, type ReclassifyBarClass } from '@/components/ReclassifyBar';
import { api } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { useRangeSelection } from '@/lib/useRangeSelection';
import { BackToCenter, lastCalendarYear, money, monthsAgo, thisYearStart, today } from '../_shared';

interface ReclassifyLine {
  lineId: string;
  entryId: string;
  entryNumber: number;
  date: string;
  description: string;
  sourceRef: string | null;
  sourceType: string;
  docNum: string;
  name: string;
  memo: string | null;
  accountId: string;
  accountCode: string;
  accountName: string;
  split: string;
  debit: string | null;
  credit: string | null;
  classId: string | null;
  className: string | null;
  cleared: 'reconciled' | 'cleared' | null;
  isControl: boolean;
  isReconciled: boolean;
  isClosedFiscalPeriod: boolean;
  isClosingDateLocked: boolean;
  isItemLine: boolean;
  canReclassifyAccount: boolean;
  canReclassifyClass: boolean;
  blockReason: string | null;
  classBlockReason: string | null;
}

interface AccountSummary extends ReclassifyBarAccount {
  isControl: boolean;
  isUncategorized: boolean;
  balance: string;
  periodDebit: string;
  periodCredit: string;
  periodNet: string;
  lineCount: number;
  unclassifiedCount: number;
}

interface HistoryBatch {
  batchId: string;
  createdAt: string;
  userName: string | null;
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated: number;
  sourceAccounts: string[];
  targetAccountLabel: string | null;
  targetClassLabel: string | null;
  totalDebit: string;
  totalCredit: string;
  undone: boolean;
  undoneAt: string | null;
}

const SOURCE_TYPES = [
  '',
  'Invoice',
  'Sales Receipt',
  'Credit Memo',
  'Bill',
  'Check / Expense',
  'Bill Credit',
  'Deposit',
  'Payment',
  'Paycheck',
  'Journal Entry',
] as const;

type DatePreset = 'ytd' | 'last12' | 'last_year' | 'this_month' | 'last_month' | 'all' | 'custom';

function presetDates(preset: DatePreset): { from: string; to: string } {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth();
  const pad = (n: number) => String(n).padStart(2, '0');
  const lastDay = (yy: number, mm: number) => {
    const d = new Date(yy, mm + 1, 0);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  switch (preset) {
    case 'ytd':
      return { from: thisYearStart(now), to: today() };
    case 'last12':
      return { from: monthsAgo(12), to: today() };
    case 'last_year':
      return lastCalendarYear(now);
    case 'this_month':
      return { from: `${y}-${pad(m + 1)}-01`, to: today() };
    case 'last_month': {
      const lm = new Date(y, m - 1, 1);
      return { from: `${lm.getFullYear()}-${pad(lm.getMonth() + 1)}-01`, to: lastDay(lm.getFullYear(), lm.getMonth()) };
    }
    case 'all':
      return { from: '', to: '' };
    default:
      return { from: monthsAgo(12), to: today() };
  }
}

function ReclassifyPageContent() {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const classOn = usePreferences().company.classTrackingEnabled;

  // Initialize filters from URL search params so GL / WTB / COA / CDR deep-links land pre-filtered.
  const [accountId, setAccountId] = useState(() => searchParams.get('accountId') || '__all__');
  const [from, setFrom] = useState(() => searchParams.get('from') ?? monthsAgo(12));
  const [to, setTo] = useState(() => searchParams.get('to') ?? today());
  const [datePreset, setDatePreset] = useState<DatePreset>(() =>
    searchParams.get('from') || searchParams.get('to') ? 'custom' : 'last12',
  );
  const [sourceType, setSourceType] = useState(() => searchParams.get('sourceType') ?? '');
  const [classId, setClassId] = useState(() => {
    if (searchParams.get('unclassified') === '1' || searchParams.get('unclassified') === 'true') return '__none__';
    return searchParams.get('classId') ?? '';
  });
  const [payee, setPayee] = useState(() => searchParams.get('payee') ?? '');
  const [search, setSearch] = useState(() => searchParams.get('search') ?? '');
  const [amountMin, setAmountMin] = useState(() => searchParams.get('amountMin') ?? '');
  const [amountMax, setAmountMax] = useState(() => searchParams.get('amountMax') ?? '');
  const [clearedFilter, setClearedFilter] = useState(() => searchParams.get('cleared') ?? '');
  const [onlyEligible, setOnlyEligible] = useState(false);
  const [showMoreFilters, setShowMoreFilters] = useState(() =>
    Boolean(searchParams.get('payee') || searchParams.get('amountMin') || searchParams.get('amountMax') || searchParams.get('cleared')),
  );

  // Left-pane account list state
  const [accountSummaries, setAccountSummaries] = useState<AccountSummary[]>([]);
  const [controlIds, setControlIds] = useState<string[]>([]);
  const [totalNonControlLines, setTotalNonControlLines] = useState(0);
  const [totalUnclassifiedLines, setTotalUnclassifiedLines] = useState(0);
  const [acctSearch, setAcctSearch] = useState('');
  const [acctTab, setAcctTab] = useState<'all' | 'pl' | 'bs'>('all');
  const [onlyActiveAccts, setOnlyActiveAccts] = useState(true);
  const [loadingAccounts, setLoadingAccounts] = useState(true);

  // Classes & vendors lists (vendors soft-loaded for Bulk Payee Cleanup)
  const [classes, setClasses] = useState<ReclassifyBarClass[]>([]);
  const [vendors, setVendors] = useState<Array<{ id: string; displayName: string; isActive?: boolean }>>([]);

  // Collapsible Bulk Memo & Payee Cleanup state
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleanupMemoAction, setCleanupMemoAction] = useState<'keep' | 'replace' | 'append' | 'prefix' | 'clear'>('keep');
  const [cleanupMemoText, setCleanupMemoText] = useState('');
  const [cleanupPayeeAction, setCleanupPayeeAction] = useState<'keep' | 'vendor' | 'custom'>('keep');
  const [cleanupVendorId, setCleanupVendorId] = useState('');
  const [cleanupPayeeText, setCleanupPayeeText] = useState('');
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<{
    linesUpdated: number;
    entriesUpdated: number;
    skipped: Array<{ entryNumber: number; reason: string }>;
    dryRun?: boolean;
  } | null>(null);

  // Right-pane lines state
  const [lines, setLines] = useState<ReclassifyLine[]>([]);
  const [isControl, setIsControl] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [closingDate, setClosingDate] = useState<string | null>(null);
  const [loadingLines, setLoadingLines] = useState(false);
  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);

  // History / 1-click Undo state
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryBatch[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [undoTarget, setUndoTarget] = useState<HistoryBatch | null>(null);
  const [undoing, setUndoing] = useState(false);

  // Sync key filters to URL (without navigation flicker)
  useEffect(() => {
    const qs = new URLSearchParams();
    if (accountId && accountId !== '__all__') qs.set('accountId', accountId);
    if (from) qs.set('from', from);
    if (to) qs.set('to', to);
    if (sourceType) qs.set('sourceType', sourceType);
    if (classId) qs.set('classId', classId);
    if (payee.trim()) qs.set('payee', payee.trim());
    if (amountMin.trim()) qs.set('amountMin', amountMin.trim());
    if (amountMax.trim()) qs.set('amountMax', amountMax.trim());
    if (clearedFilter) qs.set('cleared', clearedFilter);
    const next = `${pathname}${qs.toString() ? `?${qs.toString()}` : ''}`;
    router.replace(next, { scroll: false });
  }, [accountId, from, to, sourceType, classId, payee, amountMin, amountMax, clearedFilter, pathname, router]);

  // Load classes & optional vendor list once (chained .catch directly for permission safety)
  useEffect(() => {
    let alive = true;
    api
      .get<ReclassifyBarClass[]>('/api/classes')
      .catch(() => [])
      .then((rows) => alive && setClasses(Array.isArray(rows) ? rows : []));
    api
      .get<Array<{ id: string; displayName: string; isActive?: boolean }>>('/api/vendors')
      .catch(() => [])
      .then((rows) => alive && setVendors(Array.isArray(rows) ? rows.filter((v) => v.isActive !== false) : []));
    return () => {
      alive = false;
    };
  }, []);

  // Load left-pane account summaries for date range
  const loadAccounts = useCallback(async () => {
    setLoadingAccounts(true);
    try {
      const qs = new URLSearchParams({ view: 'accounts' });
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      const res = await api.get<{
        accounts?: AccountSummary[];
        controlAccountIds?: string[];
        totalNonControlLines?: number;
        totalUnclassifiedLines?: number;
      }>(`/api/accountant/reclassify?${qs}`);
      if (Array.isArray(res.accounts) && res.accounts.length > 0) {
        setAccountSummaries(res.accounts);
        setControlIds(res.controlAccountIds ?? []);
        setTotalNonControlLines(res.totalNonControlLines ?? 0);
        setTotalUnclassifiedLines(res.totalUnclassifiedLines ?? 0);
      } else {
        const raw = await api.get<ReclassifyBarAccount[]>('/api/accounts').catch(() => []);
        setAccountSummaries(
          (Array.isArray(raw) ? raw : []).map((a) => ({
            ...a,
            isControl: ['checking', 'savings', 'accounts_receivable', 'accounts_payable', 'credit_card', 'inventory'].includes(a.subtype ?? ''),
            isUncategorized: /uncategorized|ask my accountant|suspense/i.test(a.name),
            balance: '0.00',
            periodDebit: '0.00',
            periodCredit: '0.00',
            periodNet: '0.00',
            lineCount: 0,
            unclassifiedCount: 0,
          })),
        );
      }
    } catch (err) {
      toastError(err, 'Could not load accounts.');
    } finally {
      setLoadingAccounts(false);
    }
  }, [from, to]);

  // Load right-pane lines immediately whenever account / server filters change
  const loadLines = useCallback(async () => {
    setLoadingLines(true);
    try {
      const qs = new URLSearchParams();
      if (accountId) qs.set('accountId', accountId);
      if (from) qs.set('from', from);
      if (to) qs.set('to', to);
      if (sourceType) qs.set('sourceType', sourceType);
      if (classId) qs.set('classId', classId);
      if (payee.trim()) qs.set('payee', payee.trim());
      if (amountMin.trim()) qs.set('amountMin', amountMin.trim());
      if (amountMax.trim()) qs.set('amountMax', amountMax.trim());
      if (clearedFilter) qs.set('cleared', clearedFilter);
      if (onlyEligible) qs.set('onlyEligible', '1');
      const res = await api.get<{
        lines: ReclassifyLine[];
        isControlAccount: boolean;
        truncated: boolean;
        controlAccountIds: string[];
        closingDate: string | null;
      }>(`/api/accountant/reclassify?${qs}`);
      setLines(res.lines ?? []);
      setIsControl(Boolean(res.isControlAccount));
      setTruncated(Boolean(res.truncated));
      setClosingDate(res.closingDate ?? null);
      if (res.controlAccountIds) setControlIds(res.controlAccountIds);
    } catch (err) {
      toastError(err, 'Could not load transactions.');
      setLines([]);
    } finally {
      setLoadingLines(false);
    }
  }, [accountId, from, to, sourceType, classId, payee, amountMin, amountMax, clearedFilter, onlyEligible]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await api.get<{ batches: HistoryBatch[] }>('/api/accountant/reclassify/history?limit=20');
      setHistory(res.batches ?? []);
    } catch {
      setHistory([]);
    } finally {
      setLoadingHistory(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    void loadLines();
  }, [loadLines]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  // Auto-refresh when UndoToast undoes a reclassification via Ctrl+Z / Undo button
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === 'bka:dataChangedAt') {
        void loadAccounts();
        void loadLines();
        void loadHistory();
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [loadAccounts, loadLines, loadHistory]);

  // Instant client-side search filter over loaded rows
  const visibleLines = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter(
      (l) =>
        l.description.toLowerCase().includes(q) ||
        l.name.toLowerCase().includes(q) ||
        l.docNum.toLowerCase().includes(q) ||
        (l.memo ?? '').toLowerCase().includes(q) ||
        l.sourceType.toLowerCase().includes(q) ||
        l.accountName.toLowerCase().includes(q) ||
        l.accountCode.toLowerCase().includes(q) ||
        l.split.toLowerCase().includes(q) ||
        String(l.entryNumber).includes(q) ||
        (l.className ?? '').toLowerCase().includes(q),
    );
  }, [lines, search]);

  const visibleIds = useMemo(() => visibleLines.map((l) => l.lineId), [visibleLines]);
  const selection = useRangeSelection(visibleIds);

  // Clear selection whenever the active account or filter slice changes so stale IDs never carry over
  useEffect(() => {
    selection.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId, from, to, sourceType, classId, payee, amountMin, amountMax, clearedFilter, onlyEligible]);

  const selectedLineObjects = useMemo(
    () =>
      lines
        .filter((l) => selection.selected.has(l.lineId))
        .map((l) => ({
          lineId: l.lineId,
          accountId: l.accountId,
          debit: l.debit,
          credit: l.credit,
          canAccount: l.canReclassifyAccount,
          canClass: l.canReclassifyClass,
        })),
    [lines, selection.selected],
  );

  const showClass = classOn || lines.some((l) => !!l.className);
  const showAccountCol = accountId === '__all__' || accountId === '__uncategorized__' || !accountId;

  const activeAccount = useMemo(
    () => accountSummaries.find((a) => a.id === accountId) ?? null,
    [accountSummaries, accountId],
  );

  const uncategorizedCount = useMemo(
    () => accountSummaries.filter((a) => a.isUncategorized).reduce((s, a) => s + a.lineCount, 0),
    [accountSummaries],
  );

  // Filtered left-pane accounts
  const filteredAccounts = useMemo(() => {
    const q = acctSearch.trim().toLowerCase();
    return accountSummaries.filter((a) => {
      if (acctTab === 'pl' && a.type !== 'revenue' && a.type !== 'expense') return false;
      if (acctTab === 'bs' && (a.type === 'revenue' || a.type === 'expense')) return false;
      if (onlyActiveAccts && a.lineCount === 0 && a.id !== accountId) return false;
      if (!q) return true;
      return a.name.toLowerCase().includes(q) || a.code.toLowerCase().includes(q);
    });
  }, [accountSummaries, acctSearch, acctTab, onlyActiveAccts, accountId]);

  const plAccounts = useMemo(
    () => filteredAccounts.filter((a) => a.type === 'revenue' || a.type === 'expense'),
    [filteredAccounts],
  );
  const bsAccounts = useMemo(
    () => filteredAccounts.filter((a) => a.type !== 'revenue' && a.type !== 'expense'),
    [filteredAccounts],
  );

  const eligibleVisibleCount = useMemo(
    () => visibleLines.filter((l) => (isControl ? l.canReclassifyClass : l.canReclassifyAccount)).length,
    [visibleLines, isControl],
  );

  async function runBulkCleanup(dryRun: boolean) {
    const ids = [...selection.selected];
    if (ids.length === 0) return;
    const body: Record<string, unknown> = {
      lineIds: ids,
      mode: 'skip_ineligible',
      dryRun,
    };
    if (cleanupMemoAction === 'clear') {
      body.memo = null;
      body.memoMode = 'replace';
    } else if (cleanupMemoAction !== 'keep') {
      if (!cleanupMemoText.trim()) {
        toast('Enter memo text to apply.', 'danger');
        return;
      }
      body.memo = cleanupMemoText.trim();
      body.memoMode = cleanupMemoAction;
    }
    if (cleanupPayeeAction === 'vendor') {
      if (!cleanupVendorId) {
        toast('Choose a vendor to assign.', 'danger');
        return;
      }
      body.vendorId = cleanupVendorId;
    } else if (cleanupPayeeAction === 'custom') {
      if (!cleanupPayeeText.trim()) {
        toast('Enter a payee name.', 'danger');
        return;
      }
      body.payeeName = cleanupPayeeText.trim();
    }
    if (body.memo === undefined && body.vendorId === undefined && body.payeeName === undefined) {
      toast('Choose a memo and/or payee change to apply.', 'danger');
      return;
    }

    setCleanupBusy(true);
    try {
      const res = await api.post<{
        linesUpdated: number;
        entriesUpdated: number;
        skipped: Array<{ entryNumber: number; reason: string }>;
      }>('/api/accountant/mass-cleanup', body);
      setCleanupResult({ ...res, dryRun });
      if (!dryRun) {
        toast(
          res.linesUpdated > 0
            ? `Updated ${res.linesUpdated} line(s) across ${res.entriesUpdated} transaction(s)${res.skipped.length ? ` (${res.skipped.length} skipped)` : ''}.`
            : `No lines updated (${res.skipped.length} skipped).`,
          res.linesUpdated > 0 ? 'success' : 'info',
        );
        if (res.linesUpdated > 0) {
          selection.clear();
          await Promise.all([loadAccounts(), loadLines()]);
        }
      }
    } catch (err) {
      toastError(err, 'Bulk memo/payee cleanup failed.');
    } finally {
      setCleanupBusy(false);
    }
  }

  async function confirmUndo() {
    if (!undoTarget) return;
    setUndoing(true);
    try {
      const res = await api.post<{ message: string }>('/api/accountant/reclassify/undo', { batchId: undoTarget.batchId });
      toast(res.message, 'success');
      setUndoTarget(null);
      await Promise.all([loadAccounts(), loadLines(), loadHistory()]);
    } catch (err) {
      toastError(err, 'Could not undo that reclassification batch.');
    } finally {
      setUndoing(false);
    }
  }

  const activeFilterCount = [sourceType, classId, payee.trim(), amountMin.trim(), amountMax.trim(), clearedFilter, onlyEligible ? '1' : ''].filter(Boolean).length;

  const currentHeading =
    accountId === '__all__'
      ? 'All non-control accounts'
      : accountId === '__uncategorized__'
        ? 'Uncategorized / Ask My Accountant'
        : activeAccount
          ? `${activeAccount.code ? `${activeAccount.code} · ` : ''}${activeAccount.name}`
          : 'Transactions';

  const undoableHistoryCount = history.filter((b) => !b.undone).length;

  return (
    <main className="min-h-screen bg-offwhite p-6 md:p-8 font-sans">
      <BackToCenter />
      <PageHeader
        title="Reclassify Transactions"
        icon={ArrowLeftRight}
        action={
          <Button
            variant="secondary"
            size="sm"
            onClick={() => setHistoryOpen((v) => !v)}
            aria-expanded={historyOpen}
          >
            <History className="h-4 w-4" />
            Recent batches{undoableHistoryCount > 0 ? ` (${undoableHistoryCount})` : ''}
          </Button>
        }
      />
      <p className="mb-4 max-w-4xl text-sm text-navy/60">
        Pick an account on the left (or view all non-control accounts), filter by date, payee, type, amount, or class, select rows
        (Shift+Click for ranges), and reclassify in bulk. Amounts never change, original invoices, bills, checks, credits, and
        deposits stay in sync, locked rows are cleanly skipped with reasons, and every batch has 1-click Undo.{' '}
        <Help term="chart-of-accounts" />
      </p>

      {/* Collapsible Recent Reclassifications (1-click Undo) */}
      {historyOpen && (
        <Card className="mb-5 p-4" data-reclassify-history="">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-sm font-bold text-navy">
              <History className="h-4 w-4 text-electric" aria-hidden="true" /> Recent Reclassification Batches
            </h2>
            <Button variant="ghost" size="sm" onClick={() => void loadHistory()} loading={loadingHistory}>
              Refresh
            </Button>
          </div>
          {loadingHistory && history.length === 0 ? (
            <div className="flex justify-center py-4">
              <Spinner />
            </div>
          ) : history.length === 0 ? (
            <p className="text-sm text-navy/50">No reclassification batches recorded yet.</p>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>When</Th>
                  <Th>By</Th>
                  <Th>Moved</Th>
                  <Th numeric>Debits / Credits</Th>
                  <Th>Status</Th>
                  <Th className="text-right">Action</Th>
                </tr>
              </thead>
              <tbody>
                {history.map((b) => (
                  <Tr key={b.batchId}>
                    <Td className="whitespace-nowrap text-xs">{b.createdAt.slice(0, 16).replace('T', ' ')}</Td>
                    <Td className="text-xs">{b.userName ?? '—'}</Td>
                    <Td className="text-xs">
                      <span className="font-semibold text-navy">
                        {b.linesChanged} line{b.linesChanged === 1 ? '' : 's'}
                      </span>{' '}
                      ({b.entriesChanged} txn{b.entriesChanged === 1 ? '' : 's'})
                      {b.sourceAccounts.length > 0 && (
                        <span className="text-navy/60">
                          {' '}
                          from {b.sourceAccounts.slice(0, 2).join(', ')}
                          {b.sourceAccounts.length > 2 ? ` +${b.sourceAccounts.length - 2}` : ''}
                        </span>
                      )}
                      {b.targetAccountLabel && (
                        <span className="font-medium text-electric"> → {b.targetAccountLabel}</span>
                      )}
                      {b.targetClassLabel && <span className="text-navy/70"> · Class: {b.targetClassLabel}</span>}
                    </Td>
                    <Td numeric className="text-xs tabular-nums">
                      {money(b.totalDebit)} / {money(b.totalCredit)}
                    </Td>
                    <Td>
                      {b.undone ? (
                        <Badge tone="neutral">Undone {b.undoneAt ? b.undoneAt.slice(0, 10) : ''}</Badge>
                      ) : (
                        <Badge tone="success">Applied</Badge>
                      )}
                    </Td>
                    <Td className="text-right">
                      {!b.undone && (
                        <Button size="sm" variant="secondary" onClick={() => setUndoTarget(b)}>
                          <RotateCcw className="h-3.5 w-3.5" /> Undo batch
                        </Button>
                      )}
                    </Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
      )}

      {/* Two-pane workspace */}
      <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)] items-start">
        {/* LEFT PANE: Account list & quick presets */}
        <Card className="p-3 lg:sticky lg:top-4 max-h-[calc(100vh-6rem)] flex flex-col">
          <div className="space-y-1.5 pb-3 border-b border-slate-100">
            <button
              type="button"
              onClick={() => setAccountId('__all__')}
              className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-semibold transition-colors ${
                accountId === '__all__' ? 'bg-electric text-white' : 'text-navy hover:bg-slate-100'
              }`}
            >
              <span>All non-control accounts</span>
              <span className={`tabular-nums rounded-full px-1.5 py-0.5 text-[11px] ${accountId === '__all__' ? 'bg-white/20 text-white' : 'bg-slate-100 text-navy/60'}`}>
                {totalNonControlLines}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setAccountId('__uncategorized__')}
              className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-semibold transition-colors ${
                accountId === '__uncategorized__' ? 'bg-electric text-white' : 'text-navy hover:bg-slate-100'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Uncategorized / Ask My Acct
              </span>
              <span className={`tabular-nums rounded-full px-1.5 py-0.5 text-[11px] ${accountId === '__uncategorized__' ? 'bg-white/20 text-white' : uncategorizedCount > 0 ? 'bg-amber-100 text-amber-800' : 'bg-slate-100 text-navy/50'}`}>
                {uncategorizedCount}
              </span>
            </button>
            {classOn && (
              <button
                type="button"
                onClick={() => {
                  setAccountId('__all__');
                  setClassId((prev) => (prev === '__none__' ? '' : '__none__'));
                }}
                className={`w-full flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs font-medium transition-colors ${
                  classId === '__none__' ? 'bg-electric/15 text-electric font-semibold' : 'text-navy/70 hover:bg-slate-100'
                }`}
              >
                <span>Unclassified (No Class)</span>
                <span className="tabular-nums text-[11px] text-navy/50">{totalUnclassifiedLines}</span>
              </button>
            )}
          </div>

          {/* Account search & P&L / B&S filter */}
          <div className="pt-3 pb-2 space-y-2" data-filter-form="">
            <div className="relative">
              <Search className="h-3.5 w-3.5 text-navy/35 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
              <Input
                type="search"
                aria-label="Filter accounts"
                className="pl-8 py-1.5 text-xs"
                placeholder="Find account…"
                value={acctSearch}
                onChange={(e) => setAcctSearch(e.target.value)}
              />
            </div>
            <div className="flex items-center justify-between gap-1 text-xs">
              <div className="inline-flex rounded-md border border-slate-200 overflow-hidden">
                {(['all', 'pl', 'bs'] as const).map((k) => (
                  <button
                    key={k}
                    type="button"
                    onClick={() => setAcctTab(k)}
                    className={`px-2 py-1 text-[11px] font-semibold ${
                      acctTab === k ? 'bg-navy text-white' : 'bg-white text-navy/60 hover:bg-slate-50'
                    }`}
                  >
                    {k === 'all' ? 'All' : k === 'pl' ? 'P&L' : 'B/S'}
                  </button>
                ))}
              </div>
              <label className="inline-flex items-center gap-1 text-[11px] text-navy/60 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={onlyActiveAccts}
                  onChange={(e) => setOnlyActiveAccts(e.target.checked)}
                />
                With activity
              </label>
            </div>
          </div>

          {/* Scrollable account list */}
          <div className="flex-1 overflow-y-auto space-y-3 pr-0.5 min-h-[200px]">
            {loadingAccounts ? (
              <div className="flex justify-center py-8">
                <Spinner />
              </div>
            ) : filteredAccounts.length === 0 ? (
              <p className="py-6 text-center text-xs text-navy/40">No accounts match.</p>
            ) : (
              <>
                {plAccounts.length > 0 && (
                  <div>
                    <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-navy/40">
                      Profit &amp; Loss ({plAccounts.length})
                    </div>
                    <ul className="space-y-0.5">
                      {plAccounts.map((a) => (
                        <AccountSidebarRow key={a.id} acct={a} active={accountId === a.id} onSelect={setAccountId} />
                      ))}
                    </ul>
                  </div>
                )}
                {bsAccounts.length > 0 && (
                  <div>
                    <div className="px-2 py-1 text-[10px] font-bold uppercase tracking-wider text-navy/40">
                      Balance Sheet ({bsAccounts.length})
                    </div>
                    <ul className="space-y-0.5">
                      {bsAccounts.map((a) => (
                        <AccountSidebarRow key={a.id} acct={a} active={accountId === a.id} onSelect={setAccountId} />
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        </Card>

        {/* RIGHT PANE: Filters + Transactions table + Sticky ReclassifyBar */}
        <div className="min-w-0">
          {/* Filters */}
          <Card className="mb-4 p-4" data-filter-form="">
            <div className="flex flex-wrap items-end gap-3">
              <div className="min-w-[200px]">
                <Label htmlFor="rc-acct">Account to look in</Label>
                <Select id="rc-acct" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                  <option value="__all__">All non-control accounts</option>
                  <option value="__uncategorized__">Uncategorized / Ask My Acct</option>
                  {accountSummaries
                    .filter((a) => a.isActive !== false)
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.code ? `${a.code} · ${a.name}` : a.name}
                      </option>
                    ))}
                </Select>
              </div>
              <div>
                <Label htmlFor="rc-preset">Dates</Label>
                <Select
                  id="rc-preset"
                  value={datePreset}
                  onChange={(e) => {
                    const p = e.target.value as DatePreset;
                    setDatePreset(p);
                    if (p !== 'custom') {
                      const d = presetDates(p);
                      setFrom(d.from);
                      setTo(d.to);
                    }
                  }}
                >
                  <option value="last12">Last 12 months</option>
                  <option value="ytd">This year to date</option>
                  <option value="this_month">This month</option>
                  <option value="last_month">Last month</option>
                  <option value="last_year">Last year</option>
                  <option value="all">All dates</option>
                  <option value="custom">Custom</option>
                </Select>
              </div>
              <div>
                <Label htmlFor="rc-from">From</Label>
                <Input
                  id="rc-from"
                  type="date"
                  value={from}
                  onChange={(e) => {
                    setFrom(e.target.value);
                    setDatePreset('custom');
                  }}
                />
              </div>
              <div>
                <Label htmlFor="rc-to">To</Label>
                <Input
                  id="rc-to"
                  type="date"
                  value={to}
                  onChange={(e) => {
                    setTo(e.target.value);
                    setDatePreset('custom');
                  }}
                />
              </div>
              <div>
                <Label htmlFor="rc-type">Type</Label>
                <Select id="rc-type" value={sourceType} onChange={(e) => setSourceType(e.target.value)}>
                  {SOURCE_TYPES.map((t) => (
                    <option key={t} value={t}>
                      {t || 'All transaction types'}
                    </option>
                  ))}
                </Select>
              </div>
              {(classOn || !!classId) && (
                <div>
                  <Label htmlFor="rc-class-filter">Class</Label>
                  <Select id="rc-class-filter" value={classId} onChange={(e) => setClassId(e.target.value)}>
                    <option value="">All classes</option>
                    <option value="__none__">No class (Unclassified)</option>
                    {classes
                      .filter((c) => c.isActive !== false)
                      .map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                  </Select>
                </div>
              )}
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => void Promise.all([loadAccounts(), loadLines()])}
                loading={loadingLines}
              >
                Show transactions
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setShowMoreFilters((v) => !v)}
                aria-expanded={showMoreFilters}
              >
                <Filter className="h-3.5 w-3.5" />
                {showMoreFilters ? 'Less filters' : 'More filters'}
                {activeFilterCount > 0 && !showMoreFilters ? ` (${activeFilterCount})` : ''}
              </Button>
            </div>

            {showMoreFilters && (
              <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-end gap-3">
                <div className="min-w-[180px] flex-1">
                  <Label htmlFor="rc-payee">Payee / Name contains</Label>
                  <Input
                    id="rc-payee"
                    type="search"
                    placeholder="Vendor, customer, payee…"
                    value={payee}
                    onChange={(e) => setPayee(e.target.value)}
                  />
                </div>
                <div className="w-28">
                  <Label htmlFor="rc-amin">Min amount</Label>
                  <Input
                    id="rc-amin"
                    inputMode="decimal"
                    placeholder="0.00"
                    value={amountMin}
                    onChange={(e) => setAmountMin(e.target.value)}
                  />
                </div>
                <div className="w-28">
                  <Label htmlFor="rc-amax">Max amount</Label>
                  <Input
                    id="rc-amax"
                    inputMode="decimal"
                    placeholder="Any"
                    value={amountMax}
                    onChange={(e) => setAmountMax(e.target.value)}
                  />
                </div>
                <div>
                  <Label htmlFor="rc-clr">Cleared</Label>
                  <Select id="rc-clr" value={clearedFilter} onChange={(e) => setClearedFilter(e.target.value)}>
                    <option value="">Any</option>
                    <option value="uncleared">Not cleared</option>
                    <option value="cleared">Cleared / Reconciled</option>
                    <option value="reconciled">Reconciled only</option>
                  </Select>
                </div>
                <label className="inline-flex items-center gap-2 text-xs text-navy/70 pb-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={onlyEligible}
                    onChange={(e) => setOnlyEligible(e.target.checked)}
                  />
                  Only account-reclassifiable lines
                </label>
                {activeFilterCount > 0 && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setSourceType('');
                      setClassId('');
                      setPayee('');
                      setAmountMin('');
                      setAmountMax('');
                      setClearedFilter('');
                      setOnlyEligible(false);
                    }}
                  >
                    Reset filters
                  </Button>
                )}
              </div>
            )}
          </Card>

          {/* Main grid card */}
          <Card className="p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-navy flex items-center gap-2">
                  <span>{currentHeading}</span>
                  {isControl && <Badge tone="warning">Control account</Badge>}
                  <span className="text-xs font-normal text-navy/50">
                    ({visibleLines.length} line{visibleLines.length === 1 ? '' : 's'})
                  </span>
                </h2>
                {closingDate && (
                  <p className="text-[11px] text-navy/45 mt-0.5">
                    Closing date: {closingDate} (lines on or before this date require the closing-date password)
                  </p>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-2" data-filter-form="">
                <div className="relative min-w-[220px]">
                  <Search className="h-3.5 w-3.5 text-navy/35 absolute left-2.5 top-1/2 -translate-y-1/2" aria-hidden="true" />
                  <Input
                    type="search"
                    aria-label="Filter visible lines"
                    className="pl-8 py-1.5 text-xs"
                    placeholder="Quick filter rows (payee, #, memo, split)…"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                  />
                </div>
                {visibleLines.length > 0 && eligibleVisibleCount < visibleLines.length && eligibleVisibleCount > 0 && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      selection.selectOnly(
                        visibleLines
                          .filter((l) => (isControl ? l.canReclassifyClass : l.canReclassifyAccount))
                          .map((l) => l.lineId),
                      )
                    }
                  >
                    Select {eligibleVisibleCount} eligible
                  </Button>
                )}
              </div>
            </div>

            {isControl && (
              <div className="mb-3 flex items-start gap-2 rounded-lg bg-gold/15 border border-gold/30 p-3 text-xs text-yellow-900">
                <Lock className="h-4 w-4 shrink-0 mt-0.5" aria-hidden="true" />
                <span>
                  This account is tied to a sub-ledger (bank, A/R, A/P, credit card, inventory, sales tax, or payroll) — its
                  lines can’t be reclassified here. Edit the original transaction instead.
                  {showClass ? ' You can still select lines below to change their Class in bulk.' : ''}
                </span>
              </div>
            )}

            {truncated && (
              <div className="mb-3 flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-900">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
                Showing the first 2,000 matching lines. Narrow the date range, pick a single account, or filter by type to see everything.
              </div>
            )}

            {loadingLines ? (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-navy/50">
                <Spinner className="text-electric" /> Loading transactions…
              </div>
            ) : visibleLines.length === 0 ? (
              <EmptyState
                icon={ArrowLeftRight}
                title="No transactions"
                message="Nothing matches the selected account and filters."
              />
            ) : (
              <>
                <div className="mb-2 flex items-center justify-between text-[11px] text-navy/45">
                  <span>Shift+Click checkboxes to select a range · Double-click any row to inspect entry &amp; source form</span>
                  <span>
                    {eligibleVisibleCount} of {visibleLines.length} eligible
                  </span>
                </div>
                <div className="overflow-x-auto max-h-[60vh] overflow-y-auto">
                  <Table>
                    <thead className="sticky top-0 bg-white z-10">
                      <tr>
                        <Th className="w-8">
                          <input
                            type="checkbox"
                            aria-label="Select all visible lines"
                            checked={selection.allSelected}
                            onChange={selection.toggleAll}
                          />
                        </Th>
                        <Th>Date</Th>
                        <Th>Type</Th>
                        <Th>Num</Th>
                        <Th>Name / Payee</Th>
                        {showAccountCol && <Th>Account</Th>}
                        <Th>Split</Th>
                        <Th>Memo</Th>
                        {showClass && <Th>Class</Th>}
                        <Th className="text-center" title="Cleared status: ✔ reconciled, * cleared in progress">
                          ✓
                        </Th>
                        <Th numeric>Debit</Th>
                        <Th numeric>Credit</Th>
                        <Th className="w-8">
                          <span className="sr-only">Eligibility</span>
                        </Th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleLines.map((l, idx) => {
                        const checked = selection.has(l.lineId);
                        const lockedForAcct = !l.canReclassifyAccount;
                        const statusTitle = l.blockReason
                          ? l.blockReason
                          : l.isClosingDateLocked
                            ? `Dated on/before closing date (${closingDate}) — requires closing-date password`
                            : l.classBlockReason
                              ? `Account can change; ${l.classBlockReason}`
                              : 'Eligible to reclassify';
                        return (
                          <Tr
                            key={l.lineId}
                            data-journal-entry={l.entryId}
                            onDoubleClick={() => setDetailEntryId(l.entryId)}
                            title="Double-click to inspect transaction; Ctrl+Y for Transaction Journal"
                            className={`cursor-pointer ${checked ? 'bg-electric/[0.06]' : ''} ${lockedForAcct && !isControl ? 'opacity-75' : ''}`}
                          >
                            <Td>
                              <input
                                type="checkbox"
                                aria-label={`Select entry ${l.entryNumber} ${l.name || l.description}`}
                                checked={checked}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => selection.toggle(idx, l.lineId, (e.nativeEvent as MouseEvent).shiftKey)}
                              />
                            </Td>
                            <Td className="whitespace-nowrap text-xs">{l.date.slice(0, 10)}</Td>
                            <Td className="whitespace-nowrap">
                              <Badge tone="neutral">{l.sourceType}</Badge>
                            </Td>
                            <Td className="whitespace-nowrap font-mono text-xs text-navy/70">{l.docNum}</Td>
                            <Td className="max-w-[160px] truncate text-xs font-medium text-navy" title={l.name || l.description}>
                              {l.name || l.description}
                            </Td>
                            {showAccountCol && (
                              <Td className="max-w-[170px] truncate text-xs text-navy/80" title={`${l.accountCode} · ${l.accountName}`}>
                                {l.accountCode ? `${l.accountCode} · ${l.accountName}` : l.accountName}
                              </Td>
                            )}
                            <Td className="max-w-[150px] truncate text-xs text-navy/60" title={l.split}>
                              {l.split}
                            </Td>
                            <Td className="max-w-[200px] truncate text-xs text-navy/60" title={l.memo || l.description}>
                              {l.memo && l.memo !== l.name ? l.memo : l.name && l.description !== l.name ? l.description : ''}
                            </Td>
                            {showClass && (
                              <Td className="whitespace-nowrap text-xs text-navy/70">{l.className ?? ''}</Td>
                            )}
                            <Td className="text-center text-xs text-navy/70">
                              {l.cleared === 'reconciled' ? '✔' : l.cleared === 'cleared' ? '*' : ''}
                            </Td>
                            <Td numeric className="whitespace-nowrap text-xs">
                              {l.debit ? money(l.debit) : ''}
                            </Td>
                            <Td numeric className="whitespace-nowrap text-xs">
                              {l.credit ? money(l.credit) : ''}
                            </Td>
                            <Td className="text-center">
                              {l.blockReason ? (
                                <span title={statusTitle} aria-label={statusTitle} className="inline-flex text-amber-600">
                                  <Lock className="h-3.5 w-3.5" />
                                </span>
                              ) : l.isClosingDateLocked ? (
                                <span title={statusTitle} aria-label={statusTitle} className="inline-flex text-navy/45">
                                  <Lock className="h-3.5 w-3.5" />
                                </span>
                              ) : l.classBlockReason && showClass ? (
                                <span title={statusTitle} aria-label={statusTitle} className="inline-flex text-navy/35">
                                  <Info className="h-3.5 w-3.5" />
                                </span>
                              ) : null}
                            </Td>
                          </Tr>
                        );
                      })}
                    </tbody>
                  </Table>
                </div>
              </>
            )}
          </Card>

          {/* Collapsible Bulk Memo & Payee Cleanup (shown when rows are selected) */}
          {selection.selected.size > 0 && (
            <Card className="mt-4 p-4 border-electric/25" data-mass-cleanup="">
              <button
                type="button"
                aria-expanded={cleanupOpen}
                onClick={() => {
                  setCleanupOpen((v) => !v);
                  setCleanupResult(null);
                }}
                className="flex w-full items-center justify-between gap-2 text-left"
              >
                <span className="flex items-center gap-2 text-sm font-bold text-navy">
                  {cleanupOpen ? (
                    <ChevronDown className="h-4 w-4 text-electric" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-4 w-4 text-electric" aria-hidden="true" />
                  )}
                  <Wand2 className="h-4 w-4 text-electric" aria-hidden="true" />
                  Bulk Memo &amp; Payee Cleanup
                  <Badge tone="info">{selection.selected.size} selected</Badge>
                </span>
                <span className="text-xs text-navy/50">
                  {cleanupOpen ? 'Hide' : 'Standardize memos or payees on selected lines'}
                </span>
              </button>

              {cleanupOpen && (
                <div className="mt-4 pt-3 border-t border-slate-100 space-y-3" data-filter-form="">
                  <p className="text-xs text-navy/60">
                    Updates memos on eligible open, unreconciled transactions (syncing original documents) and
                    updates payees strictly on non-A/P, non-A/R checks, credit-card charges, direct deposits,
                    and manual JEs. Ineligible rows (A/P bills, A/R invoices, payments, paychecks, reconciled,
                    or closed periods) are safely skipped with exact reasons.
                  </p>
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                      <Label htmlFor="mc-memo-mode">Memo update</Label>
                      <Select
                        id="mc-memo-mode"
                        value={cleanupMemoAction}
                        onChange={(e) => {
                          setCleanupMemoAction(e.target.value as typeof cleanupMemoAction);
                          setCleanupResult(null);
                        }}
                      >
                        <option value="keep">Keep existing memo</option>
                        <option value="replace">Replace memo with…</option>
                        <option value="append">Append to existing memo…</option>
                        <option value="prefix">Prefix existing memo with…</option>
                        <option value="clear">Clear memo</option>
                      </Select>
                      {cleanupMemoAction !== 'keep' && cleanupMemoAction !== 'clear' && (
                        <Input
                          id="mc-memo-text"
                          aria-label="Memo text"
                          placeholder="e.g. Q1 software subscription"
                          value={cleanupMemoText}
                          onChange={(e) => {
                            setCleanupMemoText(e.target.value);
                            setCleanupResult(null);
                          }}
                        />
                      )}
                    </div>

                    <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3">
                      <Label htmlFor="mc-payee-mode">Payee update (direct expenses, deposits &amp; JEs only)</Label>
                      <Select
                        id="mc-payee-mode"
                        value={cleanupPayeeAction}
                        onChange={(e) => {
                          setCleanupPayeeAction(e.target.value as typeof cleanupPayeeAction);
                          setCleanupResult(null);
                        }}
                      >
                        <option value="keep">Keep existing payee</option>
                        <option value="vendor">Set payee to vendor…</option>
                        <option value="custom">Set custom payee name…</option>
                      </Select>
                      {cleanupPayeeAction === 'vendor' && (
                        <Select
                          id="mc-vendor"
                          aria-label="Select vendor"
                          value={cleanupVendorId}
                          onChange={(e) => {
                            setCleanupVendorId(e.target.value);
                            setCleanupResult(null);
                          }}
                        >
                          <option value="">Choose vendor…</option>
                          {vendors.map((v) => (
                            <option key={v.id} value={v.id}>
                              {v.displayName}
                            </option>
                          ))}
                        </Select>
                      )}
                      {cleanupPayeeAction === 'custom' && (
                        <Input
                          id="mc-payee-text"
                          aria-label="Custom payee name"
                          placeholder="e.g. Amazon"
                          value={cleanupPayeeText}
                          onChange={(e) => {
                            setCleanupPayeeText(e.target.value);
                            setCleanupResult(null);
                          }}
                        />
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      loading={cleanupBusy}
                      disabled={cleanupMemoAction === 'keep' && cleanupPayeeAction === 'keep'}
                      onClick={() => void runBulkCleanup(true)}
                    >
                      Preview impact
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      loading={cleanupBusy}
                      disabled={cleanupMemoAction === 'keep' && cleanupPayeeAction === 'keep'}
                      onClick={() => void runBulkCleanup(false)}
                    >
                      <Wand2 className="h-3.5 w-3.5" /> Apply Cleanup to {selection.selected.size} line(s)
                    </Button>
                  </div>

                  {cleanupResult && (
                    <div className="rounded-lg border border-slate-200 bg-white p-3 text-xs space-y-1.5">
                      <div className="font-semibold text-navy">
                        {cleanupResult.dryRun ? 'Preview:' : 'Completed:'} {cleanupResult.linesUpdated} line(s) across{' '}
                        {cleanupResult.entriesUpdated} transaction(s)
                        {cleanupResult.skipped.length > 0 ? ` · ${cleanupResult.skipped.length} skipped` : ''}
                      </div>
                      {cleanupResult.skipped.length > 0 && (
                        <ul className="list-disc list-inside text-amber-800 space-y-0.5 max-h-28 overflow-y-auto">
                          {cleanupResult.skipped.slice(0, 10).map((s, idx) => (
                            <li key={idx}>{s.reason}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </div>
              )}
            </Card>
          )}

          {/* Sticky Bulk Reclassification Bar */}
          <ReclassifyBar
            accountInputId="rc-new"
            classSelectId="rc-class"
            selectedLines={selectedLineObjects}
            accounts={accountSummaries}
            controlAccountIds={controlIds}
            sourceAccountId={activeAccount?.id ?? null}
            sourceAccountLabel={activeAccount ? `${activeAccount.code ? `${activeAccount.code} · ` : ''}${activeAccount.name}` : null}
            isControlSource={isControl}
            classes={classes}
            showClassOverride={showClass}
            onAccountCreated={(a) =>
              setAccountSummaries((prev) => [
                ...prev,
                {
                  id: a.id,
                  code: a.code,
                  name: a.name,
                  type: a.type,
                  subtype: a.subtype,
                  isActive: a.isActive ?? true,
                  isControl: false,
                  isUncategorized: false,
                  balance: '0.00',
                  periodDebit: '0.00',
                  periodCredit: '0.00',
                  periodNet: '0.00',
                  lineCount: 0,
                  unclassifiedCount: 0,
                },
              ])
            }
            onClearSelection={selection.clear}
            onInspectEntry={setDetailEntryId}
            onSuccess={async () => {
              selection.clear();
              await Promise.all([loadAccounts(), loadLines(), loadHistory()]);
            }}
          />
        </div>
      </div>

      <ConfirmDialog
        open={!!undoTarget}
        title="Undo this reclassification batch?"
        message={
          undoTarget
            ? `Restore ${undoTarget.linesChanged} line(s) across ${undoTarget.entriesChanged} transaction(s) back to their original account/class? Original source forms will also be restored.`
            : ''
        }
        confirmLabel="Undo batch"
        loading={undoing}
        onConfirm={confirmUndo}
        onClose={() => setUndoTarget(null)}
      />
      <EntryDetailModal entryId={detailEntryId} onClose={() => setDetailEntryId(null)} />
    </main>
  );
}

function AccountSidebarRow({
  acct,
  active,
  onSelect,
}: {
  acct: AccountSummary;
  active: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <li>
      <button
        type="button"
        onClick={() => onSelect(acct.id)}
        className={`w-full rounded-lg px-2 py-1.5 text-left transition-colors ${
          active ? 'bg-electric text-white' : 'hover:bg-slate-100 text-navy'
        }`}
      >
        <div className="flex items-center justify-between gap-1.5">
          <span className="truncate text-xs font-medium flex items-center gap-1" title={`${acct.code} · ${acct.name}`}>
            {acct.isControl && (
              <Lock className={`h-3 w-3 shrink-0 ${active ? 'text-white/80' : 'text-navy/40'}`} aria-label="Control account" />
            )}
            <span className="truncate">
              {acct.code ? `${acct.code} · ` : ''}
              {acct.name}
            </span>
          </span>
          <span
            className={`shrink-0 tabular-nums text-[11px] rounded-full px-1.5 ${
              active ? 'bg-white/20 text-white' : 'bg-slate-100 text-navy/60'
            }`}
          >
            {acct.lineCount}
          </span>
        </div>
        <div className={`mt-0.5 flex items-center justify-between text-[11px] tabular-nums ${active ? 'text-white/80' : 'text-navy/50'}`}>
          <span>{acct.isUncategorized ? 'Needs review' : acct.isControl ? 'Class only' : ''}</span>
          <span>{money(acct.periodNet)}</span>
        </div>
      </button>
    </li>
  );
}

export default function ReclassifyPage() {
  return (
    <Suspense fallback={null}>
      <ReclassifyPageContent />
    </Suspense>
  );
}
