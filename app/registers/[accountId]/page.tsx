'use client';
/**
 * Account register — QB-style "Use Register" grid for a single account.
 *
 * Columns: date / number / payee-description / account (the other side, or
 * "-split-") / memo / payment-deposit (labels adapt to the account class, with
 * the debit / credit side under each) / running balance. Oldest first, newest at
 * the bottom (auto-scrolled into view), with date-range + search filters.
 *
 * The blank row at the bottom (RegisterEntryRow) takes a new transaction without
 * leaving the register: it is saved as a check, deposit, transfer, card charge /
 * credit or journal entry (lib/registerEntryPlan.ts).
 *
 * QuickZoom: clicking a row opens its source document page when the entry has a
 * mapped sourceRef (invoice:/bill:/deposit:/…), otherwise it opens the
 * journal-entry detail modal. A "New Transaction" menu shortcuts to the check,
 * deposit, transfer and journal-entry forms.
 *
 * Keyboard (QB): Up / Down / PgUp / PgDn / Home / End move through the transactions, Enter
 * opens one (QuickZoom), typing a payee jumps to it, Ctrl+Y / Ctrl+H show its Transaction
 * Journal / History, Ctrl+G opens the other account's register at the same transaction
 * (?entry=<journal entry> highlights it there), Ctrl+O copies a transaction and Ctrl+V on the
 * blank line pastes it (useListKeys + components/KeyboardCommands.tsx).
 */
import { SUBTYPE_LABELS } from '@/lib/accountTypes';
import { Fragment, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, ArrowLeftRight, Ban, BookOpen, Check, ChevronDown, ChevronRight, Eye, FileText, Lock, Pencil, Plus, Save, Scale, Search, Table2, Trash2, X } from 'lucide-react';
import {
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  Modal,
  PageHeader,
  Select,
  Spinner,
  Th,
  Td,
  toast,
  toastError,
  useListKeys,
} from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import {
  ReclassifyBar,
  type ReclassifyBarAccount,
  type ReclassifyBarClass,
  type ReclassifyBarLine,
} from '@/components/ReclassifyBar';
import { quickReportHref, setActiveListRow } from '@/lib/shortcuts';
import { usePickerKeys } from '@/lib/menuKeys';
import { api, ApiError } from '@/lib/client';
import { Money, formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import { canDoActivity, useMe } from '@/lib/usePermissions';
import { usePreferences } from '@/lib/usePreferences';
import { useRangeSelection } from '@/lib/useRangeSelection';
import { sourceRefLink } from '@/components/EntryDetailModal';
import TransactionDrawer from '@/components/TransactionDrawer';
import { emitCrossWindowDataChange, subscribeCrossWindowDataChange } from '@/lib/crossWindowSync';
import { registerReturnHref, withBackHref } from '@/lib/returnNav';
import { RegisterEntryRow } from '@/components/RegisterEntryRow';
import { RowDropAttachTr, resolveAttachmentTarget } from '@/components/RowDropAttach';
import { SplitTemplatePicker, type ComputedSplitLine } from '@/components/SplitTemplatePicker';
import { ShortcutHintBar } from '@/components/ShortcutHintBar';
import WhyChanged from '@/components/WhyChanged';
import { isEditableTarget } from '@/lib/shortcuts';
import type { SplitTemplateDTO } from '@/lib/types/uxSuite';
import { clearedMark, copyOfRow, registerBody, registerTypeCode, showEntryRow, transferHref } from './registerView';

// ---------------------------------------------------------------------------
// Types (mirror GET /api/registers/[accountId])
// ---------------------------------------------------------------------------

interface RegisterAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype: string;
  balance: string;
  isActive: boolean;
  currency?: string | null;
}

interface RegisterRow {
  lineId: string;
  journalEntryId: string;
  date: string;
  entryNumber: number;
  reference: string | null;
  description: string;
  memo: string | null;
  sourceRef: string | null;
  debit: string | null;
  credit: string | null;
  runningBalance: string;
  /** The other account on the entry, or "-split-" (id null) for several. */
  otherAccount?: { id: string | null; label: string } | null;
  /** Class on this register line (if any). */
  classId?: string | null;
  /** Counter-line ID when the entry has exactly one counter-line (null for splits). */
  otherLineId?: string | null;
  /** Class on the counter-line (2-line entries). */
  otherClassId?: string | null;
  /** The ✓ column: reconciled, cleared in a reconciliation in progress, or not cleared. */
  cleared?: 'reconciled' | 'cleared' | null;
  /** p1 fx: account-currency columns (foreign-currency bank / card accounts only). */
  foreignDebit?: string | null;
  foreignCredit?: string | null;
  foreignRunningBalance?: string;
  exchangeRate?: string | null;
  homeOnly?: boolean;
}

interface RegisterResult {
  account: RegisterAccount;
  openingBalance: string;
  closingBalance: string;
  /** p1 fx: the account's currency (null = home) and balances in it. */
  currency?: string | null;
  homeCurrency?: string | null;
  foreignOpeningBalance?: string | null;
  foreignClosingBalance?: string | null;
  totalRows: number;
  offset: number;
  rows: RegisterRow[];
}

// ---------------------------------------------------------------------------
// Per-account-class column config (QB register conventions)
// ---------------------------------------------------------------------------

type AmountKey = 'increase' | 'decrease';

interface ColumnConfig {
  /** Order + labels of the two amount columns, matching QB per account class. */
  columns: { key: AmountKey; label: string }[];
}

function columnConfig(subtype: string): ColumnConfig {
  switch (subtype) {
    case 'checking':
    case 'savings':
      return {
        columns: [
          { key: 'decrease', label: 'Payment' },
          { key: 'increase', label: 'Deposit' },
        ],
      };
    case 'credit_card':
      return {
        columns: [
          { key: 'increase', label: 'Charge' },
          { key: 'decrease', label: 'Payment' },
        ],
      };
    case 'accounts_receivable':
      return {
        columns: [
          { key: 'increase', label: 'Charge' },
          { key: 'decrease', label: 'Payment' },
        ],
      };
    case 'accounts_payable':
      return {
        columns: [
          { key: 'increase', label: 'Billed' },
          { key: 'decrease', label: 'Paid' },
        ],
      };
    case 'undeposited_funds':
      return {
        columns: [
          { key: 'decrease', label: 'Deposited' },
          { key: 'increase', label: 'Received' },
        ],
      };
    default:
      return {
        columns: [
          { key: 'decrease', label: 'Decrease' },
          { key: 'increase', label: 'Increase' },
        ],
      };
  }
}

/** Map a row's debit/credit to increase/decrease per the account's normal side. */
function amountFor(row: RegisterRow, accountType: string, key: AmountKey, foreign = false): string | null {
  const debitNormal = accountType === 'asset' || accountType === 'expense';
  const dr = foreign ? (row.foreignDebit ?? null) : row.debit;
  const cr = foreign ? (row.foreignCredit ?? null) : row.credit;
  const increase = debitNormal ? dr : cr;
  const decrease = debitNormal ? cr : dr;
  return key === 'increase' ? increase : decrease;
}

/** "Debit" / "Credit": the side of this account an amount column posts to. */
function sideLabel(accountType: string, key: AmountKey): string {
  const debitNormal = accountType === 'asset' || accountType === 'expense';
  return (key === 'increase') === debitNormal ? 'Debit' : 'Credit';
}

function subtypeLabel(subtype: string): string {
  return SUBTYPE_LABELS[subtype as keyof typeof SUBTYPE_LABELS] ?? subtype;
}

// ---------------------------------------------------------------------------
// "New Transaction" shortcut menu
// ---------------------------------------------------------------------------

const NEW_TRANSACTION_LINKS = [
  { href: '/expenses', label: 'Write Check' },
  { href: '/deposits', label: 'Make Deposit' },
  { href: '/transfers', label: 'Transfer Funds' },
  { href: '/journal', label: 'Journal Entry' },
];

function NewTransactionMenu({ accountId, back }: { accountId?: string; back?: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Up / Down / Home / End and a choice's first letter move through it (Windows menus).
  const picker = usePickerKeys<HTMLDivElement>();

  const links = accountId
    ? [
        { href: withBackHref(`/expenses?paymentAccountId=${encodeURIComponent(accountId)}`, back), label: 'Write Check' },
        { href: withBackHref(`/deposits?depositAccountId=${encodeURIComponent(accountId)}`, back), label: 'Make Deposit' },
        { href: withBackHref(`/transfers?fromAccountId=${encodeURIComponent(accountId)}`, back), label: 'Transfer Funds' },
        { href: withBackHref('/journal', back), label: 'Journal Entry' },
      ]
    : NEW_TRANSACTION_LINKS;

  useEffect(() => {
    if (!open) return;
    // Opened from the keyboard or the mouse: the first choice takes the keyboard.
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
    function onClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape') return;
      // Esc closes the menu only (not the window), and the keyboard goes back to its button.
      e.preventDefault();
      setOpen(false);
      ref.current?.querySelector<HTMLElement>('button[aria-haspopup]')?.focus();
    }
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <Button
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Plus className="h-4 w-4" /> New Transaction <ChevronDown className="h-3.5 w-3.5" />
      </Button>
      {open && (
        <div
          ref={menuRef}
          role="menu"
          aria-label="New transaction"
          onKeyDown={picker.onKeyDown}
          className="absolute right-0 mt-2 w-48 rounded-xl bg-white shadow-xl border border-slate-100 py-1.5 z-20"
        >
          {links.map((l) => (
            <Link
              key={l.href}
              href={l.href}
              role="menuitem"
              onClick={() => setOpen(false)}
              className="block px-4 py-2 text-sm text-navy hover:bg-electric/5 hover:text-electric focus:bg-electric/10 outline-none transition-colors"
            >
              {l.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Register page
// ---------------------------------------------------------------------------

/** Rows a register opens on (the newest); "Show all" loads the rest. */
const REGISTER_PAGE_ROWS = 1000;

interface SplitLineDetail {
  id: string;
  accountCode: string;
  accountName: string;
  debit: string | null;
  credit: string | null;
  memo: string | null;
  className: string | null;
}

type SortByOption = 'date' | 'number' | 'payee' | 'amount';

function parseSortBy(raw: string | null): SortByOption {
  return raw === 'number' || raw === 'payee' || raw === 'amount' ? raw : 'date';
}

/** Build register return href preserving date range, search text, sort order, and active entry. */
function buildRegisterBackHref(
  accountId: string,
  opts: { from?: string; to?: string; search?: string; sortBy?: SortByOption; entryId?: string },
): string {
  const base = registerReturnHref(accountId, {
    from: opts.from || undefined,
    to: opts.to || undefined,
    entryId: opts.entryId || undefined,
  });
  const u = new URL(base, 'http://ironbooks.local');
  if (opts.search?.trim()) u.searchParams.set('search', opts.search.trim());
  if (opts.sortBy && opts.sortBy !== 'date') u.searchParams.set('sortBy', opts.sortBy);
  return `${u.pathname}${u.search}`;
}

function RegisterPageInner() {
  const { accountId } = useParams<{ accountId: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();

  const [from, setFrom] = useState(searchParams.get('from') ?? '');
  const [to, setTo] = useState(searchParams.get('to') ?? '');
  const [search, setSearch] = useState(searchParams.get('search') ?? '');
  const [sortBy, setSortBy] = useState<SortByOption>(() => parseSortBy(searchParams.get('sortBy')));
  const [switcherAccounts, setSwitcherAccounts] = useState<RegisterAccount[]>([]);

  const [result, setResult] = useState<RegisterResult | null>(null);
  /** The 'from' the current result was loaded with (drives the opening-balance row). */
  const [resultFrom, setResultFrom] = useState('');
  /** The 'to' and search the current result was loaded with (the entry row and its reload). */
  const [resultTo, setResultTo] = useState('');
  const [resultSearch, setResultSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [detailId, setDetailId] = useState<string | null>(null);
  /** Inline expanded split lines keyed by journalEntryId. */
  const [expandedSplits, setExpandedSplits] = useState<Record<string, SplitLineDetail[] | 'loading' | 'error'>>({});
  // QB register Edit > Void / Delete for one line's transaction.
  const [removal, setRemoval] = useState<{ row: RegisterRow; action: 'void' | 'delete' } | null>(null);
  const [removing, setRemoving] = useState(false);
  /** Show every row instead of the newest REGISTER_PAGE_ROWS (large registers open fast). */
  const [showAll, setShowAll] = useState(false);

  // Direct inline quick-reclassify & bulk reclassify (permission-gated).
  const { me } = useMe();
  const classOn = usePreferences().company.classTrackingEnabled;
  const canReclassify = canDoActivity(me, 'accounting.accountant_tools', 'modify');
  const canEditRegister = canDoActivity(me, 'banking.registers', 'modify');
  const [bulkReclassify, setBulkReclassify] = useState(false);
  const [reclassAccounts, setReclassAccounts] = useState<ReclassifyBarAccount[]>([]);
  const [reclassControlIds, setReclassControlIds] = useState<string[]>([]);
  const [reclassClasses, setReclassClasses] = useState<ReclassifyBarClass[]>([]);
  const [reclassMetaLoaded, setReclassMetaLoaded] = useState(false);
  const [quickReclassRow, setQuickReclassRow] = useState<RegisterRow | null>(null);

  // Inline spreadsheet edit mode state (Pillar 4)
  type InlineDraft = {
    ref: string;
    payeeName: string;
    offsetAccountId: string;
    memo: string;
    classId: string;
  };
  const [inlineEditMode, setInlineEditMode] = useState(false);
  const [inlineDrafts, setInlineDrafts] = useState<Record<string, InlineDraft>>({});
  const [savingInline, setSavingInline] = useState(false);
  const [activeRowKey, setActiveRowKey] = useState<string | null>(null);

  // Saved Split Template -> Quick Split Transaction modal state
  const [pendingSplit, setPendingSplit] = useState<{
    template: SplitTemplateDTO;
    lines: ComputedSplitLine[];
    kind: 'check' | 'deposit';
    date: string;
    payee: string;
    memo: string;
  } | null>(null);
  const [savingSplitTxn, setSavingSplitTxn] = useState(false);

  const ensureReclassMeta = useCallback(async () => {
    if (reclassMetaLoaded) return;
    const [acctRes, clsRes] = await Promise.all([
      api
        .get<{ accounts: ReclassifyBarAccount[]; controlAccountIds: string[] }>('/api/accountant/reclassify?view=accounts')
        .catch(() => null),
      api.get<ReclassifyBarClass[]>('/api/classes').catch(() => [] as ReclassifyBarClass[]),
    ]);
    if (acctRes) {
      setReclassAccounts(acctRes.accounts ?? []);
      setReclassControlIds(acctRes.controlAccountIds ?? []);
      setReclassClasses(Array.isArray(clsRes) ? clsRes : []);
    } else {
      const fallbackAccts = await api.get<ReclassifyBarAccount[]>('/api/accounts').catch(() => []);
      setReclassAccounts(Array.isArray(fallbackAccts) ? fallbackAccts : []);
      setReclassClasses(Array.isArray(clsRes) ? clsRes : []);
    }
    setReclassMetaLoaded(true);
  }, [reclassMetaLoaded]);

  useEffect(() => {
    if (canReclassify || canEditRegister) void ensureReclassMeta();
  }, [canReclassify, canEditRegister, ensureReclassMeta]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const listKeys = useListKeys({ ref: scrollRef });
  /** Snap to bottom on initial load / account switch / explicit filter apply, NOT on in-place reload. */
  const snapToBottomRef = useRef(true);
  const savedScrollTopRef = useRef<number | null>(null);

  const syncUrlParams = useCallback(
    (f: string, t: string, q: string, s: SortByOption) => {
      if (typeof window === 'undefined' || !accountId) return;
      const cur = new URL(window.location.href);
      const backParam = cur.searchParams.get('back');
      const next = new URL(buildRegisterBackHref(accountId, { from: f, to: t, search: q, sortBy: s }), 'http://ironbooks.local');
      if (backParam) next.searchParams.set('back', backParam);
      window.history.replaceState(window.history.state, '', `${next.pathname}${next.search}`);
    },
    [accountId],
  );

  const load = useCallback(
    async (
      fromDate: string,
      toDate: string,
      q: string,
      all = showAll,
      entry?: string | null,
      preserveScroll = false,
    ) => {
      if (!accountId) return;
      if (preserveScroll && scrollRef.current) {
        snapToBottomRef.current = false;
        savedScrollTopRef.current = scrollRef.current.scrollTop;
      } else {
        snapToBottomRef.current = true;
        savedScrollTopRef.current = null;
      }
      setLoading(true);
      try {
        const params = new URLSearchParams();
        if (fromDate) params.set('from', fromDate);
        if (toDate) params.set('to', toDate);
        if (q.trim()) params.set('search', q.trim());
        // Open on the newest rows: years of history would otherwise all be sent and drawn.
        if (!all) params.set('last', String(REGISTER_PAGE_ROWS));
        // Ctrl+G from another register: the rows reach back to that transaction however old.
        if (!all && entry) params.set('entry', entry);
        const qs = params.toString();
        const data = await api.get<{ register: RegisterResult }>(
          `/api/registers/${accountId}${qs ? `?${qs}` : ''}`,
        );
        setResult(data.register);
        setResultFrom(fromDate);
        setResultTo(toDate);
        setResultSearch(q);
      } catch (err) {
        toast(err instanceof ApiError ? err.message : 'Failed to load register.', 'danger');
      } finally {
        setLoading(false);
      }
    },
    [accountId, showAll],
  );

  // Initial load (honors ?from=&to=&search=&sortBy= QuickZoom links, and ?entry= from Ctrl+G).
  useEffect(() => {
    setExpandedSplits({});
    setQuickReclassRow(null);
    load(from, to, search, showAll, searchParams.get('entry'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  // Cross-window live sync (BroadcastChannel + localStorage 'bka:dataChangedAt' fallback): mutations
  // in a docked drawer, torn-off window, or another tab refresh the register in-place while preserving scrollTop.
  useEffect(() => {
    return subscribeCrossWindowDataChange(() => {
      void load(resultFrom, resultTo, resultSearch, showAll, null, true);
    });
  }, [load, resultFrom, resultTo, resultSearch, showAll]);

  // Announce specific register title to WindowList / title bar ("Register — Checking").
  useEffect(() => {
    if (!result?.account?.name) return;
    const label = `Register — ${result.account.name}`;
    window.dispatchEvent(new CustomEvent('ironbooks:window-title', { detail: { label } }));
  }, [result?.account?.name]);

  const toggleSplit = useCallback(async (journalEntryId: string) => {
    setExpandedSplits((prev) => {
      if (journalEntryId in prev) {
        const next = { ...prev };
        delete next[journalEntryId];
        return next;
      }
      return { ...prev, [journalEntryId]: 'loading' };
    });
    // Check if we're opening (not closing) before fetching.
    setExpandedSplits((prev) => {
      if (prev[journalEntryId] !== 'loading') return prev;
      void api
        .get<{ entry: { lines: SplitLineDetail[] } }>(`/api/journal-entries/${journalEntryId}`)
        .then((d) => {
          setExpandedSplits((curr) =>
            curr[journalEntryId] === 'loading' ? { ...curr, [journalEntryId]: d.entry.lines ?? [] } : curr,
          );
        })
        .catch(() => {
          setExpandedSplits((curr) =>
            curr[journalEntryId] === 'loading' ? { ...curr, [journalEntryId]: 'error' } : curr,
          );
        });
      return prev;
    });
  }, []);

  // Load active balance-sheet accounts for the QBD-style register account switcher.
  useEffect(() => {
    let cancelled = false;
    api
      .get<RegisterAccount[]>('/api/accounts')
      .then((list) => {
        if (cancelled || !Array.isArray(list)) return;
        setSwitcherAccounts(
          list
            .filter((a) => a.isActive !== false && ['asset', 'liability', 'equity'].includes(a.type))
            .sort((a, b) => a.code.localeCompare(b.code)),
        );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Newest at bottom: keep the register scrolled to the latest transaction on initial load —
  // unless Ctrl+G / Back-to-Register opened this one at a specific ?entry=, or an in-place reload
  // preserved the user's current scroll position.
  const focusEntry = searchParams.get('entry');
  const focusedEntry = useRef<string | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (savedScrollTopRef.current !== null) {
      el.scrollTop = savedScrollTopRef.current;
      savedScrollTopRef.current = null;
    } else if (snapToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
    // Only this account's rows, fully loaded (Ctrl+G keeps the page while the next one loads).
    if (!focusEntry || focusedEntry.current === focusEntry || !result || loading || result.account?.id !== accountId) return;
    const row = Array.from(el.querySelectorAll<HTMLElement>('tbody > tr[data-journal-entry]')).find(
      (r) => r.getAttribute('data-journal-entry') === focusEntry,
    );
    focusedEntry.current = focusEntry;
    if (!row) {
      toast('That transaction is not in the rows shown here. Check the dates above.', 'info');
      return;
    }
    setActiveListRow(el, row);
    el.focus({ preventScroll: true });
  }, [result, focusEntry, loading, accountId]);

  const handleRowClick = (row: RegisterRow) => {
    const back = buildRegisterBackHref(accountId, {
      from: resultFrom,
      to: resultTo,
      search: resultSearch,
      sortBy,
      entryId: row.journalEntryId,
    });
    // directOnly: editable source documents open their form; system/adjustment/opening-balance
    // entries open EntryDetailModal in-place without kicking the user off the register.
    const source = sourceRefLink(row.sourceRef, row.journalEntryId, back, { directOnly: true });
    if (source) {
      router.push(source.href);
    } else {
      setDetailId(row.journalEntryId);
    }
  };

  const account = result?.account ?? null;
  const config = columnConfig(account?.subtype ?? '');
  // p1 fx: a foreign-currency bank / card register is shown in the account's currency.
  const fxCur = result?.currency ?? null;
  const displayRows = useMemo(() => {
    const rows = result?.rows ?? [];
    if (sortBy === 'date') return rows;
    const copy = rows.slice();
    const rowAmt = (r: RegisterRow) => Math.abs(Number(r.debit ?? r.credit ?? 0));
    copy.sort((a, b) => {
      if (sortBy === 'number') {
        const na = (a.reference ?? String(a.entryNumber)).trim();
        const nb = (b.reference ?? String(b.entryNumber)).trim();
        return na.localeCompare(nb, undefined, { numeric: true }) || String(a.date).localeCompare(String(b.date));
      }
      if (sortBy === 'payee') {
        return a.description.localeCompare(b.description) || String(a.date).localeCompare(String(b.date));
      }
      return rowAmt(b) - rowAmt(a) || String(a.date).localeCompare(String(b.date));
    });
    return copy;
  }, [result?.rows, sortBy]);
  const canReconcile = !!account && ['checking', 'savings', 'credit_card', 'bank', 'cash'].includes(account.subtype);
  const controlIdSet = useMemo(() => new Set(reclassControlIds), [reclassControlIds]);
  const isControlAccount = useMemo(() => {
    if (!account) return false;
    if (controlIdSet.has(account.id)) return true;
    return ['checking', 'savings', 'accounts_receivable', 'accounts_payable', 'credit_card', 'inventory'].includes(account.subtype);
  }, [account, controlIdSet]);

  // Map each visible register row to its reclassifiable target line:
  // - On control registers (Bank / CC / AR / AP): targets the 2-line offset account (`otherLineId`).
  // - On non-control registers (Other Asset / Liability / Equity): targets this register's own line (`lineId`).
  const regReclassMap = useMemo(() => {
    const orderedRowKeys: string[] = [];
    const disabledIds = new Set<string>();
    const indexByRowKey = new Map<string, number>();
    const targetByRowKey = new Map<
      string,
      { line: ReclassifyBarLine; classId: string | null; disableReason?: string }
    >();

    for (const row of displayRows) {
      const idx = orderedRowKeys.length;
      orderedRowKeys.push(row.lineId);
      indexByRowKey.set(row.lineId, idx);

      if (isControlAccount) {
        const isSplit = Boolean(row.otherAccount && !row.otherAccount.id);
        if (isSplit || !row.otherLineId || !row.otherAccount?.id) {
          disabledIds.add(row.lineId);
          targetByRowKey.set(row.lineId, {
            line: { lineId: row.lineId },
            classId: null,
            disableReason: 'Split transaction — expand or open to edit individual lines',
          });
        } else if (controlIdSet.has(row.otherAccount.id)) {
          disabledIds.add(row.lineId);
          targetByRowKey.set(row.lineId, {
            line: { lineId: row.otherLineId, accountId: row.otherAccount.id },
            classId: row.otherClassId ?? null,
            disableReason: 'Transfer or control-account offset cannot be bulk-reclassified',
          });
        } else {
          // On a 2-line balanced entry, the offset line's debit/credit is the mirror of this line.
          targetByRowKey.set(row.lineId, {
            line: {
              lineId: row.otherLineId,
              accountId: row.otherAccount.id,
              debit: row.credit,
              credit: row.debit,
              canAccount: true,
              canClass: true,
            },
            classId: row.otherClassId ?? null,
          });
        }
      } else {
        targetByRowKey.set(row.lineId, {
          line: {
            lineId: row.lineId,
            accountId: account?.id,
            debit: row.debit,
            credit: row.credit,
            canAccount: true,
            canClass: true,
          },
          classId: row.classId ?? null,
        });
      }
    }
    return { orderedRowKeys, disabledIds, indexByRowKey, targetByRowKey };
  }, [displayRows, isControlAccount, controlIdSet, account?.id]);

  const regSelection = useRangeSelection(regReclassMap.orderedRowKeys, {
    disabledIds: regReclassMap.disabledIds,
  });

  useEffect(() => {
    regSelection.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

  useEffect(() => {
    if (!bulkReclassify) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"]')) return;
      e.preventDefault();
      e.stopPropagation();
      setBulkReclassify(false);
      regSelection.clear();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [bulkReclassify, regSelection]);

  const selectedRegLines = useMemo<ReclassifyBarLine[]>(() => {
    const out: ReclassifyBarLine[] = [];
    for (const rowKey of regSelection.selected) {
      if (regReclassMap.disabledIds.has(rowKey)) continue;
      const entry = regReclassMap.targetByRowKey.get(rowKey);
      if (entry) out.push(entry.line);
    }
    return out;
  }, [regSelection.selected, regReclassMap]);

  const selectedRegHasClass = useMemo(() => {
    for (const rowKey of regSelection.selected) {
      if (regReclassMap.targetByRowKey.get(rowKey)?.classId) return true;
    }
    return false;
  }, [regSelection.selected, regReclassMap]);

  const regSelectAllRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (regSelectAllRef.current) regSelectAllRef.current.indeterminate = regSelection.someSelected;
  }, [regSelection.someSelected]);

  const extraCols = bulkReclassify ? 1 : 0;
  const compactMode = bulkReclassify || inlineEditMode;
  const cellPad = compactMode ? 'px-2 py-1.5 text-xs' : undefined;
  const stickyBalanceThClass = compactMode
    ? 'sticky right-0 z-20 !bg-white border-l border-slate-200/80 shadow-[-4px_0_8px_-4px_rgb(var(--shadow-color)/0.16)] px-2 py-1.5 text-xs whitespace-nowrap'
    : 'whitespace-nowrap';
  const stickyBalanceCellClass = (surfaceBg: string) =>
    compactMode
      ? `sticky right-0 z-[5] ${surfaceBg} border-l border-slate-200/70 shadow-[-4px_0_8px_-4px_rgb(var(--shadow-color)/0.14)] px-2 py-1.5 text-xs whitespace-nowrap`
      : 'whitespace-nowrap';

  // Ordered unique journal entry IDs currently shown in the register (for TransactionDrawer Prev/Next stepping).
  const visibleEntryIds = useMemo(() => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const r of displayRows) {
      if (r.journalEntryId && !seen.has(r.journalEntryId)) {
        seen.add(r.journalEntryId);
        ids.push(r.journalEntryId);
      }
    }
    return ids;
  }, [displayRows]);

  // Non-control active destination accounts for inline offset picker & split templates.
  const inlineOffsetAccounts = useMemo(
    () =>
      reclassAccounts
        .filter((a) => a.isActive !== false && !controlIdSet.has(a.id) && a.id !== account?.id)
        .sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }) || a.name.localeCompare(b.name)),
    [reclassAccounts, controlIdSet, account?.id],
  );

  // Determine whether a register row is eligible for inline spreadsheet editing.
  const isInlineRowEditable = useCallback(
    (row: RegisterRow): boolean => {
      if (row.cleared === 'reconciled') return false;
      const isSplit = Boolean(row.otherAccount && !row.otherAccount.id);
      if (isSplit || !row.otherLineId || !row.otherAccount?.id) return false;
      const prefix = row.sourceRef ? row.sourceRef.split(':')[0] : null;
      if (
        prefix &&
        ['paycheck', 'payment', 'customer', 'vendor', 'item_receipt', 'expense_report', 'refund', 'bounced', 'transfer'].includes(prefix)
      ) {
        return false;
      }
      return true;
    },
    [],
  );

  const isInlinePayeeEditable = useCallback((row: RegisterRow): boolean => {
    if (!row.sourceRef || row.sourceRef === 'manual') return true;
    const prefix = row.sourceRef.split(':')[0];
    return prefix === 'expense' || prefix === 'deposit';
  }, []);

  const isInlineRefEditable = useCallback((row: RegisterRow): boolean => {
    if (!row.sourceRef || row.sourceRef === 'manual') return true;
    const prefix = row.sourceRef.split(':')[0];
    return prefix === 'expense';
  }, []);

  const stripPayeePrefix = useCallback((raw: string): string => {
    let out = (raw ?? '').trim();
    const re = /^(?:Check|Credit card charge|Credit card credit|Cash expense|Deposit)\s+[—–-]\s+/i;
    while (re.test(out)) out = out.replace(re, '').trim();
    return out;
  }, []);

  const rowInitialDraft = useCallback(
    (row: RegisterRow): InlineDraft => ({
      ref: row.reference ?? '',
      payeeName: isInlinePayeeEditable(row) ? stripPayeePrefix(row.description ?? '') : (row.description ?? ''),
      offsetAccountId: row.otherAccount?.id ?? '',
      memo: row.memo && row.memo !== row.description ? row.memo : '',
      classId: (isControlAccount ? row.otherClassId : row.classId) ?? '',
    }),
    [isInlinePayeeEditable, stripPayeePrefix, isControlAccount],
  );

  const dirtyInlineEntries = useMemo(() => {
    const out: Array<{
      lineId: string;
      ref?: string | null;
      memo?: string | null;
      payeeName?: string | null;
      offsetAccountId?: string;
      classId?: string | null;
    }> = [];
    for (const row of displayRows) {
      const draft = inlineDrafts[row.lineId];
      if (!draft) continue;
      const base = rowInitialDraft(row);
      const patch: {
        lineId: string;
        ref?: string | null;
        memo?: string | null;
        payeeName?: string | null;
        offsetAccountId?: string;
        classId?: string | null;
      } = { lineId: row.lineId };
      let changed = false;
      if (isInlineRefEditable(row) && draft.ref !== base.ref) {
        patch.ref = draft.ref.trim() || null;
        changed = true;
      }
      if (isInlinePayeeEditable(row) && draft.payeeName !== base.payeeName && draft.payeeName.trim()) {
        patch.payeeName = draft.payeeName.trim();
        changed = true;
      }
      if (draft.offsetAccountId && draft.offsetAccountId !== base.offsetAccountId && !controlIdSet.has(draft.offsetAccountId)) {
        patch.offsetAccountId = draft.offsetAccountId;
        changed = true;
      }
      if (draft.memo !== base.memo) {
        patch.memo = draft.memo.trim() || null;
        changed = true;
      }
      if (classOn && draft.classId !== base.classId) {
        patch.classId = draft.classId || null;
        changed = true;
      }
      if (changed) out.push(patch);
    }
    return out;
  }, [displayRows, inlineDrafts, rowInitialDraft, isInlineRefEditable, isInlinePayeeEditable, controlIdSet, classOn]);

  const dirtyLineIds = useMemo(() => new Set(dirtyInlineEntries.map((e) => e.lineId)), [dirtyInlineEntries]);

  const updateInlineField = useCallback(
    (row: RegisterRow, field: keyof InlineDraft, value: string) => {
      setInlineDrafts((prev) => ({
        ...prev,
        [row.lineId]: { ...(prev[row.lineId] ?? rowInitialDraft(row)), [field]: value },
      }));
    },
    [rowInitialDraft],
  );

  const saveInlineEdits = useCallback(async () => {
    if (!accountId || dirtyInlineEntries.length === 0 || savingInline) return;
    setSavingInline(true);
    try {
      const res = await api.post<{
        updated: number;
        skipped: Array<{ entryNumber: number; reason: string }>;
      }>(`/api/registers/${encodeURIComponent(accountId)}/batch-edit`, {
        edits: dirtyInlineEntries,
        mode: 'skip_ineligible',
      });
      if (res.updated > 0) {
        emitCrossWindowDataChange('register:batch-edit');
        toast(
          `Saved ${res.updated} inline change${res.updated === 1 ? '' : 's'}${res.skipped.length ? ` (${res.skipped.length} skipped)` : ''}.`,
          'success',
        );
      } else if (res.skipped.length > 0) {
        toast(res.skipped[0].reason, 'danger');
      }
      setInlineDrafts({});
      await load(resultFrom, resultTo, resultSearch, showAll, null, true);
    } catch (err) {
      toastError(err, 'Could not save inline register edits.');
    } finally {
      setSavingInline(false);
    }
  }, [accountId, dirtyInlineEntries, savingInline, load, resultFrom, resultTo, resultSearch, showAll]);

  // Inline spreadsheet keyboard controls: Ctrl+S batch save, Escape exits inline edit mode.
  useEffect(() => {
    if (!inlineEditMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector('[role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        e.stopPropagation();
        void saveInlineEdits();
      } else if (e.key === 'Escape' && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        setInlineEditMode(false);
        setInlineDrafts({});
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [inlineEditMode, saveInlineEdits]);

  // Power register row keyboard shortcuts (when focus is not in an input/select and no modal is open):
  // Space = select row in bulk mode, e = toggle inline edit, x = quick-reclassify, p = quick-peek.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(e.target as HTMLElement | null)) return;
      if (document.querySelector('[role="dialog"]')) return;

      const key = e.key.toLowerCase();
      if (key !== ' ' && key !== 'e' && key !== 'x' && key !== 'p') return;

      const activeRow =
        displayRows.find((r) => r.lineId === activeRowKey) ??
        (() => {
          const domEntry = scrollRef.current?.querySelector<HTMLElement>('tr[data-active-row="true"]')?.getAttribute('data-journal-entry');
          return domEntry ? displayRows.find((r) => r.journalEntryId === domEntry) : displayRows[displayRows.length - 1];
        })();

      if (key === 'e' && canEditRegister && account) {
        e.preventDefault();
        setBulkReclassify(false);
        regSelection.clear();
        void ensureReclassMeta();
        setInlineEditMode((v) => {
          if (v) setInlineDrafts({});
          return !v;
        });
        return;
      }

      if (!activeRow) return;

      if (key === 'p') {
        e.preventDefault();
        setDetailId(activeRow.journalEntryId);
      } else if (key === 'x' && canReclassify) {
        const isSplit = Boolean(activeRow.otherAccount && !activeRow.otherAccount.id);
        if (!isSplit && activeRow.otherLineId && activeRow.otherAccount?.id && !controlIdSet.has(activeRow.otherAccount.id)) {
          e.preventDefault();
          void ensureReclassMeta();
          setQuickReclassRow(activeRow);
        }
      } else if (key === ' ' && canReclassify) {
        e.preventDefault();
        if (!bulkReclassify) {
          setInlineEditMode(false);
          setInlineDrafts({});
          setBulkReclassify(true);
          void ensureReclassMeta();
        }
        const idx = regReclassMap.indexByRowKey.get(activeRow.lineId) ?? -1;
        if (idx >= 0 && !regReclassMap.disabledIds.has(activeRow.lineId)) {
          regSelection.toggle(idx, activeRow.lineId, e.shiftKey);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    displayRows,
    activeRowKey,
    canEditRegister,
    canReclassify,
    account,
    bulkReclassify,
    controlIdSet,
    ensureReclassMeta,
    regReclassMap,
    regSelection,
  ]);

  // Navigate spreadsheet cells vertically with Enter / ArrowDown / ArrowUp.
  const handleInlineCellKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>, rowLineId: string, colKey: string) => {
    if (e.key !== 'Enter' && e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    // Allow Select dropdowns to keep native ArrowUp/ArrowDown; Enter moves to next row.
    if (e.currentTarget.tagName === 'SELECT' && e.key !== 'Enter') return;
    e.preventDefault();
    const cells = Array.from(
      scrollRef.current?.querySelectorAll<HTMLElement>(`[data-inline-col="${colKey}"]`) ?? [],
    );
    const curIdx = cells.findIndex((el) => el.getAttribute('data-inline-row') === rowLineId);
    if (curIdx < 0) return;
    const nextIdx = e.key === 'ArrowUp' ? curIdx - 1 : curIdx + 1;
    cells[nextIdx]?.focus();
  }, []);

  async function saveSplitTemplateTransaction(e: React.FormEvent) {
    e.preventDefault();
    if (!pendingSplit || !account) return;
    const nonZeroLines = pendingSplit.lines.filter((l) => {
      try {
        return Money.of(l.amount).abs().greaterThan(0);
      } catch {
        return false;
      }
    });
    if (nonZeroLines.length === 0) {
      toast('Enter a non-zero total amount before posting this split transaction.', 'danger');
      return;
    }
    setSavingSplitTxn(true);
    try {
      const isCard = account.subtype === 'credit_card';
      if (pendingSplit.kind === 'check') {
        if (!pendingSplit.payee.trim()) {
          toast('Enter a payee for this split transaction.', 'danger');
          setSavingSplitTxn(false);
          return;
        }
        await api.post('/api/expenses', {
          payeeName: pendingSplit.payee.trim(),
          date: pendingSplit.date,
          method: isCard ? 'credit_card' : 'check',
          paymentAccountId: account.id,
          memo: pendingSplit.memo.trim() || pendingSplit.template.name,
          lines: nonZeroLines.map((l) => ({
            accountId: l.accountId,
            classId: l.classId,
            amount: l.amount,
            description: l.memo || pendingSplit.memo.trim() || pendingSplit.template.name,
          })),
        });
      } else {
        await api.post('/api/deposits', {
          depositAccountId: account.id,
          date: pendingSplit.date,
          memo: pendingSplit.memo.trim() || pendingSplit.template.name,
          extraLines: nonZeroLines.map((l) => ({
            accountId: l.accountId,
            classId: l.classId,
            amount: l.amount,
            description: l.memo || pendingSplit.payee.trim() || pendingSplit.template.name,
          })),
        });
      }
      emitCrossWindowDataChange('register:split-template');
      toast(`Saved split ${pendingSplit.kind === 'deposit' ? 'deposit' : isCard ? 'credit card charge' : 'check'} from "${pendingSplit.template.name}".`, 'success');
      setPendingSplit(null);
      await load(resultFrom, resultTo, resultSearch);
    } catch (err) {
      toastError(err, 'Could not save split transaction.');
    } finally {
      setSavingSplitTxn(false);
    }
  }

  // QB View Balance: the server blanked every balance for this role (lib/permissions/balances.ts).
  const balancesHidden = Boolean(
    (result as { balanceHidden?: boolean } | null)?.balanceHidden || (account as { balanceHidden?: boolean } | null)?.balanceHidden,
  );
  const bal = (v: string | null | undefined, cur?: string) => (balancesHidden ? 'Hidden' : formatCurrency(v ?? '0', cur));

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title={account ? `Register: ${account.name}` : 'Account Register'}
        icon={BookOpen}
        action={
          <div className="flex flex-wrap items-center gap-2">
            {account && (
              <Link href={quickReportHref('account', account.id)}>
                <Button variant="secondary" size="sm" title="Run QuickReport for this account">
                  <FileText className="h-4 w-4" /> QuickReport
                </Button>
              </Link>
            )}
            {canReconcile && account && (
              <Link href={`/reconcile?accountId=${encodeURIComponent(account.id)}`}>
                <Button variant="secondary" size="sm" title="Reconcile this account">
                  <Scale className="h-4 w-4" /> Reconcile
                </Button>
              </Link>
            )}
            {account && canReclassify && !isControlAccount && (
              <Link
                href={`/accountant/reclassify?accountId=${encodeURIComponent(account.id)}${resultFrom ? `&from=${encodeURIComponent(resultFrom)}` : ''}${resultTo ? `&to=${encodeURIComponent(resultTo)}` : ''}`}
              >
                <Button variant="secondary" size="sm" title="Open Batch Reclassify filtered to this account">
                  <ArrowLeftRight className="h-4 w-4" /> Reclassify…
                </Button>
              </Link>
            )}
            {account && canEditRegister && (
              <Button
                type="button"
                variant={inlineEditMode ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={inlineEditMode}
                onClick={() => {
                  const next = !inlineEditMode;
                  setInlineEditMode(next);
                  if (next) {
                    setBulkReclassify(false);
                    regSelection.clear();
                    void ensureReclassMeta();
                  } else {
                    setInlineDrafts({});
                  }
                }}
                title="Spreadsheet inline edit mode (press E; Ctrl+S to save, Esc to exit)"
              >
                <Table2 className="h-4 w-4" />
                {inlineEditMode ? 'Exit inline edit' : 'Edit inline'}
              </Button>
            )}
            {account && canReclassify && (
              <Button
                type="button"
                variant={bulkReclassify ? 'primary' : 'secondary'}
                size="sm"
                aria-pressed={bulkReclassify}
                onClick={() => {
                  const next = !bulkReclassify;
                  setBulkReclassify(next);
                  if (next) {
                    setInlineEditMode(false);
                    setInlineDrafts({});
                    void ensureReclassMeta();
                  } else regSelection.clear();
                }}
                title={
                  isControlAccount
                    ? 'Select 2-line transactions to bulk-reclassify their offset expense/income account'
                    : 'Select lines in this register to bulk-reclassify'
                }
              >
                <ArrowLeftRight className="h-4 w-4" />
                {bulkReclassify ? 'Done reclassifying' : 'Bulk Reclassify'}
              </Button>
            )}
            {account && canEditRegister && ['checking', 'savings', 'credit_card'].includes(account.subtype) && (
              <SplitTemplatePicker
                accounts={inlineOffsetAccounts.length > 0 ? inlineOffsetAccounts : reclassAccounts}
                classes={reclassClasses}
                triggerLabel="Split Template"
                subtitle="Pick a saved percentage or fixed split template to create a pre-allocated split transaction in this register."
                onApply={(lines, template) => {
                  setPendingSplit({
                    template,
                    lines,
                    kind: 'check',
                    date: new Date().toISOString().slice(0, 10),
                    payee: '',
                    memo: template.description || template.name,
                  });
                }}
              />
            )}
            <NewTransactionMenu
              accountId={accountId}
              back={buildRegisterBackHref(accountId, { from: resultFrom, to: resultTo, search: resultSearch, sortBy })}
            />
          </div>
        }
      />

      {/* Account summary line + QBD Account Switcher */}
      <div className="flex flex-wrap items-center gap-3 mb-4 text-sm">
        <Link
          href="/registers"
          className="inline-flex items-center gap-1 text-electric font-medium hover:underline"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> All registers
        </Link>
        {switcherAccounts.length > 1 && (
          <>
            <span className="text-navy/30">|</span>
            <label data-filter-form="" className="inline-flex items-center gap-1.5 text-xs text-navy/60">
              Switch account
              <Select
                aria-label="Switch register account"
                value={accountId}
                onChange={(e) => {
                  const nextId = e.target.value;
                  if (nextId && nextId !== accountId) router.push(`/registers/${encodeURIComponent(nextId)}`);
                }}
                className="w-auto min-w-[200px] py-1 text-xs"
              >
                {switcherAccounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.code} — {a.name}
                  </option>
                ))}
              </Select>
            </label>
          </>
        )}
        {account && (
          <>
            <span className="text-navy/30">|</span>
            <span className="text-navy/70 font-medium">
              {account.code} — {account.name}
            </span>
            <span className="px-2 py-0.5 rounded-full bg-electric/10 text-electric text-xs">
              {subtypeLabel(account.subtype)}
            </span>
            <span className="ml-auto text-navy/70">
              Current balance:{' '}
              <span
                className={`font-bold tabular-nums ${
                  Number(account.balance) < 0 ? 'text-red-600' : 'text-navy'
                }`}
              >
                {bal(account.balance)}
              </span>{' '}
              <WhyChanged
                title={`the ${account.name} balance`}
                label="Why did it change?"
                query={{ accounts: [account.id] }}
                storageKey={`account:${account.id}`}
              />
            </span>
          </>
        )}
      </div>

      {/* Filters */}
      <Card data-filter-form="" className="p-5 mb-6 flex flex-wrap items-end gap-4">
        <div className="flex-1 min-w-[150px]">
          <Label htmlFor="reg-from">From</Label>
          <Input id="reg-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div className="flex-1 min-w-[150px]">
          <Label htmlFor="reg-to">To</Label>
          <Input id="reg-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <div className="flex-[2] min-w-[220px]">
          <Label htmlFor="reg-search">Search</Label>
          <div className="relative">
            <Search className="h-4 w-4 text-navy/30 absolute left-3 top-1/2 -translate-y-1/2" />
            <Input
              id="reg-search"
              type="search"
              className="pl-9"
              placeholder="Payee, description, ref, memo…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  syncUrlParams(from, to, search, sortBy);
                  load(from, to, search);
                }
              }}
            />
          </div>
        </div>
        <div className="min-w-[160px]">
          <Label htmlFor="reg-sort">Sort by</Label>
          <Select
            id="reg-sort"
            value={sortBy}
            onChange={(e) => {
              const next = parseSortBy(e.target.value);
              setSortBy(next);
              syncUrlParams(resultFrom, resultTo, resultSearch, next);
            }}
          >
            <option value="date">Date (default)</option>
            <option value="number">Number</option>
            <option value="payee">Payee / Description</option>
            <option value="amount">Amount (largest)</option>
          </Select>
        </div>
        <Button
          onClick={() => {
            syncUrlParams(from, to, search, sortBy);
            load(from, to, search);
          }}
          loading={loading}
        >
          Apply
        </Button>
      </Card>

      {/* Inline Spreadsheet Edit mode bar */}
      {inlineEditMode && account && (
        <div
          role="status"
          data-inline-edit-bar=""
          className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50/90 p-3 text-sm text-navy print-hidden"
        >
          <span className="flex-1 min-w-[16rem] text-xs sm:text-sm">
            <strong>Edit inline mode:</strong> Edit Number, Payee, Offset Account, or Memo directly on open 2-line rows.
            Use <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[11px]">Tab</kbd> /{' '}
            <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[11px]">Enter</kbd> /{' '}
            <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[11px]">↓</kbd> to navigate,{' '}
            <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[11px]">Ctrl+S</kbd> to save,{' '}
            <kbd className="rounded border border-amber-300 bg-white px-1 font-mono text-[11px]">Esc</kbd> to exit.
            Reconciled &amp; split rows stay locked.
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={savingInline}
              onClick={() => {
                setInlineDrafts({});
                if (dirtyInlineEntries.length === 0) setInlineEditMode(false);
              }}
            >
              <X className="h-3.5 w-3.5" /> {dirtyInlineEntries.length > 0 ? 'Discard' : 'Close'}
            </Button>
            <Button
              type="button"
              size="sm"
              loading={savingInline}
              disabled={dirtyInlineEntries.length === 0}
              onClick={() => void saveInlineEdits()}
            >
              <Save className="h-3.5 w-3.5" />
              Save {dirtyInlineEntries.length} change{dirtyInlineEntries.length === 1 ? '' : 's'}
            </Button>
          </div>
        </div>
      )}

      {/* Bulk Reclassify mode banner */}
      {bulkReclassify && account && (
        <div
          role="status"
          className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-electric/30 bg-electric/5 p-3 text-sm text-navy print-hidden"
        >
          <span className="flex-1 min-w-[16rem]">
            {isControlAccount
              ? 'Bulk Reclassify: check 2-line transactions below (Shift+Click for ranges) to move their offset Account/Category (e.g. Uncategorized → Office Supplies) without touching this control account. Split transactions and transfers stay locked.'
              : 'Bulk Reclassify: check lines below (Shift+Click for ranges) to move them to another account or class. Press Esc when done.'}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => {
              setBulkReclassify(false);
              regSelection.clear();
            }}
          >
            Done
          </Button>
        </div>
      )}

      {/* Register grid */}
      <Card className="p-0 overflow-hidden">
        {registerBody(loading, !!result) === 'spinner' && (
          <div className="py-16 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        )}

        {registerBody(loading, !!result) === 'unavailable' && (
          <div className="py-16 text-center text-navy/40">
            Could not load this register.{' '}
            <Link href="/registers" className="text-electric font-medium hover:underline">
              Choose another account
            </Link>
          </div>
        )}

        {result && (
          <>
            <div
              {...listKeys}
              data-register-compact={compactMode ? 'true' : undefined}
              className="max-h-[60vh] overflow-auto"
            >
              <table className="w-full border-collapse">
                <thead className="sticky top-0 bg-white z-10">
                  <tr>
                    {bulkReclassify && (
                      <Th className="w-8 px-1.5 py-1.5 print-hidden" data-filter-form="">
                        <input
                          ref={regSelectAllRef}
                          type="checkbox"
                          checked={regSelection.allSelected}
                          disabled={regReclassMap.orderedRowKeys.length === regReclassMap.disabledIds.size}
                          onChange={regSelection.toggleAll}
                          aria-label="Select all eligible register rows"
                          className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle disabled:cursor-not-allowed disabled:opacity-40"
                        />
                      </Th>
                    )}
                    <Th className={cellPad}>Date</Th>
                    <Th className={cellPad}>Number</Th>
                    <Th className={cellPad}>Type</Th>
                    <Th className={cellPad}>Payee / Description</Th>
                    <Th className={cellPad}>Account</Th>
                    <Th className={cellPad}>Memo</Th>
                    {config.columns.map((col) => (
                      <Th key={col.key} numeric className={cellPad}>
                        {col.label}
                        {fxCur ? ` (${fxCur})` : ''}
                        <span className="block text-[10px] font-normal normal-case tracking-normal text-navy/40">
                          {sideLabel(result.account.type, col.key)}
                        </span>
                      </Th>
                    ))}
                    <Th
                      className={compactMode ? 'px-1.5 py-1.5 text-xs text-center' : 'text-center'}
                      title="Cleared: ✔ reconciled, * cleared in a reconciliation in progress"
                    >
                      {'✓'}
                    </Th>
                    <Th numeric className={stickyBalanceThClass} data-sticky-balance="">
                      Balance{fxCur ? ` (${fxCur})` : ''}
                    </Th>
                    {fxCur && (
                      <Th numeric className={cellPad}>
                        Balance ({result.homeCurrency ?? 'home'})
                      </Th>
                    )}
                    <Th className={compactMode ? 'w-20 px-1.5 py-1.5' : 'w-24'}>
                      <span className="sr-only">Quick peek, void or delete</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {resultFrom && (
                    <tr className="bg-slate-50">
                      {bulkReclassify && <Td className="px-1.5 py-1.5 print-hidden" />}
                      <Td className={compactMode ? 'px-2 py-1.5 text-xs whitespace-nowrap text-navy/60' : 'whitespace-nowrap text-navy/60'}>
                        {formatDate(resultFrom)}
                      </Td>
                      <Td className={cellPad} />
                      <Td className={cellPad} />
                      <Td className={compactMode ? 'px-2 py-1.5 text-xs italic text-navy/60' : 'italic text-navy/60'}>
                        Opening Balance
                      </Td>
                      <Td className={cellPad} />
                      <Td className={cellPad} />
                      <Td className={cellPad} />
                      <Td className={cellPad} />
                      <Td className={compactMode ? 'px-1.5 py-1.5 text-xs' : undefined} />
                      <Td
                        numeric
                        data-sticky-balance=""
                        className={`font-semibold ${stickyBalanceCellClass('!bg-slate-50')} ${
                          Number(fxCur ? result.foreignOpeningBalance : result.openingBalance) < 0 ? 'text-red-600' : 'text-navy'
                        }`}
                      >
                        {fxCur ? bal(result.foreignOpeningBalance, fxCur) : bal(result.openingBalance)}
                      </Td>
                      {fxCur && (
                        <Td numeric className={compactMode ? 'px-2 py-1.5 text-xs text-navy/60' : 'text-navy/60'}>
                          {bal(result.openingBalance)}
                        </Td>
                      )}
                      <Td className={compactMode ? 'px-1.5 py-1.5' : undefined} />
                    </tr>
                  )}

                  {result.rows.length < result.totalRows && (
                    <tr>
                      <Td colSpan={(fxCur ? 12 : 11) + extraCols} className="py-2 text-center text-xs text-navy/60">
                        Showing the latest {result.rows.length.toLocaleString('en-US')} of{' '}
                        {result.totalRows.toLocaleString('en-US')} transactions.{' '}
                        <button
                          type="button"
                          className="text-electric font-medium hover:underline"
                          onClick={(e) => {
                            e.stopPropagation();
                            setShowAll(true);
                            // The rest of the rows shown: the dates and search they were loaded
                            // with, not a half-typed search box (as the entry row's reload).
                            load(resultFrom, resultTo, resultSearch, true);
                          }}
                        >
                          Show all
                        </button>{' '}
                        or narrow the dates above.
                      </Td>
                    </tr>
                  )}

                  {result.rows.length === 0 && (
                    <tr>
                      <Td colSpan={(fxCur ? 12 : 11) + extraCols} className="py-12 text-center text-navy/40">
                        No transactions in this register for the selected filters.
                      </Td>
                    </tr>
                  )}

                  {displayRows.map((row) => {
                    const source = sourceRefLink(row.sourceRef, row.journalEntryId, undefined, { directOnly: true });
                    const copy = copyOfRow(row, result.account.type, !!fxCur);
                    const isSplit = Boolean(row.otherAccount && !row.otherAccount.id);
                    const splitState = expandedSplits[row.journalEntryId];
                    const splitOpen = splitState !== undefined;
                    const rowIdx = regReclassMap.indexByRowKey.get(row.lineId) ?? -1;
                    const rowDisabled = regReclassMap.disabledIds.has(row.lineId);
                    const rowDisableReason = regReclassMap.targetByRowKey.get(row.lineId)?.disableReason;
                    const canQuickReclassOffset =
                      canReclassify &&
                      !isSplit &&
                      Boolean(row.otherLineId && row.otherAccount?.id && !controlIdSet.has(row.otherAccount.id));
                    const rowEditable = inlineEditMode && isInlineRowEditable(row);
                    const draft = rowEditable ? (inlineDrafts[row.lineId] ?? rowInitialDraft(row)) : null;
                    const isDirty = dirtyLineIds.has(row.lineId);
                    const attachTarget = resolveAttachmentTarget(row.sourceRef, row.journalEntryId);
                    const attachLabel = row.reference ? `${row.reference} (${row.description})` : row.description || `#${row.entryNumber}`;
                    return (
                      <Fragment key={row.lineId}>
                      <RowDropAttachTr
                        entityType={attachTarget?.entityType}
                        entityId={attachTarget?.entityId}
                        attachLabel={attachLabel}
                        onClick={(e) => {
                          setActiveRowKey(row.lineId);
                          if (scrollRef.current) setActiveListRow(scrollRef.current, e.currentTarget, false);
                        }}
                        onDoubleClick={() => {
                          if (!inlineEditMode) handleRowClick(row);
                        }}
                        className={`group cursor-pointer ${
                          isDirty
                            ? 'bg-amber-50/80 border-l-2 border-l-amber-400 hover:bg-amber-50'
                            : 'hover:bg-electric/5'
                        }`}
                        title={
                          inlineEditMode
                            ? rowEditable
                              ? 'Edit cells inline; Ctrl+S to save'
                              : 'Locked row (reconciled or split)'
                            : source
                              ? `Double-click or press Enter to open ${source.label} · Drop a PDF/image here to attach`
                              : 'Double-click or press Enter to view journal entry · Drop a PDF/image here to attach'
                        }
                        data-row-open=""
                        data-journal-entry={row.journalEntryId}
                        data-list-label={row.description}
                        data-row-date={String(row.date).slice(0, 10)}
                        data-transfer-href={transferHref(row) ?? undefined}
                        data-split={isSplit ? '' : undefined}
                        data-copy-transaction={copy ? JSON.stringify(copy) : undefined}
                      >
                        {bulkReclassify && (
                          <Td
                            data-filter-form=""
                            className="w-8 px-1.5 py-1.5 print-hidden"
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                          >
                            {rowDisabled ? (
                              <span
                                className="inline-flex items-center justify-center text-navy/30"
                                title={rowDisableReason || 'Cannot bulk-reclassify this row'}
                                aria-label={rowDisableReason || 'Cannot reclassify'}
                              >
                                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                              </span>
                            ) : (
                              <input
                                type="checkbox"
                                checked={regSelection.has(row.lineId)}
                                onChange={() => undefined}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (rowIdx >= 0) regSelection.toggle(rowIdx, row.lineId, e.shiftKey);
                                }}
                                aria-label={`Select ${row.description}`}
                                title="Select row (Shift+Click for range)"
                                className="h-3.5 w-3.5 accent-electric cursor-pointer align-middle"
                              />
                            )}
                          </Td>
                        )}
                        <Td className={compactMode ? 'px-2 py-1.5 text-xs whitespace-nowrap' : 'whitespace-nowrap'}>
                          {inlineEditMode && !rowEditable && (
                            <Lock className="inline h-3 w-3 mr-1 text-navy/35" aria-label="Locked" />
                          )}
                          {formatDate(row.date)}
                        </Td>
                        <Td
                          className={
                            compactMode
                              ? 'px-2 py-1.5 text-navy/60 text-xs font-mono whitespace-nowrap'
                              : 'text-navy/60 text-xs font-mono whitespace-nowrap'
                          }
                        >
                          {rowEditable && draft && isInlineRefEditable(row) ? (
                            <input
                              type="text"
                              aria-label={`Reference for ${row.description}`}
                              data-inline-row={row.lineId}
                              data-inline-col="ref"
                              value={draft.ref}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => updateInlineField(row, 'ref', e.target.value)}
                              onKeyDown={(e) => handleInlineCellKeyDown(e, row.lineId, 'ref')}
                              className="w-16 rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs font-mono text-navy focus:border-electric focus:outline-none"
                            />
                          ) : (
                            row.reference ?? `#${row.entryNumber}`
                          )}
                        </Td>
                        <Td
                          className={
                            compactMode
                              ? 'px-2 py-1.5 text-navy/60 text-xs font-mono whitespace-nowrap'
                              : 'text-navy/60 text-xs font-mono whitespace-nowrap'
                          }
                        >
                          {registerTypeCode(row.sourceRef)}
                        </Td>
                        <Td className={compactMode ? 'px-2 py-1.5 text-xs max-w-[160px]' : 'max-w-xs'}>
                          {rowEditable && draft && isInlinePayeeEditable(row) ? (
                            <input
                              type="text"
                              aria-label={`Payee for ${row.description}`}
                              data-inline-row={row.lineId}
                              data-inline-col="payee"
                              value={draft.payeeName}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => updateInlineField(row, 'payeeName', e.target.value)}
                              onKeyDown={(e) => handleInlineCellKeyDown(e, row.lineId, 'payee')}
                              className="w-full min-w-[100px] max-w-[155px] rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs text-navy focus:border-electric focus:outline-none"
                            />
                          ) : (
                            <span className="block truncate" title={row.description}>
                              {row.description}
                            </span>
                          )}
                        </Td>
                        <Td
                          className={
                            compactMode
                              ? 'px-2 py-1.5 text-navy/70 text-xs max-w-[165px]'
                              : 'text-navy/70 text-xs max-w-[220px]'
                          }
                          title={row.otherAccount?.label ?? ''}
                        >
                          {rowEditable && draft && (!controlIdSet.has(row.otherAccount?.id ?? '') || (!isControlAccount && classOn && reclassClasses.length > 0)) ? (
                            <div className="flex flex-col gap-1">
                              {!controlIdSet.has(row.otherAccount?.id ?? '') ? (
                                <select
                                  aria-label={`Offset account for ${row.description}`}
                                  data-inline-row={row.lineId}
                                  data-inline-col="account"
                                  value={draft.offsetAccountId}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => updateInlineField(row, 'offsetAccountId', e.target.value)}
                                  onKeyDown={(e) => handleInlineCellKeyDown(e, row.lineId, 'account')}
                                  className="w-full min-w-[120px] max-w-[160px] rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs text-navy focus:border-electric focus:outline-none"
                                >
                                  {row.otherAccount?.id && !inlineOffsetAccounts.some((a) => a.id === row.otherAccount?.id) && (
                                    <option value={row.otherAccount.id}>{row.otherAccount.label}</option>
                                  )}
                                  {inlineOffsetAccounts.map((a) => (
                                    <option key={a.id} value={a.id}>
                                      {a.code ? `${a.code} · ${a.name}` : a.name}
                                    </option>
                                  ))}
                                </select>
                              ) : (
                                <span className="block truncate">{row.otherAccount?.label ?? ''}</span>
                              )}
                              {classOn && reclassClasses.length > 0 && (
                                <select
                                  aria-label={`Class for ${row.description}`}
                                  data-inline-row={row.lineId}
                                  data-inline-col="class"
                                  value={draft.classId}
                                  onClick={(e) => e.stopPropagation()}
                                  onChange={(e) => updateInlineField(row, 'classId', e.target.value)}
                                  onKeyDown={(e) => handleInlineCellKeyDown(e, row.lineId, 'class')}
                                  className="w-full min-w-[120px] max-w-[160px] rounded border border-slate-200 bg-white px-1.5 py-0.5 text-[11px] text-navy/80 focus:border-electric focus:outline-none"
                                >
                                  <option value="">No class</option>
                                  {reclassClasses
                                    .filter((c) => c.isActive !== false)
                                    .map((c) => (
                                      <option key={c.id} value={c.id}>
                                        {c.name}
                                      </option>
                                    ))}
                                </select>
                              )}
                            </div>
                          ) : isSplit ? (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void toggleSplit(row.journalEntryId);
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-0.5 rounded bg-electric/10 px-1.5 py-0.5 text-xs font-medium text-electric hover:bg-electric/20"
                              title="Show split lines inline"
                              aria-expanded={splitOpen}
                            >
                              {splitOpen ? (
                                <ChevronDown className="h-3 w-3" aria-hidden="true" />
                              ) : (
                                <ChevronRight className="h-3 w-3" aria-hidden="true" />
                              )}
                              -split-
                            </button>
                          ) : canQuickReclassOffset ? (
                            <span className="inline-flex items-center gap-1 max-w-full">
                              <span className="truncate">{row.otherAccount?.label ?? ''}</span>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void ensureReclassMeta();
                                  setQuickReclassRow(row);
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                className="print-hidden shrink-0 opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-0.5 text-navy/40 hover:bg-electric/10 hover:text-electric transition-opacity"
                                title={`Quick-reclassify ${row.otherAccount?.label ?? 'account'}`}
                                aria-label={`Quick-reclassify account for ${row.description}`}
                              >
                                <Pencil className="h-3 w-3" aria-hidden="true" />
                              </button>
                            </span>
                          ) : (
                            <span className="block truncate">{row.otherAccount?.label ?? ''}</span>
                          )}
                        </Td>
                        {/* A line memo that only repeats the description (checks write "Check — payee") adds nothing. */}
                        <Td
                          className={
                            compactMode
                              ? 'px-2 py-1.5 text-navy/50 text-xs max-w-[135px] truncate'
                              : 'text-navy/50 text-xs max-w-[180px] truncate'
                          }
                          title={row.memo ?? ''}
                        >
                          {rowEditable && draft ? (
                            <input
                              type="text"
                              aria-label={`Memo for ${row.description}`}
                              data-inline-row={row.lineId}
                              data-inline-col="memo"
                              value={draft.memo}
                              placeholder="Memo…"
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => updateInlineField(row, 'memo', e.target.value)}
                              onKeyDown={(e) => handleInlineCellKeyDown(e, row.lineId, 'memo')}
                              className="w-full min-w-[95px] max-w-[135px] rounded border border-slate-200 bg-white px-1.5 py-0.5 text-xs text-navy focus:border-electric focus:outline-none"
                            />
                          ) : (
                            row.memo && row.memo !== row.description ? row.memo : ''
                          )}
                        </Td>
                        {config.columns.map((col) => {
                          const amount = amountFor(row, result.account.type, col.key, !!fxCur);
                          return (
                            <Td
                              key={col.key}
                              numeric
                              className={compactMode ? 'px-2 py-1.5 text-xs whitespace-nowrap' : 'whitespace-nowrap'}
                            >
                              {amount ? formatCurrency(amount, fxCur ?? undefined) : ''}
                              {fxCur && row.homeOnly && col.key === 'increase' && (
                                <span className="block text-[10px] text-navy/40">Home currency adjustment</span>
                              )}
                            </Td>
                          );
                        })}
                        <Td
                          className={
                            compactMode
                              ? 'px-1.5 py-1.5 text-xs text-center text-navy/70'
                              : 'text-center text-navy/70'
                          }
                        >
                          {clearedMark(row.cleared)}
                        </Td>
                        <Td
                          numeric
                          data-sticky-balance=""
                          className={`font-semibold ${stickyBalanceCellClass(isDirty ? '!bg-amber-50' : '!bg-white')} ${
                            Number(fxCur ? row.foreignRunningBalance : row.runningBalance) < 0 ? 'text-red-600' : 'text-navy'
                          }`}
                        >
                          {fxCur ? bal(row.foreignRunningBalance, fxCur) : bal(row.runningBalance)}
                        </Td>
                        {fxCur && (
                          <Td
                            numeric
                            className={compactMode ? 'px-2 py-1.5 text-xs text-navy/60 whitespace-nowrap' : 'text-navy/60'}
                            title={row.exchangeRate ? `Rate ${Number(row.exchangeRate)}` : undefined}
                          >
                            {bal(row.runningBalance)}
                          </Td>
                        )}
                        <Td className={compactMode ? 'px-1.5 py-1.5 whitespace-nowrap' : 'whitespace-nowrap'}>
                          <span className="inline-flex gap-0.5">
                            <button
                              type="button"
                              title="Quick peek journal entry & history (P / Ctrl+Y)"
                              aria-label={`Quick peek ${row.description}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setDetailId(row.journalEntryId);
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="rounded p-1 text-navy/30 hover:bg-electric/10 hover:text-electric"
                            >
                              <Eye className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Void this transaction (kept, amounts set to zero)"
                              aria-label={`Void ${row.description}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRemoval({ row, action: 'void' });
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="rounded p-1 text-navy/30 hover:bg-slate-100 hover:text-navy"
                            >
                              <Ban className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              title="Delete this transaction"
                              aria-label={`Delete ${row.description}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRemoval({ row, action: 'delete' });
                              }}
                              onDoubleClick={(e) => e.stopPropagation()}
                              className="rounded p-1 text-navy/30 hover:bg-red-50 hover:text-red-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </span>
                        </Td>
                      </RowDropAttachTr>
                      {splitOpen && (
                        <tr data-list-skip="" className="bg-slate-50/90">
                          <td colSpan={(fxCur ? 12 : 11) + extraCols} className="px-6 py-2.5 border-b border-slate-200 text-xs">
                            {splitState === 'loading' ? (
                              <span className="text-navy/50">Loading split lines…</span>
                            ) : splitState === 'error' ? (
                              <span className="text-red-600">Could not load split lines.</span>
                            ) : (
                              <div className="space-y-1">
                                <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wide text-navy/45">
                                  <span>Split breakdown</span>
                                  <button
                                    type="button"
                                    onClick={() => handleRowClick(row)}
                                    className="text-electric hover:underline normal-case font-medium"
                                  >
                                    Edit split transaction →
                                  </button>
                                </div>
                                <div className="divide-y divide-slate-200/70 rounded-lg border border-slate-200 bg-white">
                                  {splitState.map((l) => (
                                    <div key={l.id} className="grid grid-cols-[1fr_1fr_auto_auto] gap-3 px-3 py-1.5 items-center">
                                      <span className="text-navy font-medium truncate">
                                        <span className="font-mono text-[11px] text-navy/50 mr-1.5">{l.accountCode}</span>
                                        {l.accountName}
                                      </span>
                                      <span className="text-navy/60 truncate">
                                        {[l.memo, l.className].filter(Boolean).join(' · ')}
                                      </span>
                                      <span className="tabular-nums text-navy/70 w-24 text-right">
                                        {l.debit ? `Dr ${formatCurrency(l.debit)}` : ''}
                                      </span>
                                      <span className="tabular-nums text-navy/70 w-24 text-right">
                                        {l.credit ? `Cr ${formatCurrency(l.credit)}` : ''}
                                      </span>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                      </Fragment>
                    );
                  })}
                  {showEntryRow(resultSearch) && !bulkReclassify && !inlineEditMode && (
                    <RegisterEntryRow
                      register={result.account}
                      columns={config.columns}
                      colSpanAfter={fxCur ? 4 : 3}
                      from={resultFrom}
                      to={resultTo}
                      onSaved={() => load(resultFrom, resultTo, resultSearch)}
                    />
                  )}
                </tbody>
              </table>
            </div>

            {/* Footer: ending balance for the selected range */}
            <div className="flex items-center justify-between px-4 py-3 border-t-2 border-navy/20 bg-slate-50">
              <span className="text-xs text-navy/50">
                {result.totalRows} transaction{result.totalRows === 1 ? '' : 's'}
                {resultSearch.trim() ? ' (filtered)' : ''}
                {sortBy !== 'date' ? ' · Sorted view (running balance reflects date order)' : ''}
                {' · Double-click or press Enter to open'}
              </span>
              <span className="font-bold text-navy">
                Ending Balance:{' '}
                <span
                  className={`tabular-nums text-lg ${
                    Number(result.closingBalance) < 0 ? 'text-red-600' : 'text-emerald'
                  }`}
                >
                  {fxCur ? bal(result.foreignClosingBalance, fxCur) : bal(result.closingBalance)}
                </span>
                {fxCur && (
                  <span className="ml-3 text-sm font-semibold text-navy/60">
                    ({bal(result.closingBalance)} {result.homeCurrency ?? ''})
                  </span>
                )}
              </span>
            </div>
          </>
        )}
      </Card>

      {bulkReclassify && canReclassify && account && (
        <div data-filter-form="" className="print-hidden">
          <ReclassifyBar
            selectedLines={selectedRegLines}
            accounts={reclassAccounts}
            controlAccountIds={reclassControlIds}
            sourceAccountId={!isControlAccount ? account.id : null}
            sourceAccountLabel={!isControlAccount ? `${account.code} · ${account.name}` : null}
            isControlSource={false}
            classes={reclassClasses}
            showClassOverride={selectedRegHasClass}
            onAccountCreated={(a) =>
              setReclassAccounts((prev) => [
                ...prev,
                { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
              ])
            }
            onSuccess={async () => {
              regSelection.clear();
              emitCrossWindowDataChange('register:reclassify');
              await load(resultFrom, resultTo, resultSearch, showAll, null, true);
            }}
            onClearSelection={regSelection.clear}
            onInspectEntry={setDetailId}
          />
        </div>
      )}

      <QuickReclassifyRegisterModal
        row={quickReclassRow}
        accounts={reclassAccounts}
        controlAccountIds={reclassControlIds}
        classes={reclassClasses}
        classOn={classOn}
        onAccountCreated={(a) =>
          setReclassAccounts((prev) => [
            ...prev,
            { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
          ])
        }
        onClose={() => setQuickReclassRow(null)}
        onSaved={async () => {
          setQuickReclassRow(null);
          emitCrossWindowDataChange('register:quick-reclassify');
          await load(resultFrom, resultTo, resultSearch, showAll, null, true);
        }}
      />

      <TransactionDrawer
        entryId={detailId}
        entryIds={visibleEntryIds}
        onSelectEntry={(id) => setDetailId(id)}
        onClose={() => setDetailId(null)}
        back={
          detailId
            ? buildRegisterBackHref(accountId, {
                from: resultFrom,
                to: resultTo,
                search: resultSearch,
                sortBy,
                entryId: detailId,
              })
            : undefined
        }
        onMutated={() => void load(resultFrom, resultTo, resultSearch, showAll, null, true)}
      />
      <ConfirmDialog
        open={removal !== null}
        title={removal?.action === 'delete' ? 'Delete this transaction?' : 'Void this transaction?'}
        message={
          removal
            ? removal.action === 'delete'
              ? `${removal.row.description} on ${formatDate(removal.row.date)} will be deleted. General Journal entries can be deleted; checks, deposits, bills and other forms are voided instead so their history is kept (you'll be told if so). A reconciled transaction or one in a closed period can't be changed.`
              : `${removal.row.description} on ${formatDate(removal.row.date)} will be voided: it stays in the register with its amounts set to zero. A reconciled transaction or one in a closed period can't be voided.`
            : null
        }
        confirmLabel={removal?.action === 'delete' ? 'Delete' : 'Void'}
        tone="danger"
        loading={removing}
        onConfirm={async () => {
          if (!removal) return;
          setRemoving(true);
          try {
            await api.del(
              `/api/registers/${accountId}?entryId=${encodeURIComponent(removal.row.journalEntryId)}&action=${removal.action}`,
            );
            emitCrossWindowDataChange('register:remove');
            toast(removal.action === 'delete' ? 'Transaction deleted.' : 'Transaction voided.', 'success');
            setRemoval(null);
            await load(resultFrom, resultTo, resultSearch, showAll, null, true);
          } catch (err) {
            toastError(err, removal.action === 'delete' ? 'Could not delete the transaction.' : 'Could not void the transaction.');
          } finally {
            setRemoving(false);
          }
        }}
        onClose={() => setRemoval(null)}
      />
      {/* Quick Split Transaction confirmation modal (from SplitTemplatePicker) */}
      <Modal
        open={pendingSplit !== null}
        onClose={() => setPendingSplit(null)}
        title={pendingSplit ? `Post Split from "${pendingSplit.template.name}"` : 'Split Transaction'}
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <>
            <Button variant="secondary" type="button" onClick={() => setPendingSplit(null)} disabled={savingSplitTxn}>
              Cancel
            </Button>
            <Button type="submit" form="reg-split-template-form" loading={savingSplitTxn}>
              <Check className="h-4 w-4" /> Post split transaction
            </Button>
          </>
        }
      >
        {pendingSplit && account && (
          <form id="reg-split-template-form" onSubmit={saveSplitTemplateTransaction} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="reg-st-kind">Transaction type</Label>
                <Select
                  id="reg-st-kind"
                  value={pendingSplit.kind}
                  onChange={(e) =>
                    setPendingSplit((prev) => (prev ? { ...prev, kind: e.target.value as 'check' | 'deposit' } : prev))
                  }
                >
                  <option value="check">{account.subtype === 'credit_card' ? 'Credit Card Charge' : 'Check / Expense'}</option>
                  {account.subtype !== 'credit_card' && <option value="deposit">Deposit</option>}
                </Select>
              </div>
              <div>
                <Label htmlFor="reg-st-date">Date</Label>
                <Input
                  id="reg-st-date"
                  type="date"
                  required
                  value={pendingSplit.date}
                  onChange={(e) =>
                    setPendingSplit((prev) => (prev ? { ...prev, date: e.target.value } : prev))
                  }
                />
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Label htmlFor="reg-st-payee">{pendingSplit.kind === 'deposit' ? 'Received from (optional)' : 'Payee'}</Label>
                <Input
                  id="reg-st-payee"
                  required={pendingSplit.kind === 'check'}
                  placeholder="e.g. City Power & Light"
                  value={pendingSplit.payee}
                  onChange={(e) =>
                    setPendingSplit((prev) => (prev ? { ...prev, payee: e.target.value } : prev))
                  }
                  autoFocus
                />
              </div>
              <div>
                <Label htmlFor="reg-st-memo">Memo</Label>
                <Input
                  id="reg-st-memo"
                  value={pendingSplit.memo}
                  onChange={(e) =>
                    setPendingSplit((prev) => (prev ? { ...prev, memo: e.target.value } : prev))
                  }
                />
              </div>
            </div>
            <div className="divide-y divide-slate-100 rounded-xl border border-slate-200 bg-slate-50/70 text-xs">
              {pendingSplit.lines.map((l, idx) => {
                const a = reclassAccounts.find((x) => x.id === l.accountId);
                return (
                  <div key={idx} className="flex items-center justify-between gap-2 px-3 py-2">
                    <span className="truncate font-medium text-navy">
                      {a ? `${a.code ? `${a.code} · ` : ''}${a.name}` : l.accountId}
                      {l.memo ? <span className="font-normal text-navy/55"> · {l.memo}</span> : null}
                    </span>
                    <span className="tabular-nums font-semibold text-navy">{formatCurrency(l.amount)}</span>
                  </div>
                );
              })}
            </div>
          </form>
        )}
      </Modal>

      <ShortcutHintBar
        storageKey="ib.shortcutHintBar.register.dismissed"
        hints={[
          { keys: 'Space', label: 'Select' },
          { keys: 'E', label: 'Edit inline' },
          { keys: 'X', label: 'Reclassify' },
          { keys: 'P', label: 'Quick peek' },
          { keys: 'Ctrl+S', label: 'Save inline' },
          { keys: 'Ctrl+Shift+C', label: 'Switch company' },
        ]}
      />
    </main>
  );
}

export default function RegisterPage() {
  return (
    <Suspense
      fallback={
        <main className="min-h-screen bg-offwhite p-8 font-sans">
          <div className="py-16 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        </main>
      }
    >
      <RegisterPageInner />
    </Suspense>
  );
}

/** Compact modal to quickly reclassify a 2-line register transaction's offset account / class. */
function QuickReclassifyRegisterModal({
  row,
  accounts,
  controlAccountIds,
  classes,
  classOn,
  onAccountCreated,
  onClose,
  onSaved,
}: {
  row: RegisterRow | null;
  accounts: ReclassifyBarAccount[];
  controlAccountIds: string[];
  classes: ReclassifyBarClass[];
  classOn: boolean;
  onAccountCreated: (a: { id: string; code: string; name: string; type: string; subtype: string; isActive: boolean }) => void;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const [newAccountId, setNewAccountId] = useState('');
  const [classMode, setClassMode] = useState<'keep' | 'clear' | string>('keep');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!row) return;
    setNewAccountId('');
    setClassMode('keep');
  }, [row]);

  const controlSet = useMemo(() => new Set(controlAccountIds), [controlAccountIds]);
  const targetAccounts = useMemo(
    () =>
      accounts.filter(
        (a) =>
          a.isActive !== false &&
          !controlSet.has(a.id) &&
          (!row?.otherAccount?.id || a.id !== row.otherAccount.id),
      ),
    [accounts, controlSet, row?.otherAccount?.id],
  );
  const accountChoices = useMemo(
    () =>
      targetAccounts.map((a) => ({
        id: a.id,
        label: a.code ? `${a.code} · ${a.name}` : a.name,
        terms: [a.code, a.name].filter(Boolean),
      })),
    [targetAccounts],
  );
  const activeClasses = useMemo(() => classes.filter((c) => c.isActive !== false), [classes]);
  const showClass = Boolean(row && (classOn || row.otherClassId));
  const canSubmit = Boolean(row?.otherLineId && (newAccountId || (showClass && classMode !== 'keep')));

  async function save() {
    if (!row?.otherLineId || !canSubmit) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = { lineIds: [row.otherLineId], mode: 'all' };
      if (newAccountId) body.newAccountId = newAccountId;
      if (showClass && classMode !== 'keep') {
        body.newClassId = classMode === 'clear' ? null : classMode;
      }
      await api.post('/api/accountant/reclassify', body);
      toast('Account reclassified. Press Ctrl+Z to undo.', 'success');
      await onSaved();
    } catch (err) {
      toastError(err, 'Could not reclassify this transaction.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={Boolean(row && row.otherLineId)}
      onClose={onClose}
      title="Quick reclassify account"
      confirmChanges={false}
      showReturnLink={false}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button loading={saving} disabled={!canSubmit} onClick={() => void save()}>
            Save reclassification
          </Button>
        </>
      }
    >
      {row && (
        <div className="space-y-4">
          <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-navy/80 space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2 font-semibold text-navy">
              <span>
                {formatDate(row.date)} · {row.description}
              </span>
              <span className="tabular-nums">
                {row.debit ? formatCurrency(row.debit) : row.credit ? formatCurrency(row.credit) : ''}
              </span>
            </div>
            {row.otherAccount?.label && (
              <div className="text-navy/60">
                Current offset account: <span className="font-medium text-navy">{row.otherAccount.label}</span>
              </div>
            )}
          </div>

          <div>
            <Label htmlFor="reg-quick-reclass-account">Move offset account to</Label>
            <AccountSelect
              id="reg-quick-reclass-account"
              aria-label="Move offset account to"
              placeholder="Search destination account…"
              value={newAccountId}
              onChange={setNewAccountId}
              choices={accountChoices}
              accounts={accounts}
              onAccountCreated={onAccountCreated}
            />
          </div>

          {showClass && (
            <div>
              <Label htmlFor="reg-quick-reclass-class">Change class to</Label>
              <Select id="reg-quick-reclass-class" value={classMode} onChange={(e) => setClassMode(e.target.value)}>
                <option value="keep">Keep same class</option>
                <option value="clear">Clear class (No class)</option>
                {classOn &&
                  activeClasses.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
              </Select>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
