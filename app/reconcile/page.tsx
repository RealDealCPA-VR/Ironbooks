'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { CheckSquare, ChevronUp, ExternalLink, FileText, Plus, Upload } from 'lucide-react';
import { sourceFormHref } from '@/lib/reports/drilldown';
import {
  AmountInput,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  Input,
  Label,
  Modal,
  PageHeader,
  SearchInput,
  Select,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast, toastError,
} from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import { type AttachmentInfo, uploadFiles } from '@/components/AttachmentPanel';
import { Help } from '@/components/Help';
import LoadFailed from '@/components/LoadFailed';
import SplitDocumentViewer, { detectDocumentKind } from '@/components/SplitDocumentViewer';
import { api, ApiError } from '@/lib/client';
import { formatCurrency, Money } from '@/lib/money';
import { canFinishReconciliation, reconcilesAsLiability, statementLineAmount } from '@/lib/reconcileRules';
import { isBankAccount, isCreditCardAccount } from '@/lib/accountTypes';
import { formatDate as fmtDate, localDateISO, todayISO } from '@/lib/dates';
import type { TypeaheadChoice } from '@/lib/typeahead';
// cmdbar: "reconcile checking" opens this page with the account picked.
import { usePrefill } from '@/lib/commands/usePrefill';
import { applyClearedAnswer } from './reconcileMath';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface BankAccount {
  id: string;
  /** Linked GL account id. */
  accountId: string;
  bankName: string;
  accountNumber: string;
  glAccountName: string;
  glAccountCode: string;
  /** GL type / detail type of the linked account (a card is paid from a bank account only). */
  glAccountType?: string;
  glAccountSubtype?: string | null;
  currency?: string | null;
  lastReconciledDate: string | null;
  lastReconciledBalance: string | null;
}

interface Reconciliation {
  id: string;
  bankAccountId: string;
  statementDate: string;
  statementBalance: string;
  reconciledBalance: string | null;
  status: string;
  createdAt: string;
  completedAt: string | null;
  bankName: string;
  accountNumber: string;
}

interface ClearableLine {
  journalEntryLineId: string;
  journalEntryId: string;
  date: string;
  description: string;
  /** Check number / reference (QB's Chk # column). */
  reference?: string | null;
  debit: string | null;
  credit: string | null;
  memo: string | null;
  isCleared: boolean;
}

interface Progress {
  reconciliationId: string;
  statementBalance: string;
  clearedBalance: string;
  difference: string;
}

interface ReconcileInfo {
  bankAccountId: string;
  bankName: string;
  glAccountId: string;
  glAccountName: string;
  glAccountCode: string;
  glType: string;
  /** Credit Card subtype only: the badge and the "Write a check for the balance" offer. */
  isCreditCard: boolean;
  /** Any liability (card, loan, line of credit): amounts read with the liability sign. */
  isLiability?: boolean;
  lastReconciledDate: string | null;
  beginningBalance: string;
  recomputedBalance: string;
  discrepancy: string;
  /** Latest downloaded bank balance from a Web Connect (.qbo/.ofx/.qfx) import, if present. */
  lastFeedBalance?: string | null;
  lastFeedBalanceDate?: string | null;
  /** p1 fx: account currency (null = home) — every amount on this page is in it. */
  currency?: string | null;
}

interface GLAccount {
  id: string;
  code: string;
  name: string;
  type: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmt(v: string | null | undefined, currency?: string | null) {
  if (v == null) return '—';
  return formatCurrency(v, currency ?? undefined);
}

/** Last calendar day of the previous month in local time, as YYYY-MM-DD. */
function lastDayOfPreviousMonthISO(now: Date = new Date()): string {
  return localDateISO(new Date(now.getFullYear(), now.getMonth(), 0));
}

function statusTone(status: string): 'info' | 'success' | 'warning' | 'neutral' {
  if (status === 'in_progress') return 'info';
  if (status === 'completed') return 'success';
  if (status === 'undone') return 'warning';
  return 'neutral';
}

function statusLabel(status: string): string {
  if (status === 'in_progress') return 'In Progress';
  if (status === 'completed') return 'Completed';
  if (status === 'undone') return 'Undone';
  return status;
}

/** The amount as the statement shows it (a card's or loan's charges / borrowings +, its payments −). */
function lineAmount(line: ClearableLine, isLiability: boolean): string {
  return statementLineAmount(line, isLiability);
}

/** Finish is offered only at a difference of exactly 0.00 (lib/reconcileRules.ts, the service's rule). */
function differenceClose(difference: string): boolean {
  return canFinishReconciliation(difference);
}

// ---------------------------------------------------------------------------
// Start Reconciliation form
// ---------------------------------------------------------------------------

/** A Bank or Credit Card account in the chart that has no bank-account record yet (QB reconciles them all). */
interface UnlinkedGlAccount {
  id: string;
  code: string;
  name: string;
}

function StartForm({
  bankAccounts,
  unlinked,
  onLinked,
  onStarted,
  onUndone,
}: {
  bankAccounts: BankAccount[];
  unlinked: UnlinkedGlAccount[];
  /** A chart account was picked: its bank-account record now exists (reload the list). */
  onLinked: () => Promise<void>;
  onStarted: (recon: Reconciliation) => void;
  onUndone: () => void;
}) {
  const [bankAccountId, setBankAccountId] = useState('');
  const [statementDate, setStatementDate] = useState(() => lastDayOfPreviousMonthISO());
  const statementDateDirtyRef = useRef(false);
  const [statementBalance, setStatementBalance] = useState('');
  const [saving, setSaving] = useState(false);
  const [info, setInfo] = useState<ReconcileInfo | null>(null);
  const [undoing, setUndoing] = useState(false);
  const [confirmUndo, setConfirmUndo] = useState(false);
  usePrefill(
    'reconcile',
    (p) => {
      if (p.bankAccountId && bankAccounts.some((b) => b.id === p.bankAccountId)) {
        setBankAccountId(p.bankAccountId);
        setTimeout(() => document.getElementById('recon-statement-date')?.focus(), 50);
      }
    },
    bankAccounts.length > 0,
  );

  // Deep links: Needs attention > Reconcile (?account=<bank account id>&through=YYYY-MM-DD) and the
  // month-end close checklist (?bankAccountId=...&statementDate=YYYY-MM-DD) pick the account and date.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const account = q.get('account') ?? q.get('bankAccountId');
    const through = q.get('through') ?? q.get('statementDate');
    if (account && bankAccounts.some((b) => b.id === account)) setBankAccountId(account);
    if (through && /^\d{4}-\d{2}-\d{2}$/.test(through)) {
      statementDateDirtyRef.current = true;
      setStatementDate(through);
    }
  }, [bankAccounts]);

  // Load Begin-Reconciliation info (beginning balance, last reconciled,
  // discrepancy check) whenever the selected bank account changes.
  useEffect(() => {
    setInfo(null);
    if (!bankAccountId) return;
    let cancelled = false;
    api
      .get<ReconcileInfo>(`/api/reconciliations/info?bankAccountId=${bankAccountId}`)
      .then((i) => {
        if (!cancelled) {
          setInfo(i);
          if (!statementDateDirtyRef.current) {
            if (i.lastFeedBalanceDate && /^\d{4}-\d{2}-\d{2}/.test(i.lastFeedBalanceDate)) {
              setStatementDate(i.lastFeedBalanceDate.slice(0, 10));
            } else {
              setStatementDate(lastDayOfPreviousMonthISO());
            }
          }
        }
      })
      .catch((err) => {
        toastError(err, 'Failed to load account info.');
      });
    return () => {
      cancelled = true;
    };
  }, [bankAccountId]);

  async function handleStart(e?: React.FormEvent) {
    e?.preventDefault();
    if (!bankAccountId || !statementDate || !statementBalance) {
      toast('All fields are required.', 'danger');
      return;
    }
    setSaving(true);
    try {
      const recon = await api.post<Reconciliation>('/api/reconciliations', {
        bankAccountId,
        statementDate: new Date(statementDate).toISOString(),
        statementBalance,
      });
      toast('Reconciliation started.', 'success');
      onStarted(recon);
    } catch (err) {
      toastError(err, 'Failed to start reconciliation.');
    } finally {
      setSaving(false);
    }
  }

  async function handleUndo() {
    if (!info) return;
    setUndoing(true);
    try {
      // The reconciliation shown here: refused if another window undid or finished one since.
      const undone = await api.post<{ adjustmentsKept?: Array<{ description: string; amount: string }> }>('/api/reconciliations/undo', {
        bankAccountId,
        expectStatementDate: info.lastReconciledDate,
      });
      const kept = undone?.adjustmentsKept ?? [];
      toast(
        kept.length
          ? `Last reconciliation undone. Still in the register: ${kept
              .map((k) => `${k.description} ${formatCurrency(k.amount, info.currency ?? undefined)}`)
              .join(', ')}. Tick ${kept.length === 1 ? 'it' : 'them'} when you reconcile again; do not enter ${kept.length === 1 ? 'it' : 'them'} a second time.`
          : 'Last reconciliation undone.',
        kept.length ? 'info' : 'success',
      );
      // Refresh the info panel and the history list.
      const refreshed = await api.get<ReconcileInfo>(
        `/api/reconciliations/info?bankAccountId=${bankAccountId}`,
      );
      setInfo(refreshed);
      onUndone();
    } catch (err) {
      toastError(err, 'Failed to undo reconciliation.');
    } finally {
      setUndoing(false);
      setConfirmUndo(false);
    }
  }

  const hasDiscrepancy = info != null && !Money.isZero(info.discrepancy);
  const startCurrency = info?.currency ?? bankAccounts.find((b) => b.id === bankAccountId)?.currency ?? undefined;

  return (
    <Card className="p-6 max-w-lg">
      <h2 className="text-lg font-bold text-navy mb-1 flex items-center gap-1.5">
        Start New Reconciliation <Help term="reconcile" side="bottom" />
      </h2>
      <p className="text-sm text-navy/50 mb-4">
        Have your bank statement handy. Enter its date and ending balance, then tick each
        transaction that appears on it until the difference is 0.00.
      </p>
      <form onSubmit={handleStart} className="space-y-4">
        <div>
          <Label htmlFor="recon-bank-account" required>Bank Account</Label>
          <Select
            id="recon-bank-account"
            value={bankAccountId}
            onChange={async (e) => {
              const value = e.target.value;
              if (!value.startsWith('gl:')) {
                setBankAccountId(value);
                return;
              }
              // A chart account with no bank-account record yet (a converted or new company file):
              // link it now, as QuickBooks reconciles every Bank and Credit Card account directly.
              const gl = unlinked.find((a) => `gl:${a.id}` === value);
              if (!gl) return;
              try {
                const created = await api.post<{ id: string }>('/api/bank-accounts', {
                  accountId: gl.id,
                  bankName: gl.name,
                  accountNumber: '',
                });
                await onLinked();
                setBankAccountId(created.id);
              } catch (err) {
                toastError(err, 'Could not set up that account for reconciling.');
              }
            }}
          >
            <option value="">Select bank account…</option>
            {bankAccounts.map((ba) => (
              <option key={ba.id} value={ba.id}>
                {ba.bankName} – {ba.glAccountCode} {ba.glAccountName}
              </option>
            ))}
            {unlinked.map((a) => (
              <option key={`gl:${a.id}`} value={`gl:${a.id}`}>
                {a.code} {a.name}
              </option>
            ))}
          </Select>
        </div>

        {info && (
          <div className="rounded-lg bg-slate-50 border border-slate-200 p-4 space-y-1 text-sm">
            <div className="flex justify-between">
              <span className="text-navy/60">Beginning Balance</span>
              <span className="font-mono font-semibold text-navy">
                {fmt(info.beginningBalance, startCurrency)}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-navy/60">Last Reconciled</span>
              <span className="text-navy">{fmtDate(info.lastReconciledDate)}</span>
            </div>
            {info.lastFeedBalance != null && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-200/70">
                <span className="text-navy/60">
                  Downloaded Bank Balance
                  {info.lastFeedBalanceDate ? ` (${fmtDate(info.lastFeedBalanceDate)})` : ''}
                </span>
                <span className="inline-flex items-center gap-2">
                  <span className="font-mono font-semibold text-navy">{fmt(info.lastFeedBalance, startCurrency)}</span>
                  <button
                    type="button"
                    className="text-xs font-semibold text-electric hover:underline"
                    onClick={() => {
                      setStatementBalance(info.lastFeedBalance ?? '');
                      if (info.lastFeedBalanceDate && /^\d{4}-\d{2}-\d{2}/.test(info.lastFeedBalanceDate)) {
                        statementDateDirtyRef.current = true;
                        setStatementDate(info.lastFeedBalanceDate.slice(0, 10));
                      }
                    }}
                  >
                    Use
                  </button>
                </span>
              </div>
            )}
            {info.isCreditCard && (
              <div className="pt-1">
                <Badge tone="info">Credit Card Account</Badge>
              </div>
            )}
            {info.currency && (
              <p className="pt-1 text-xs text-navy/60">
                This account is in {info.currency}. Enter the statement ending balance in {info.currency}, as printed on the statement.
              </p>
            )}
            {hasDiscrepancy && (
              <div className="mt-2 rounded-md bg-gold/10 border border-gold/40 p-2 text-navy text-xs">
                <strong>Beginning balance discrepancy of {fmt(info.discrepancy, startCurrency)}.</strong>{' '}
                A previously reconciled transaction was voided or changed (recomputed cleared
                balance: {fmt(info.recomputedBalance, startCurrency)}). See the{' '}
                <Link href="/reports/reconciliation" className="underline">
                  Reconciliation Discrepancy report
                </Link>{' '}
                to locate it, or undo the last reconciliation to repair.
              </div>
            )}
            {info.lastReconciledDate && (
              <div className="pt-2">
                <Button type="button" size="sm" variant="secondary" onClick={() => setConfirmUndo(true)}>
                  Undo Last Reconciliation
                </Button>
              </div>
            )}
          </div>
        )}

        <div>
          <Label htmlFor="recon-statement-date" required>Statement Date</Label>
          <Input
            id="recon-statement-date"
            type="date"
            value={statementDate}
            onChange={(e) => {
              statementDateDirtyRef.current = true;
              setStatementDate(e.target.value);
            }}
          />
        </div>
        <div>
          <Label htmlFor="recon-statement-balance" required>
            Statement Ending Balance <Help term="statement-ending-balance" />
          </Label>
          <AmountInput
            id="recon-statement-balance"
            placeholder="0.00"
            value={statementBalance}
            onChange={(e) => setStatementBalance(e.target.value)}
          />
        </div>
        <Button type="submit" loading={saving}>
          Start Reconciliation
        </Button>
      </form>

      <ConfirmDialog
        open={confirmUndo}
        title="Undo last reconciliation?"
        message={`Undo the last completed reconciliation for ${info?.bankName ?? 'this account'}? Its cleared transactions will become un-cleared and the beginning balance will roll back to the previous statement. A service charge or interest entered with it stays in the register: tick it when you reconcile again, and do not enter it a second time.`}
        confirmLabel="Undo"
        tone="danger"
        loading={undoing}
        onConfirm={handleUndo}
        onClose={() => setConfirmUndo(false)}
      />
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Reconcile session (clearable lines + progress)
// ---------------------------------------------------------------------------

function ReconcileSession({
  recon,
  bankAccounts,
  onComplete,
}: {
  recon: Reconciliation;
  bankAccounts: BankAccount[];
  onComplete: () => void;
}) {
  const [lines, setLines] = useState<ClearableLine[]>([]);
  const router = useRouter();
  const [progress, setProgress] = useState<Progress | null>(null);
  const [info, setInfo] = useState<ReconcileInfo | null>(null);
  const reconBankAccount = bankAccounts.find((b) => b.id === recon.bankAccountId);
  const sessionCurrency = info?.currency ?? reconBankAccount?.currency ?? undefined;
  const returnHref = `/reconcile?account=${encodeURIComponent(recon.bankAccountId)}`;
  const [glAccounts, setGlAccounts] = useState<GLAccount[]>([]);
  const [showAdjustments, setShowAdjustments] = useState(false);
  const [loadingLines, setLoadingLines] = useState(true);
  const [completing, setCompleting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [confirmAdjust, setConfirmAdjust] = useState(false);
  const [markingAll, setMarkingAll] = useState(false);
  /** Unmark All asks first: it throws away every tick made so far in this reconciliation. */
  const [confirmUnmarkAll, setConfirmUnmarkAll] = useState(false);
  /** Lines whose cleared mark is being saved (each stays disabled until its own answer). */
  const [toggling, setToggling] = useState<ReadonlySet<string>>(() => new Set());
  /** Toggles sent so far: only the latest answer's totals are shown (answers can cross). */
  const toggleSeq = useRef(0);
  /** Toggles still waiting; when several overlapped, the totals are read again once all answered. */
  const inFlight = useRef(0);
  const overlapped = useRef(false);
  const [editBalance, setEditBalance] = useState('');
  const [editStatementDate, setEditStatementDate] = useState(() =>
    recon.statementDate ? new Date(recon.statementDate).toISOString().slice(0, 10) : '',
  );
  const [displayedStatementDate, setDisplayedStatementDate] = useState(recon.statementDate);
  const [savingBalance, setSavingBalance] = useState(false);
  // QB Reconcile options: Hide transactions after statement date (checked by default), search, sort.
  const [hideAfterDate, setHideAfterDate] = useState(true);
  const [searchTerm, setSearchTerm] = useState('');
  const [sortBy, setSortBy] = useState<'date' | 'amount' | 'description' | 'reference'>('date');

  // Service charge / interest earned inputs
  const [chargeAmount, setChargeAmount] = useState('');
  const [chargeAccountId, setChargeAccountId] = useState('');
  const [interestAmount, setInterestAmount] = useState('');
  const [interestAccountId, setInterestAccountId] = useState('');
  // A foreign-currency account: the rate for the adjustments (blank = the Currencies list's rate,
  // which is today's, not the statement's).
  const [adjRate, setAdjRate] = useState('');
  const [applyingAdjustments, setApplyingAdjustments] = useState(false);

  // Pay credit card prompt (shown after completing a CC reconciliation)
  const [showPayCC, setShowPayCC] = useState(false);
  const [payAccountId, setPayAccountId] = useState('');
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(() => todayISO());
  // A foreign-currency card: the rate on the payment date (blank = the Currencies list's rate).
  const [payRate, setPayRate] = useState('');
  const [paying, setPaying] = useState(false);

  // Side-by-side bank statement PDF/image viewer (loaded lazily when toggled open)
  const [showStatement, setShowStatement] = useState(false);
  const [statementLocalFile, setStatementLocalFile] = useState<File | null>(null);
  const [statementLocalUrl, setStatementLocalUrl] = useState<string | null>(null);
  const [statementAttachments, setStatementAttachments] = useState<AttachmentInfo[]>([]);
  const [statementAttachmentsLoaded, setStatementAttachmentsLoaded] = useState(false);
  const [selectedAttachmentId, setSelectedAttachmentId] = useState('');
  const [statementDragOver, setStatementDragOver] = useState(false);
  const [savingStatement, setSavingStatement] = useState(false);
  const statementFileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!statementLocalFile) {
      setStatementLocalUrl(null);
      return;
    }
    const url = URL.createObjectURL(statementLocalFile);
    setStatementLocalUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [statementLocalFile]);

  const loadStatementAttachments = useCallback(async () => {
    try {
      const [attached, allDocs] = await Promise.all([
        api
          .get<AttachmentInfo[]>(
            `/api/attachments?entityType=reconciliation&entityId=${encodeURIComponent(recon.id)}`,
          )
          .catch(() => [] as AttachmentInfo[]),
        api.get<AttachmentInfo[]>('/api/attachments?all=1&limit=100').catch(() => [] as AttachmentInfo[]),
      ]);
      const seen = new Set<string>();
      const merged: AttachmentInfo[] = [];
      for (const item of [...(Array.isArray(attached) ? attached : []), ...(Array.isArray(allDocs) ? allDocs : [])]) {
        if (!item?.id || seen.has(item.id)) continue;
        if (detectDocumentKind(item.mimeType, item.filename) === 'unsupported') continue;
        seen.add(item.id);
        merged.push(item);
      }
      setStatementAttachments(merged);
      setStatementAttachmentsLoaded(true);
      const attachedFirst = (Array.isArray(attached) ? attached : []).find(
        (a) => detectDocumentKind(a.mimeType, a.filename) !== 'unsupported',
      );
      if (attachedFirst) {
        setSelectedAttachmentId((prev) => prev || attachedFirst.id);
      }
    } catch {
      setStatementAttachmentsLoaded(true);
    }
  }, [recon.id]);

  useEffect(() => {
    if (showStatement && !statementAttachmentsLoaded) {
      void loadStatementAttachments();
    }
  }, [showStatement, statementAttachmentsLoaded, loadStatementAttachments]);

  function pickLocalStatement(file: File | null | undefined) {
    if (!file) return;
    if (detectDocumentKind(file.type, file.name) === 'unsupported') {
      toast('Choose a PDF or image (JPG, PNG, WebP) bank statement.', 'danger');
      return;
    }
    setStatementLocalFile(file);
    setSelectedAttachmentId('');
  }

  async function saveLocalStatement() {
    if (!statementLocalFile) return;
    setSavingStatement(true);
    try {
      const saved = await uploadFiles([statementLocalFile], {
        entityType: 'reconciliation',
        entityId: recon.id,
      });
      if (saved[0]) {
        toast('Statement attached to this reconciliation.', 'success');
        setStatementLocalFile(null);
        setSelectedAttachmentId(saved[0].id);
        await loadStatementAttachments();
      }
    } finally {
      setSavingStatement(false);
    }
  }

  const selectedStatementAttachment = statementAttachments.find((a) => a.id === selectedAttachmentId) ?? null;
  const statementViewerSrc = statementLocalUrl
    ? statementLocalUrl
    : selectedStatementAttachment
      ? `/api/attachments/${selectedStatementAttachment.id}?inline=1`
      : null;
  const statementViewerDownload = statementLocalUrl
    ? statementLocalUrl
    : selectedStatementAttachment
      ? `/api/attachments/${selectedStatementAttachment.id}`
      : null;
  const statementViewerFilename =
    statementLocalFile?.name ?? selectedStatementAttachment?.filename ?? 'Bank Statement';
  const statementViewerMime =
    statementLocalFile?.type ?? selectedStatementAttachment?.mimeType ?? null;

  // Load account info (beginning balance / CC detection) + GL accounts for the
  // service charge / interest selects.
  useEffect(() => {
    api
      .get<ReconcileInfo>(`/api/reconciliations/info?bankAccountId=${recon.bankAccountId}`)
      .then(setInfo)
      .catch(() => {});
    api
      .get<GLAccount[]>('/api/accounts')
      .then(setGlAccounts)
      .catch(() => {});
  }, [recon.bankAccountId]);

  const loadLines = useCallback(async (hideAfter = hideAfterDate) => {
    setLoadingLines(true);
    try {
      const clearableUrl = hideAfter
        ? `/api/reconciliations/${recon.id}/clearable`
        : `/api/reconciliations/${recon.id}/clearable?includeAfterStatementDate=true`;
      const [fetchedLines, fetchedProgress] = await Promise.all([
        api.get<ClearableLine[]>(clearableUrl),
        api.get<Progress>(`/api/reconciliations/${recon.id}`),
      ]);
      setLines(fetchedLines);
      setProgress(fetchedProgress);
    } catch (err) {
      toastError(err, 'Failed to load reconciliation data.');
    } finally {
      setLoadingLines(false);
    }
  }, [recon.id, hideAfterDate]);

  useEffect(() => {
    loadLines();
  }, [loadLines]);

  const expenseChoices = useMemo<TypeaheadChoice[]>(
    () =>
      glAccounts
        .filter((a) => a.type === 'expense')
        .map((a) => ({
          id: a.id,
          label: a.code ? `${a.code} — ${a.name}` : a.name,
          terms: [a.code, a.name].filter(Boolean),
        })),
    [glAccounts],
  );
  const revenueChoices = useMemo<TypeaheadChoice[]>(
    () =>
      glAccounts
        .filter((a) => a.type === 'revenue')
        .map((a) => ({
          id: a.id,
          label: a.code ? `${a.code} — ${a.name}` : a.name,
          terms: [a.code, a.name].filter(Boolean),
        })),
    [glAccounts],
  );
  const handleAccountCreated = useCallback((a: { id: string; code: string; name: string; type: string }) => {
    setGlAccounts((prev) =>
      prev.some((x) => x.id === a.id) ? prev : [...prev, { id: a.id, code: a.code, name: a.name, type: a.type }],
    );
  }, []);
  const adjustmentsExpanded = showAdjustments || Boolean(chargeAmount.trim() || interestAmount.trim());

  async function handleToggle(line: ClearableLine) {
    const id = line.journalEntryLineId;
    if (toggling.has(id) || recon.status !== 'in_progress') return;
    const prevCleared = line.isCleared;
    const want = !prevCleared;
    const mine = ++toggleSeq.current;
    if (inFlight.current > 0) overlapped.current = true;
    inFlight.current++;
    setToggling((prev) => new Set(prev).add(id));

    // Optimistic update: flip cleared immediately and adjust progress totals by statement amount.
    const isLiab = reconcilesAsLiability(
      info ?? (reconBankAccount ? { glType: reconBankAccount.glAccountType ?? null } : null),
    );
    const amt = Money.of(lineAmount(line, isLiab));
    const delta = want ? amt : amt.negated();
    setLines((prev) => applyClearedAnswer(prev, id, want));
    setProgress((prev) => {
      if (!prev) return prev;
      const nextCleared = Money.add(prev.clearedBalance, delta);
      const nextDiff = Money.sub(prev.statementBalance, nextCleared);
      return {
        ...prev,
        clearedBalance: Money.toString(nextCleared),
        difference: Money.toString(nextDiff),
      };
    });

    try {
      const updatedProgress = await api.patch<Progress>(`/api/reconciliations/${recon.id}`, {
        action: 'toggleCleared',
        journalEntryLineId: id,
        isCleared: want,
        ...(!hideAfterDate ? { allowAfterStatementDate: true } : {}),
      });
      // The line takes the state this request asked for (lib: applyClearedAnswer), and the
      // totals come from the newest answer only — an older one arriving late is out of date.
      setLines((prev) => applyClearedAnswer(prev, id, want));
      if (mine === toggleSeq.current) setProgress(updatedProgress);
    } catch (err) {
      setLines((prev) => applyClearedAnswer(prev, id, prevCleared));
      setProgress((prev) => {
        if (!prev) return prev;
        const nextCleared = Money.sub(prev.clearedBalance, delta);
        const nextDiff = Money.sub(prev.statementBalance, nextCleared);
        return {
          ...prev,
          clearedBalance: Money.toString(nextCleared),
          difference: Money.toString(nextDiff),
        };
      });
      toastError(err, 'Failed to toggle line.');
    } finally {
      setToggling((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      inFlight.current--;
      if (inFlight.current === 0 && overlapped.current) {
        overlapped.current = false;
        // Several marks were saved at once: their answers may have crossed, so read the totals.
        api
          .get<Progress>(`/api/reconciliations/${recon.id}`)
          .then(setProgress)
          .catch(() => {});
      }
    }
  }

  async function handleComplete() {
    setCompleting(true);
    try {
      await api.patch(`/api/reconciliations/${recon.id}`, { action: 'complete' });
      toast('Reconciliation completed successfully.', 'success');
      if (info?.isCreditCard) {
        // QB flow: offer to write a check for the reconciled balance.
        setPayAmount(progress?.statementBalance ?? recon.statementBalance);
        setShowPayCC(true);
      } else {
        onComplete();
      }
    } catch (err) {
      toastError(err, 'Failed to complete reconciliation.');
    } finally {
      setCompleting(false);
    }
  }

  /** Mark / Unmark a specific subset of lines (used by global Mark/Unmark All and per-pane buttons). */
  async function handleMarkSubset(targetLines: ClearableLine[], isCleared: boolean, failMsg: string) {
    setMarkingAll(true);
    try {
      const ids = targetLines.filter((l) => l.isCleared !== isCleared).map((l) => l.journalEntryLineId);
      if (ids.length) {
        const updated = await api.patch<Progress>(`/api/reconciliations/${recon.id}`, {
          action: 'setClearedMany',
          journalEntryLineIds: ids,
          isCleared,
          ...(!hideAfterDate ? { allowAfterStatementDate: true } : {}),
        });
        setProgress(updated);
        setLines((prev) => prev.map((l) => (ids.includes(l.journalEntryLineId) ? { ...l, isCleared } : l)));
      }
    } catch (err) {
      toastError(err, failMsg);
    } finally {
      setMarkingAll(false);
    }
  }

  /** Mark All / Unmark All (one request, same checks as single ticks). */
  async function handleMarkAll(isCleared: boolean) {
    await handleMarkSubset(lines, isCleared, isCleared ? 'Failed to mark all.' : 'Failed to unmark all.');
  }

  /** QuickBooks' "Enter Adjustment": post the difference to Reconciliation Discrepancies and finish. */
  async function handleCompleteWithAdjustment() {
    setCompleting(true);
    try {
      await api.patch(`/api/reconciliations/${recon.id}`, { action: 'complete', adjust: true });
      setConfirmAdjust(false);
      toast('Reconciliation completed with an adjustment to Reconciliation Discrepancies.', 'success');
      if (info?.isCreditCard) {
        setPayAmount(progress?.statementBalance ?? recon.statementBalance);
        setShowPayCC(true);
      } else {
        onComplete();
      }
    } catch (err) {
      toastError(err, 'Failed to complete reconciliation.');
    } finally {
      setCompleting(false);
    }
  }

  async function handleApplyAdjustments() {
    const body: {
      action: string;
      serviceCharge?: { amount: string; accountId: string };
      interestEarned?: { amount: string; accountId: string };
      exchangeRate?: string;
    } = { action: 'adjustments' };
    if (chargeAmount && Number(chargeAmount) > 0) {
      if (!chargeAccountId) {
        toast('Select an expense account for the service charge.', 'danger');
        return;
      }
      body.serviceCharge = { amount: chargeAmount, accountId: chargeAccountId };
    }
    if (interestAmount && Number(interestAmount) > 0) {
      if (!interestAccountId) {
        toast('Select an income account for the interest earned.', 'danger');
        return;
      }
      body.interestEarned = { amount: interestAmount, accountId: interestAccountId };
    }
    if (!body.serviceCharge && !body.interestEarned) {
      toast('Enter a service charge and/or interest amount.', 'danger');
      return;
    }
    // A foreign-currency account posts the home value at the rate typed (the service and the
    // route accept it; blank leaves the Currencies list's rate).
    if (info?.currency && adjRate.trim()) body.exchangeRate = adjRate.trim();
    setApplyingAdjustments(true);
    try {
      await api.patch<Progress>(`/api/reconciliations/${recon.id}`, body);
      setChargeAmount('');
      setInterestAmount('');
      setAdjRate('');
      toast('Adjustments posted and cleared.', 'success');
      await loadLines();
    } catch (err) {
      toastError(err, 'Failed to post adjustments.');
    } finally {
      setApplyingAdjustments(false);
    }
  }

  async function handlePayCC() {
    if (!payAccountId) {
      toast('Select the bank account to pay from.', 'danger');
      return;
    }
    if (!payAmount || Number(payAmount) <= 0) {
      toast('Enter a payment amount greater than zero.', 'danger');
      return;
    }
    setPaying(true);
    try {
      await api.post(`/api/reconciliations/${recon.id}/pay`, {
        paymentAccountId: payAccountId,
        amount: payAmount,
        date: payDate ? new Date(payDate).toISOString() : undefined,
        // A foreign-currency card: the rate typed (blank = the Currencies list's rate).
        ...(info?.currency && payRate.trim() ? { exchangeRate: payRate.trim() } : {}),
      });
      toast('Credit card payment recorded.', 'success');
      setShowPayCC(false);
      onComplete();
    } catch (err) {
      toastError(err, 'Failed to record payment.');
    } finally {
      setPaying(false);
    }
  }

  async function handleCancel() {
    setCancelling(true);
    try {
      await api.del(`/api/reconciliations/${recon.id}`);
      toast('Reconciliation cancelled.', 'success');
      onComplete();
    } catch (err) {
      toastError(err, 'Failed to cancel reconciliation.');
    } finally {
      setCancelling(false);
      setConfirmCancel(false);
    }
  }

  async function handleUpdateBalance() {
    const curDateIso = displayedStatementDate ? new Date(displayedStatementDate).toISOString().slice(0, 10) : '';
    const dateChanged = Boolean(editStatementDate && editStatementDate !== curDateIso);
    if (!editBalance && !dateChanged) {
      toast('Enter a corrected statement balance or statement date.', 'danger');
      return;
    }
    setSavingBalance(true);
    try {
      const updatedProgress = await api.patch<Progress>(`/api/reconciliations/${recon.id}`, {
        action: 'updateStatement',
        ...(editBalance ? { statementBalance: editBalance } : {}),
        ...(dateChanged ? { statementDate: new Date(editStatementDate).toISOString() } : {}),
      });
      setProgress(updatedProgress);
      setEditBalance('');
      if (dateChanged) {
        setDisplayedStatementDate(new Date(editStatementDate).toISOString());
        await loadLines(hideAfterDate);
      }
      toast(dateChanged && editBalance ? 'Statement balance and date updated.' : dateChanged ? 'Statement date updated.' : 'Statement balance updated.', 'success');
    } catch (err) {
      toastError(err, 'Failed to update statement.');
    } finally {
      setSavingBalance(false);
    }
  }

  const canComplete =
    recon.status === 'in_progress' &&
    progress != null &&
    differenceClose(progress.difference);

  return (
    <div className="space-y-6">
      {/* Sticky progress summary & primary actions */}
      <Card className="sticky top-[var(--titlebar-h,0px)] z-20 p-5 bg-white/95 backdrop-blur supports-[backdrop-filter]:bg-white/90 shadow-lg">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-navy mb-0.5">
              Reconciliation — {recon.bankName} (statement date: {fmtDate(displayedStatementDate)})
            </h2>
            {info && (
              <p className="text-xs text-navy/60">
                {info.isCreditCard && (
                  <span className="mr-2 align-middle">
                    <Badge tone="info">Credit Card</Badge>
                  </span>
                )}
                {info.currency && (
                  <span className="mr-2 align-middle">
                    <Badge tone="info">Amounts in {info.currency}</Badge>
                  </span>
                )}
                Last reconciled: {fmtDate(info.lastReconciledDate)}
                {info.lastReconciledDate ? ` at ${fmt(info.beginningBalance, sessionCurrency)}` : ' — never'}
                {!Money.isZero(info.discrepancy) && (
                  <span className="ml-2 text-gold font-semibold">
                    Beginning balance discrepancy: {fmt(info.discrepancy, sessionCurrency)}
                  </span>
                )}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              type="button"
              variant={showStatement ? 'primary' : 'secondary'}
              size="sm"
              aria-pressed={showStatement}
              onClick={() => setShowStatement((v) => !v)}
            >
              <FileText className="h-3.5 w-3.5" aria-hidden="true" />
              Statement PDF
            </Button>
            {recon.status === 'in_progress' && (
              <Button variant="secondary" size="sm" onClick={() => setConfirmCancel(true)}>
                Cancel Reconciliation
              </Button>
            )}
            {recon.status === 'in_progress' && progress && !canComplete && !Money.isZero(progress.difference) && (
              <Button variant="secondary" size="sm" onClick={() => setConfirmAdjust(true)} disabled={completing}>
                Finish with Adjustment
              </Button>
            )}
            <Button size="sm" onClick={handleComplete} loading={completing} disabled={!canComplete}>
              Finish Reconciliation
            </Button>
          </div>
        </div>
        {progress ? (
          <div className="mt-4 pt-4 border-t border-slate-100 grid grid-cols-2 xl:grid-cols-4 gap-4 text-center">
            <div>
              <p className="text-xs text-navy/60 uppercase tracking-wide mb-0.5">Beginning Balance</p>
              <p className="text-xl font-bold tabular-nums text-navy">
                {info ? fmt(info.beginningBalance, sessionCurrency) : '…'}
              </p>
            </div>
            <div>
              <p className="text-xs text-navy/60 uppercase tracking-wide mb-0.5">Statement Balance</p>
              <p className="text-xl font-bold tabular-nums text-navy">{fmt(progress.statementBalance, sessionCurrency)}</p>
            </div>
            <div>
              <p className="text-xs text-navy/60 uppercase tracking-wide mb-0.5">Cleared Balance</p>
              <p className="text-xl font-bold tabular-nums text-navy">{fmt(progress.clearedBalance, sessionCurrency)}</p>
            </div>
            <div>
              <p className="text-xs text-navy/60 uppercase tracking-wide mb-0.5">Difference</p>
              <p
                className={`text-xl font-bold tabular-nums ${differenceClose(progress.difference) ? 'text-emerald' : 'text-red-500'}`}
              >
                {fmt(progress.difference, sessionCurrency)}
              </p>
            </div>
          </div>
        ) : (
          <p className="mt-3 text-navy/50 text-sm">Loading progress…</p>
        )}
      </Card>

      {recon.status === 'in_progress' && (
        <Card className="p-4">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <Label htmlFor="recon-correct-date">Statement Date</Label>
                <Input
                  id="recon-correct-date"
                  type="date"
                  value={editStatementDate}
                  onChange={(e) => setEditStatementDate(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="recon-correct-balance">Correct Statement Balance</Label>
                <AmountInput
                  id="recon-correct-balance"
                  placeholder={progress?.statementBalance ?? '0.00'}
                  value={editBalance}
                  onChange={(e) => setEditBalance(e.target.value)}
                />
              </div>
              <Button
                variant="secondary"
                onClick={handleUpdateBalance}
                loading={savingBalance}
                disabled={
                  !editBalance &&
                  editStatementDate === (displayedStatementDate ? new Date(displayedStatementDate).toISOString().slice(0, 10) : '')
                }
              >
                Update Statement
              </Button>
            </div>
            {!adjustmentsExpanded && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAdjustments(true)}
                className="text-navy/70 hover:text-navy"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" /> Service charge / interest
              </Button>
            )}
          </div>
        </Card>
      )}

      <ConfirmDialog
        open={confirmAdjust}
        title="Finish with an adjustment?"
        message={`The statement and your cleared transactions differ by ${fmt(progress?.difference, sessionCurrency)}. Ironbooks will post that amount to Reconciliation Discrepancies, dated ${fmtDate(recon.statementDate)}, and finish, as QuickBooks' Enter Adjustment does. Use this for a difference you can't trace, such as a check written before you converted that is still outstanding; you can void the adjustment in the register later.`}
        confirmLabel="Enter Adjustment and Finish"
        loading={completing}
        onConfirm={handleCompleteWithAdjustment}
        onClose={() => setConfirmAdjust(false)}
      />

      <ConfirmDialog
        open={confirmCancel}
        title="Cancel reconciliation?"
        message="Cleared checkmarks from this session will be discarded."
        confirmLabel="Cancel Reconciliation"
        tone="danger"
        loading={cancelling}
        onConfirm={handleCancel}
        onClose={() => setConfirmCancel(false)}
      />

      {/* Service charge / interest earned (collapsed by default behind toggle button) */}
      {recon.status === 'in_progress' && adjustmentsExpanded && (
        <Card className="p-6">
          <div className="flex items-start justify-between gap-2 mb-1">
            <h3 className="text-base font-bold text-navy">Service Charge & Interest Earned</h3>
            {!chargeAmount.trim() && !interestAmount.trim() && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setShowAdjustments(false)}
                aria-label="Hide service charge and interest"
              >
                <ChevronUp className="h-4 w-4" aria-hidden="true" /> Hide
              </Button>
            )}
          </div>
          <p className="text-sm text-navy/60 mb-4">
            Amounts on the statement that are not in your books yet. They post journal entries
            dated {fmtDate(recon.statementDate)} and are cleared into this reconciliation
            automatically.
          </p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-2">
              <Label htmlFor="recon-service-charge">Service Charge</Label>
              <AmountInput
                id="recon-service-charge"
                placeholder="0.00"
                value={chargeAmount}
                onChange={(e) => setChargeAmount(e.target.value)}
              />
              <AccountSelect
                aria-label="Service charge expense account"
                placeholder="Expense account…"
                value={chargeAccountId}
                onChange={setChargeAccountId}
                choices={expenseChoices}
                accounts={glAccounts}
                newAccountType="expense"
                onAccountCreated={handleAccountCreated}
              />
            </div>
            <div className="space-y-2">
              <Label htmlFor="recon-interest-earned">Interest Earned</Label>
              <AmountInput
                id="recon-interest-earned"
                placeholder="0.00"
                value={interestAmount}
                onChange={(e) => setInterestAmount(e.target.value)}
              />
              <AccountSelect
                aria-label="Interest earned income account"
                placeholder="Income account…"
                value={interestAccountId}
                onChange={setInterestAccountId}
                choices={revenueChoices}
                accounts={glAccounts}
                newAccountType="income"
                onAccountCreated={handleAccountCreated}
              />
            </div>
          </div>
          {info?.currency && (
            <div className="mt-4 max-w-xs">
              <Label htmlFor="recon-adj-rate">
                Exchange rate on {fmtDate(recon.statementDate)} (1 {info.currency} = ? home)
              </Label>
              <Input
                id="recon-adj-rate"
                type="number"
                step="0.00000001"
                min="0.00000001"
                placeholder="Currencies list rate"
                value={adjRate}
                onChange={(e) => setAdjRate(e.target.value)}
              />
              <p className="text-xs text-navy/40 mt-1">
                The home-currency value of these amounts. Leave blank to use today&apos;s rate from the Currencies list.
              </p>
            </div>
          )}
          <div className="mt-4 flex justify-end">
            <Button
              variant="secondary"
              onClick={handleApplyAdjustments}
              loading={applyingAdjustments}
            >
              Post & Clear Adjustments
            </Button>
          </div>
        </Card>
      )}

      {/* Pay credit card prompt (after completing a CC reconciliation) */}
      <Modal
        open={showPayCC}
        onClose={() => {
          setShowPayCC(false);
          onComplete();
        }}
        title="Pay Credit Card Balance"
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => {
                setShowPayCC(false);
                onComplete();
              }}
              disabled={paying}
            >
              Not Now
            </Button>
            <Button onClick={handlePayCC} loading={paying}>
              Write a Check for the Balance
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-navy/70">
            The reconciliation is complete. Record a payment for the statement balance now? This
            posts <span className="font-semibold">Dr {info?.glAccountName ?? 'Credit Card'}</span>{' '}
            / <span className="font-semibold">Cr bank</span>.
          </p>
          <div>
            <Label htmlFor="recon-pay-from">Pay From</Label>
            <Select
              id="recon-pay-from"
              autoFocus
              value={payAccountId}
              onChange={(e) => setPayAccountId(e.target.value)}
            >
              <option value="">Select bank account…</option>
              {bankAccounts
                .filter(
                  (ba) =>
                    ba.id !== recon.bankAccountId &&
                    ba.accountId !== info?.glAccountId &&
                    // The check is written from a bank account (another card or a loan can't pay it).
                    (ba.glAccountType === undefined ||
                      isBankAccount({ type: ba.glAccountType, subtype: ba.glAccountSubtype ?? null })),
                )
                .map((ba) => (
                  <option key={ba.id} value={ba.accountId}>
                    {ba.bankName} – {ba.glAccountCode} {ba.glAccountName}
                  </option>
                ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="recon-pay-amount">Amount</Label>
            <AmountInput
              id="recon-pay-amount"
              value={payAmount}
              onChange={(e) => setPayAmount(e.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="recon-pay-date">Payment Date</Label>
            <Input
              id="recon-pay-date"
              type="date"
              value={payDate}
              onChange={(e) => setPayDate(e.target.value)}
            />
          </div>
          {info?.currency && (
            <div>
              <Label htmlFor="recon-pay-rate">Exchange rate (1 {info.currency} = ? home)</Label>
              <Input
                id="recon-pay-rate"
                type="number"
                step="0.00000001"
                min="0.00000001"
                placeholder="Currencies list rate"
                value={payRate}
                onChange={(e) => setPayRate(e.target.value)}
              />
              <p className="text-xs text-navy/40 mt-1">
                The rate on the payment date. Leave blank to use today&apos;s rate from the Currencies list.
              </p>
            </div>
          )}
        </div>
      </Modal>

      {/* Clearable lines — QuickBooks two-pane layout with optional side-by-side Statement PDF viewer */}
      <div className={showStatement ? 'grid grid-cols-1 lg:grid-cols-12 gap-4 items-start' : undefined}>
      <Card className={showStatement ? 'p-6 lg:col-span-7 min-w-0' : 'p-6'}>
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-bold text-navy">
            Transactions to Clear
            {!loadingLines && (
              <span className="ml-2 text-sm font-normal text-navy/50">
                ({lines.filter((l) => l.isCleared).length} of {lines.length} cleared)
              </span>
            )}
          </h3>
          <div className="flex flex-wrap items-center gap-3" data-filter-form="">
            <label className="flex items-center gap-1.5 text-xs text-navy/70 cursor-pointer select-none">
              <input
                type="checkbox"
                className="h-3.5 w-3.5 rounded border-slate-300 text-electric focus:ring-electric/30"
                checked={hideAfterDate}
                onChange={(e) => setHideAfterDate(e.target.checked)}
              />
              Hide transactions after statement date
            </label>
            <SearchInput
              aria-label="Filter transactions"
              containerClassName="flex-none min-w-0 w-48 max-w-none"
              className="h-8 py-1 text-xs"
              placeholder="Search payee, ref, memo…"
              value={searchTerm}
              onChange={setSearchTerm}
            />
            <Select
              aria-label="Sort transactions"
              className="w-32 h-8 text-xs"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'date' | 'amount' | 'description' | 'reference')}
            >
              <option value="date">Sort: Date</option>
              <option value="reference">Sort: Chk #</option>
              <option value="description">Sort: Payee</option>
              <option value="amount">Sort: Amount</option>
            </Select>
            {recon.status === 'in_progress' && lines.length > 0 && (
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={() => handleMarkAll(true)} loading={markingAll} disabled={markingAll || lines.every((l) => l.isCleared)}>
                  Mark All
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  // One tick is undone as easily as it was made; more than one is asked about first.
                  onClick={() => (lines.filter((l) => l.isCleared).length > 1 ? setConfirmUnmarkAll(true) : handleMarkAll(false))}
                  disabled={markingAll || !lines.some((l) => l.isCleared)}
                >
                  Unmark All
                </Button>
                <ConfirmDialog
                  open={confirmUnmarkAll}
                  title="Unmark all?"
                  message={`Clear the ticks on all ${lines.filter((l) => l.isCleared).length} transactions marked so far? You would have to tick each one again from the statement.`}
                  confirmLabel="Unmark All"
                  tone="danger"
                  loading={markingAll}
                  onConfirm={async () => {
                    await handleMarkAll(false);
                    setConfirmUnmarkAll(false);
                  }}
                  onClose={() => setConfirmUnmarkAll(false)}
                />
              </div>
            )}
          </div>
        </div>
        {loadingLines ? (
          <div className="py-10 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : lines.length === 0 ? (
          <p className="text-navy/50 text-sm py-6 text-center">
            No clearable transactions found for this period.
          </p>
        ) : (() => {
          const isLiab = reconcilesAsLiability(info);
          const q = searchTerm.trim().toLowerCase();
          const filtered = q
            ? lines.filter((l) =>
                `${l.description} ${l.reference ?? ''} ${l.memo ?? ''} ${lineAmount(l, isLiab)}`
                  .toLowerCase()
                  .includes(q),
              )
            : lines;
          const sortLines = (arr: ClearableLine[]) =>
            [...arr].sort((a, b) => {
              if (sortBy === 'amount') {
                return Math.abs(Number(lineAmount(b, isLiab))) - Math.abs(Number(lineAmount(a, isLiab)));
              }
              if (sortBy === 'description') return a.description.localeCompare(b.description);
              if (sortBy === 'reference') return (a.reference ?? '').localeCompare(b.reference ?? '');
              return new Date(a.date).getTime() - new Date(b.date).getTime();
            });
          // Positive statement lines = Deposits & Credits (or Charges on a Credit Card);
          // Negative statement lines = Checks & Payments (or Payments/Credits on a Credit Card).
          const posLines = sortLines(filtered.filter((l) => !Money.isNegative(lineAmount(l, isLiab))));
          const negLines = sortLines(filtered.filter((l) => Money.isNegative(lineAmount(l, isLiab))));
          const clearedSum = (arr: ClearableLine[]) =>
            arr
              .filter((l) => l.isCleared)
              .reduce((acc, l) => acc.plus(Money.abs(lineAmount(l, isLiab))), Money.zero());

          const renderPane = (
            title: string,
            paneLines: ClearableLine[],
            orderClass: string,
            markAriaLabel: string,
            unmarkAriaLabel: string,
          ) => {
            const clearedCount = paneLines.filter((l) => l.isCleared).length;
            return (
              <div className={`rounded-lg border border-slate-200 overflow-hidden flex flex-col ${orderClass}`}>
                <div className="flex items-center justify-between gap-2 bg-slate-50 border-b border-slate-200 px-3 py-2">
                  <span className="text-xs font-bold uppercase tracking-wide text-navy">
                    {title} ({clearedCount}/{paneLines.length})
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold tabular-nums text-navy">
                      Cleared: {fmt(clearedSum(paneLines).toFixed(2), sessionCurrency)}
                    </span>
                    {recon.status === 'in_progress' && paneLines.length > 0 && (
                      <span className="inline-flex items-center gap-1 border-l border-slate-200 pl-2">
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-[11px] font-medium text-electric hover:bg-electric/10 disabled:opacity-40 disabled:pointer-events-none"
                          aria-label={markAriaLabel}
                          disabled={markingAll || paneLines.every((l) => l.isCleared)}
                          onClick={() => handleMarkSubset(paneLines, true, `Failed to mark ${title.toLowerCase()}.`)}
                        >
                          All
                        </button>
                        <button
                          type="button"
                          className="rounded px-1.5 py-0.5 text-[11px] font-medium text-navy/60 hover:bg-slate-200/70 disabled:opacity-40 disabled:pointer-events-none"
                          aria-label={unmarkAriaLabel}
                          disabled={markingAll || !paneLines.some((l) => l.isCleared)}
                          onClick={() => handleMarkSubset(paneLines, false, `Failed to unmark ${title.toLowerCase()}.`)}
                        >
                          None
                        </button>
                      </span>
                    )}
                  </div>
                </div>
                {paneLines.length === 0 ? (
                  <p className="text-xs text-navy/40 text-center py-6">None in this view.</p>
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <Th className="w-8">✓</Th>
                        <Th>Date</Th>
                        <Th>Chk #</Th>
                        <Th>Payee / Desc</Th>
                        <Th numeric>Amount</Th>
                        <Th className="w-14" />
                      </tr>
                    </thead>
                    <tbody>
                      {paneLines.map((line) => (
                        <Tr
                          key={line.journalEntryLineId}
                          className={`${line.isCleared ? 'bg-emerald/10' : ''} cursor-pointer select-none`}
                          onClick={() => {
                            if (recon.status === 'in_progress' && !toggling.has(line.journalEntryLineId)) {
                              void handleToggle(line);
                            }
                          }}
                          onDoubleClick={() => router.push(sourceFormHref(line.journalEntryId, returnHref))}
                        >
                          <Td>
                            <input
                              type="checkbox"
                              className="h-4 w-4 rounded border-slate-300 text-electric focus:ring-electric/30 cursor-pointer"
                              checked={line.isCleared}
                              disabled={toggling.has(line.journalEntryLineId) || recon.status !== 'in_progress'}
                              onChange={() => handleToggle(line)}
                              onClick={(e) => e.stopPropagation()}
                            />
                          </Td>
                          <Td className="whitespace-nowrap text-xs">{fmtDate(line.date)}</Td>
                          <Td className="text-navy/70 text-xs">{line.reference || ''}</Td>
                          <Td className="max-w-[180px] truncate text-xs" title={line.memo ? `${line.description} — ${line.memo}` : line.description}>
                            <div>{line.description}</div>
                            {line.memo && <div className="text-[11px] text-navy/50 truncate">{line.memo}</div>}
                          </Td>
                          <Td numeric className="whitespace-nowrap text-xs">
                            {(() => {
                              const amount = lineAmount(line, reconcilesAsLiability(info));
                              return (
                                <span className={Money.isZero(amount) ? 'text-navy/40' : Money.isNegative(amount) ? 'text-red-500' : 'text-navy'}>
                                  {fmt(amount, sessionCurrency)}
                                </span>
                              );
                            })()}
                          </Td>
                          <Td className="text-right whitespace-nowrap">
                            <Link
                              href={sourceFormHref(line.journalEntryId, returnHref)}
                              onClick={(e) => e.stopPropagation()}
                              className="inline-flex items-center gap-1 text-xs font-medium text-electric hover:underline"
                              title="Open transaction form"
                            >
                              <ExternalLink className="h-3 w-3" /> Open
                            </Link>
                          </Td>
                        </Tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </div>
            );
          };

          return (
            <div className={showStatement ? 'grid grid-cols-1 2xl:grid-cols-2 gap-4 items-start' : 'grid grid-cols-1 xl:grid-cols-2 gap-4 items-start'}>
              {/* Deposits/Charges first in DOM (shown on right on wide screens), Checks/Payments on left */}
              {renderPane(
                isLiab ? 'Charges and Cash Advances' : 'Deposits and Other Credits',
                posLines,
                showStatement ? '2xl:order-2' : 'xl:order-2',
                'Mark all deposits & credits',
                'Unmark all deposits & credits',
              )}
              {renderPane(
                isLiab ? 'Payments and Credits' : 'Checks and Payments',
                negLines,
                showStatement ? '2xl:order-1' : 'xl:order-1',
                'Mark all checks & payments',
                'Unmark all checks & payments',
              )}
            </div>
          );
        })()}
      </Card>

      {showStatement && (
        <div
          className="lg:col-span-5 lg:sticky lg:top-[calc(var(--titlebar-h,0px)+11rem)]"
          onDragOver={(e) => {
            e.preventDefault();
            setStatementDragOver(true);
          }}
          onDragLeave={() => setStatementDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setStatementDragOver(false);
            pickLocalStatement(e.dataTransfer.files?.[0]);
          }}
        >
          <input
            ref={statementFileInputRef}
            type="file"
            accept="application/pdf,image/jpeg,image/png,image/webp"
            className="sr-only"
            aria-label="Choose bank statement PDF or image"
            onChange={(e) => {
              pickLocalStatement(e.target.files?.[0]);
              e.target.value = '';
            }}
          />
          <SplitDocumentViewer
            src={statementViewerSrc}
            downloadUrl={statementViewerDownload}
            filename={statementViewerFilename}
            mimeType={statementViewerMime}
            onHide={() => setShowStatement(false)}
            viewportClassName="h-[66vh]"
            className={statementDragOver ? 'ring-2 ring-electric' : undefined}
            toolbarExtra={
              <div className="flex flex-wrap items-center gap-1">
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="px-2 py-1 text-xs"
                  onClick={() => statementFileInputRef.current?.click()}
                >
                  <Upload className="h-3 w-3" aria-hidden="true" /> Open PDF
                </Button>
                {statementLocalFile && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="px-2 py-1 text-xs text-electric"
                    loading={savingStatement}
                    onClick={() => void saveLocalStatement()}
                    title="Save this statement as an attachment on this reconciliation"
                  >
                    Attach
                  </Button>
                )}
                {statementAttachments.length > 0 && (
                  <Select
                    aria-label="Pick uploaded statement"
                    className="h-7 w-36 py-0.5 text-xs"
                    value={selectedAttachmentId}
                    onChange={(e) => {
                      setSelectedAttachmentId(e.target.value);
                      if (e.target.value) setStatementLocalFile(null);
                    }}
                  >
                    <option value="">Uploaded file…</option>
                    {statementAttachments.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.filename}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
            }
            emptyState={
              <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
                <FileText className="h-10 w-10 text-navy/25" aria-hidden="true" />
                <div>
                  <p className="text-sm font-semibold text-navy">View your bank statement side-by-side</p>
                  <p className="mt-1 text-xs text-navy/55">
                    Drop a PDF or image here, choose a local file, or pick an attachment from Doc Center.
                  </p>
                </div>
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => statementFileInputRef.current?.click()}
                  >
                    <Upload className="h-3.5 w-3.5" aria-hidden="true" /> Choose statement PDF
                  </Button>
                </div>
              </div>
            }
          />
        </div>
      )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Past reconciliations list
// ---------------------------------------------------------------------------

function PastReconciliations({
  reconciliations,
  bankAccounts,
  onResume,
}: {
  reconciliations: Reconciliation[];
  bankAccounts: BankAccount[];
  onResume: (recon: Reconciliation) => void;
}) {
  if (reconciliations.length === 0) return null;
  const currencyByBankId = new Map(bankAccounts.map((b) => [b.id, b.currency ?? undefined]));

  return (
    <Card className="p-6">
      <h2 className="text-lg font-bold text-navy mb-4">Reconciliation History</h2>
      <Table>
        <thead>
          <tr>
            <Th>Bank Account</Th>
            <Th>Statement Date</Th>
            <Th numeric>Statement Balance</Th>
            <Th numeric>Reconciled Balance</Th>
            <Th>Status</Th>
            <Th>Completed</Th>
            <Th></Th>
          </tr>
        </thead>
        <tbody>
          {reconciliations.map((r) => {
            const cur = currencyByBankId.get(r.bankAccountId);
            return (
              <Tr key={r.id}>
                <Td>
                  {r.bankName}
                  <span className="ml-1 text-navy/40 text-xs">…{r.accountNumber.slice(-4)}</span>
                </Td>
                <Td>{fmtDate(r.statementDate)}</Td>
                <Td numeric>{fmt(r.statementBalance, cur)}</Td>
                <Td numeric>{fmt(r.reconciledBalance, cur)}</Td>
                <Td>
                  <Badge tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge>
                </Td>
                <Td>{fmtDate(r.completedAt)}</Td>
                <Td>
                  {r.status === 'in_progress' ? (
                    <Button size="sm" variant="secondary" onClick={() => onResume(r)}>
                      Resume
                    </Button>
                  ) : (
                    <Link
                      href={`/reports/reconciliation/${r.id}`}
                      className="text-electric text-sm font-semibold hover:underline"
                    >
                      Report
                    </Link>
                  )}
                </Td>
              </Tr>
            );
          })}
        </tbody>
      </Table>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function ReconcilePage() {
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [unlinked, setUnlinked] = useState<UnlinkedGlAccount[]>([]);
  const [reconciliations, setReconciliations] = useState<Reconciliation[]>([]);
  const [activeRecon, setActiveRecon] = useState<Reconciliation | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [bas, recons, chart] = await Promise.all([
        api.get<BankAccount[]>('/api/bank-accounts'),
        api.get<Reconciliation[]>('/api/reconciliations'),
        api
          .get<Array<{ id: string; code: string; name: string; type: string; subtype?: string | null; isActive?: boolean }>>('/api/accounts')
          .catch(() => []),
      ]);
      setBankAccounts(bas);
      // Bank and Credit Card accounts in the chart with no bank-account record yet: offered too.
      const linked = new Set(bas.map((b) => b.accountId));
      setUnlinked(
        (Array.isArray(chart) ? chart : [])
          .filter((a) => a.isActive !== false && !linked.has(a.id))
          .filter((a) => isBankAccount({ type: a.type, subtype: a.subtype ?? null }) || isCreditCardAccount({ type: a.type, subtype: a.subtype ?? null }))
          .map((a) => ({ id: a.id, code: a.code, name: a.name })),
      );
      setReconciliations(recons);
      // Auto-resume if there is exactly one in-progress reconciliation (for the account named by
      // a ?account= deep link, when there is one).
      const wanted = new URLSearchParams(window.location.search).get('account');
      const inProgress = recons.find((r) => r.status === 'in_progress' && (!wanted || r.bankAccountId === wanted));
      if (inProgress && !activeRecon) {
        setActiveRecon(inProgress);
      }
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Failed to load reconciliation data.';
      setLoadError(msg);
      toastError(err, 'Failed to load data.');
    } finally {
      setLoading(false);
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    loadData();
  }, [loadData]);

  /** Re-read the bank-account records only (no page spinner, so the start form keeps its entries). */
  async function refreshBankAccounts() {
    const bas = await api.get<BankAccount[]>('/api/bank-accounts');
    setBankAccounts(bas);
    const linked = new Set(bas.map((b) => b.accountId));
    setUnlinked((prev) => prev.filter((a) => !linked.has(a.id)));
  }

  function handleStarted(recon: Reconciliation) {
    setReconciliations((prev) => [recon, ...prev]);
    setActiveRecon(recon);
  }

  function handleComplete() {
    setActiveRecon(null);
    loadData();
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Reconcile" icon={CheckSquare} />

      {loading ? (
        <div className="py-10 flex justify-center">
          <Spinner className="text-electric" />
        </div>
      ) : loadError ? (
        <LoadFailed message={loadError} onRetry={loadData} retrying={loading} />
      ) : activeRecon ? (
        <div className="space-y-4">
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setActiveRecon(null)}
            className="mb-2"
          >
            Back to reconciliation list
          </Button>
          <ReconcileSession
            recon={activeRecon}
            bankAccounts={bankAccounts}
            onComplete={handleComplete}
          />
        </div>
      ) : (
        <div className="space-y-8">
          <StartForm
            bankAccounts={bankAccounts}
            unlinked={unlinked}
            onLinked={refreshBankAccounts}
            onStarted={handleStarted}
            onUndone={loadData}
          />
          <PastReconciliations
            reconciliations={reconciliations}
            bankAccounts={bankAccounts}
            onResume={(r) => setActiveRecon(r)}
          />
        </div>
      )}
    </main>
  );
}
