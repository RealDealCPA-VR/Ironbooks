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
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { ArrowLeft, Ban, BookOpen, ChevronDown, FileText, Plus, Scale, Search, Trash2 } from 'lucide-react';
import {
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  PageHeader,
  Select,
  Spinner,
  Th,
  Td,
  toast,
  toastError,
  useListKeys,
} from '@/components/ui';
import { quickReportHref, setActiveListRow } from '@/lib/shortcuts';
import { usePickerKeys } from '@/lib/menuKeys';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import EntryDetailModal, { sourceRefLink } from '@/components/EntryDetailModal';
import { registerReturnHref, withBackHref } from '@/lib/returnNav';
import { RegisterEntryRow } from '@/components/RegisterEntryRow';
import WhyChanged from '@/components/WhyChanged';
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

function RegisterPageInner() {
  const { accountId } = useParams<{ accountId: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();

  const [from, setFrom] = useState(searchParams.get('from') ?? '');
  const [to, setTo] = useState(searchParams.get('to') ?? '');
  const [search, setSearch] = useState('');
  const [sortBy, setSortBy] = useState<'date' | 'number' | 'payee' | 'amount'>('date');
  const [switcherAccounts, setSwitcherAccounts] = useState<RegisterAccount[]>([]);

  const [result, setResult] = useState<RegisterResult | null>(null);
  /** The 'from' the current result was loaded with (drives the opening-balance row). */
  const [resultFrom, setResultFrom] = useState('');
  /** The 'to' and search the current result was loaded with (the entry row and its reload). */
  const [resultTo, setResultTo] = useState('');
  const [resultSearch, setResultSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [detailId, setDetailId] = useState<string | null>(null);
  // QB register Edit > Void / Delete for one line's transaction.
  const [removal, setRemoval] = useState<{ row: RegisterRow; action: 'void' | 'delete' } | null>(null);
  const [removing, setRemoving] = useState(false);
  /** Show every row instead of the newest REGISTER_PAGE_ROWS (large registers open fast). */
  const [showAll, setShowAll] = useState(false);

  const scrollRef = useRef<HTMLDivElement>(null);
  const listKeys = useListKeys({ ref: scrollRef });

  const load = useCallback(
    async (fromDate: string, toDate: string, q: string, all = showAll, entry?: string | null) => {
      if (!accountId) return;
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

  // Initial load (honors ?from=&to= QuickZoom links from reports, and ?entry= from Ctrl+G).
  useEffect(() => {
    load(from, to, search, showAll, searchParams.get('entry'));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [accountId]);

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

  // Newest at bottom: keep the register scrolled to the latest transaction — unless Ctrl+G in
  // another register opened this one at a transaction (?entry=), which is highlighted instead.
  const focusEntry = searchParams.get('entry');
  const focusedEntry = useRef<string | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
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
    const back = registerReturnHref(accountId, {
      from: resultFrom || undefined,
      to: resultTo || undefined,
      entryId: row.journalEntryId,
    });
    const source = sourceRefLink(row.sourceRef, row.journalEntryId, back);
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
            <NewTransactionMenu
              accountId={accountId}
              back={registerReturnHref(accountId, { from: resultFrom || undefined, to: resultTo || undefined })}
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
            <label className="inline-flex items-center gap-1.5 text-xs text-navy/60">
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
      <Card className="p-5 mb-6 flex flex-wrap items-end gap-4">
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
              className="pl-9"
              placeholder="Payee, description, ref, memo…"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') load(from, to, search);
              }}
            />
          </div>
        </div>
        <div className="min-w-[160px]">
          <Label htmlFor="reg-sort">Sort by</Label>
          <Select id="reg-sort" value={sortBy} onChange={(e) => setSortBy(e.target.value as 'date' | 'number' | 'payee' | 'amount')}>
            <option value="date">Date (default)</option>
            <option value="number">Number</option>
            <option value="payee">Payee / Description</option>
            <option value="amount">Amount (largest)</option>
          </Select>
        </div>
        <Button onClick={() => load(from, to, search)} loading={loading}>
          Apply
        </Button>
      </Card>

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
            <div {...listKeys} className="max-h-[60vh] overflow-y-auto">
              <table className="w-full border-collapse">
                <thead className="sticky top-0 bg-white z-10">
                  <tr>
                    <Th>Date</Th>
                    <Th>Number</Th>
                    <Th>Type</Th>
                    <Th>Payee / Description</Th>
                    <Th>Account</Th>
                    <Th>Memo</Th>
                    {config.columns.map((col) => (
                      <Th key={col.key} numeric>
                        {col.label}
                        {fxCur ? ` (${fxCur})` : ''}
                        <span className="block text-[10px] font-normal normal-case tracking-normal text-navy/40">
                          {sideLabel(result.account.type, col.key)}
                        </span>
                      </Th>
                    ))}
                    <Th className="text-center" title="Cleared: ✔ reconciled, * cleared in a reconciliation in progress">{'✓'}</Th>
                    <Th numeric>Balance{fxCur ? ` (${fxCur})` : ''}</Th>
                    {fxCur && <Th numeric>Balance ({result.homeCurrency ?? 'home'})</Th>}
                    <Th className="w-16">
                      <span className="sr-only">Void or delete</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {resultFrom && (
                    <tr className="bg-slate-50">
                      <Td className="whitespace-nowrap text-navy/60">{formatDate(resultFrom)}</Td>
                      <Td />
                      <Td />
                      <Td className="italic text-navy/60">Opening Balance</Td>
                      <Td />
                      <Td />
                      <Td />
                      <Td />
                      <Td />
                      <Td
                        numeric
                        className={`font-semibold ${
                          Number(fxCur ? result.foreignOpeningBalance : result.openingBalance) < 0 ? 'text-red-600' : 'text-navy'
                        }`}
                      >
                        {fxCur ? bal(result.foreignOpeningBalance, fxCur) : bal(result.openingBalance)}
                      </Td>
                      {fxCur && <Td numeric className="text-navy/60">{bal(result.openingBalance)}</Td>}
                      <Td />
                    </tr>
                  )}

                  {result.rows.length < result.totalRows && (
                    <tr>
                      <Td colSpan={fxCur ? 12 : 11} className="py-2 text-center text-xs text-navy/60">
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
                      <Td colSpan={fxCur ? 12 : 11} className="py-12 text-center text-navy/40">
                        No transactions in this register for the selected filters.
                      </Td>
                    </tr>
                  )}

                  {displayRows.map((row) => {
                    const source = sourceRefLink(row.sourceRef);
                    const copy = copyOfRow(row, result.account.type, !!fxCur);
                    return (
                      <tr
                        key={row.lineId}
                        onClick={(e) => {
                          if (scrollRef.current) setActiveListRow(scrollRef.current, e.currentTarget, false);
                        }}
                        onDoubleClick={() => handleRowClick(row)}
                        className="hover:bg-electric/5 cursor-pointer"
                        title={
                          source
                            ? `Double-click or press Enter to open ${source.label}`
                            : 'Double-click or press Enter to view journal entry'
                        }
                        data-row-open=""
                        data-journal-entry={row.journalEntryId}
                        data-list-label={row.description}
                        data-row-date={String(row.date).slice(0, 10)}
                        data-transfer-href={transferHref(row) ?? undefined}
                        data-split={row.otherAccount && !row.otherAccount.id ? '' : undefined}
                        data-copy-transaction={copy ? JSON.stringify(copy) : undefined}
                      >
                        <Td className="whitespace-nowrap">{formatDate(row.date)}</Td>
                        <Td className="text-navy/60 text-xs font-mono whitespace-nowrap">
                          {row.reference ?? `#${row.entryNumber}`}
                        </Td>
                        <Td className="text-navy/60 text-xs font-mono whitespace-nowrap">{registerTypeCode(row.sourceRef)}</Td>
                        <Td className="max-w-xs">
                          <span className="block truncate" title={row.description}>
                            {row.description}
                          </span>
                        </Td>
                        <Td className="text-navy/70 text-xs max-w-[200px] truncate" title={row.otherAccount?.label ?? ''}>
                          {row.otherAccount?.label ?? ''}
                        </Td>
                        {/* A line memo that only repeats the description (checks write "Check — payee") adds nothing. */}
                        <Td className="text-navy/50 text-xs max-w-[180px] truncate" title={row.memo ?? ''}>
                          {row.memo && row.memo !== row.description ? row.memo : ''}
                        </Td>
                        {config.columns.map((col) => {
                          const amount = amountFor(row, result.account.type, col.key, !!fxCur);
                          return (
                            <Td key={col.key} numeric>
                              {amount ? formatCurrency(amount, fxCur ?? undefined) : ''}
                              {fxCur && row.homeOnly && col.key === 'increase' && (
                                <span className="block text-[10px] text-navy/40">Home currency adjustment</span>
                              )}
                            </Td>
                          );
                        })}
                        <Td className="text-center text-navy/70">{clearedMark(row.cleared)}</Td>
                        <Td
                          numeric
                          className={`font-semibold ${
                            Number(fxCur ? row.foreignRunningBalance : row.runningBalance) < 0 ? 'text-red-600' : 'text-navy'
                          }`}
                        >
                          {fxCur ? bal(row.foreignRunningBalance, fxCur) : bal(row.runningBalance)}
                        </Td>
                        {fxCur && (
                          <Td numeric className="text-navy/60" title={row.exchangeRate ? `Rate ${Number(row.exchangeRate)}` : undefined}>
                            {bal(row.runningBalance)}
                          </Td>
                        )}
                        <Td className="whitespace-nowrap">
                          <span className="inline-flex gap-0.5">
                            <button
                              type="button"
                              title="Void this transaction (kept, amounts set to zero)"
                              aria-label={`Void ${row.description}`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setRemoval({ row, action: 'void' });
                              }}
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
                              className="rounded p-1 text-navy/30 hover:bg-red-50 hover:text-red-600"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </span>
                        </Td>
                      </tr>
                    );
                  })}
                  {showEntryRow(resultSearch) && (
                    <RegisterEntryRow
                      register={result.account}
                      columns={config.columns}
                      colSpanAfter={fxCur ? 4 : 3}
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

      <EntryDetailModal
        entryId={detailId}
        onClose={() => setDetailId(null)}
        back={
          detailId
            ? registerReturnHref(accountId, {
                from: resultFrom || undefined,
                to: resultTo || undefined,
                entryId: detailId,
              })
            : undefined
        }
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
            toast(removal.action === 'delete' ? 'Transaction deleted.' : 'Transaction voided.', 'success');
            setRemoval(null);
            await load(resultFrom, resultTo, resultSearch);
          } catch (err) {
            toastError(err, removal.action === 'delete' ? 'Could not delete the transaction.' : 'Could not void the transaction.');
          } finally {
            setRemoving(false);
          }
        }}
        onClose={() => setRemoval(null)}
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
