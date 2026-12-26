'use client';

import { Suspense, useEffect, useRef, useState, useCallback, useMemo } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import AttachmentPanel from '@/components/AttachmentPanel'; // J9 Doc Center
import { BookOpen, Landmark, Lock, Pencil, Plus, Printer, Trash2 } from 'lucide-react';
import {
  AmountInput,
  Badge,
  Button,
  Card,
  ConfirmDialog,
  DateInput,
  EmptyState,
  Input,
  Select,
  Label,
  Spinner,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  PageHeader,
  toast, toastError,
  useGridKeys,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';
import { useOpenParam } from '@/lib/useOpenParam';
import { registerReturnHref } from '@/lib/returnNav';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import { TransactionNav, useAdjacentTransactions, useDiscardGuard } from '@/components/TransactionNav';
import { usePrefill } from '@/lib/commands/usePrefill';
import MemorizeButton from '@/components/MemorizeButton';
import { Money, formatCurrency } from '@/lib/money';
import { formatDate, todayISO } from '@/lib/dates';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
// wave2 prefs: Checking > default account for Make Deposits; date warnings
import { usePreferences } from '@/lib/usePreferences';
import { useErrorFixes } from '@/components/ErrorFixPanel';
import { FieldError, fieldA11y, focusFirstError } from '@/components/FieldError';
import { getPath, parseLinePath, type ErrorFix } from '@/lib/errorFixes';
import { amountMessage, collectErrors, dateMessage, hasErrors, requiredMessage, type FieldErrors } from '@/lib/fieldValidation';
// TransactionNav imported above with useDiscardGuard.
// QB Make Deposits "Received From": any customer, vendor, employee or Other Name.
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import { AccountSelect } from '@/components/AccountSelect';
import { loadNames } from '@/components/RegisterEntryRow';

import {
  depositListHomeTotal,
  depositToAccounts,
  depositToEdit,
  emptyExtraLine,
  extraLinePayload,
  receivedFromPatch,
  receivedFromValue,
  itemsForDepositCurrency,
  type Deposit,
  type DepositAccount,
  type DepositEdit,
  type ExtraLine,
  type UndepositedItem,
} from '@/lib/depositEdit';
// salesar (B7): Payment Method list names and QB's "View payment method type" on Payments to Deposit.
import { depositMethodLabel, depositMethodViews, matchesDepositMethodView } from '@/lib/salesFormListsClient';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import EntryDetailModal from '@/components/EntryDetailModal';
import { EntryGuardrailsBanner } from '@/components/EntryGuardrailsBanner';
import { RowDropAttachTr } from '@/components/RowDropAttach';
import { useEntryGuardrails } from '@/lib/useEntryGuardrails';

/** Nothing entered on an additional line (Enter on the last line adds one): not validated or saved. */
function isBlankExtraLine(l: ExtraLine): boolean {
  return !l.accountId && !l.amount.trim() && !l.description.trim() && !l.entityId;
}

/** Body sent to /api/deposits (fix patches address its paths, e.g. "paymentIds", "depositAccountId"). */
type DepositBody = Record<string, unknown> & {
  paymentIds: string[];
  salesReceiptIds: string[];
  invoicePaymentIds?: string[];
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type Account = DepositAccount;

// ---------------------------------------------------------------------------
// Make Deposit Modal
// ---------------------------------------------------------------------------

interface MakeDepositModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
  bankAccounts: Account[];
  allAccounts: Account[];
  /** An account was set up from an extra line's account ("Account Not Found — Set Up"). */
  onAccountCreated?: (account: Account) => void;
  undepositedItems: UndepositedItem[];
  loadingItems: boolean;
  /** When set, the modal edits this saved deposit (PATCH). */
  editing?: DepositEdit | null;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  /** A NEW deposit opened filled in (a register's Splits button, lib/commands/prefill.ts). */
  prefill?: DepositPrefill | null;
}

interface DepositPrefill {
  depositAccountId?: string;
  date?: string;
  memo?: string;
  lines: ExtraLine[];
}

function MakeDepositModal({
  open,
  onClose,
  onCreated,
  bankAccounts,
  allAccounts,
  onAccountCreated,
  undepositedItems: freeItems,
  loadingItems,
  editing,
  nav = null,
  prefill = null,
}: MakeDepositModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const discard = useDiscardGuard();
  const modalScope = () => document.querySelector<HTMLElement>('[role="dialog"][data-modal]');
  // While editing, the items already on the deposit are selectable alongside the free ones.
  const allItems = editing
    ? [...editing.items, ...freeItems.filter((f) => !editing.items.some((i) => i.id === f.id))]
    : freeItems;
  const [depositAccountId, setDepositAccountId] = useState('');
  // p1 fx: a deposit is in its bank account's currency — only payments in that currency show.
  const depCur = bankAccounts.find((a) => a.id === depositAccountId)?.currency || null;
  const undepositedItems = itemsForDepositCurrency(allItems, depCur);
  const [fxRate, setFxRate] = useState('');
  const money = (v: string | number) => formatCurrency(v, depCur ?? undefined);
  const prefs = usePreferences();
  const [date, setDate] = useState(() => todayISO());
  const [memo, setMemo] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [methodFilter, setMethodFilter] = useState('all');
  const [extraLines, setExtraLines] = useState<ExtraLine[]>([]);
  const [nameChoices, setNameChoices] = useState<Array<{ id: string; label: string; hint: string }>>([]);
  // Extra lines' "from account": find-as-you-type, and a name not in the chart sets one up.
  const extraAccountChoices = useMemo(
    () => allAccounts.map((a) => ({ id: a.id, label: `${a.code} — ${a.name}`, terms: [a.code, a.name] })),
    [allAccounts],
  );
  useEffect(() => {
    if (!open) return;
    const hints = { vendor: 'Vendor', customer: 'Customer', employee: 'Employee', other: 'Other' } as const;
    loadNames()
      .then((ns) => setNameChoices(ns.map((n) => ({ id: `${n.type}:${n.id}`, label: n.label, hint: hints[n.type] }))))
      .catch(() => setNameChoices([]));
  }, [open]);
  const [cashBackAccountId, setCashBackAccountId] = useState('');
  const [cashBackAmount, setCashBackAmount] = useState('');
  const [cashBackMemo, setCashBackMemo] = useState('');
  // Cash back is tucked behind a link: with it always on screen, money being deposited was typed
  // into it (it is SUBTRACTED from the deposit) and the deposit showed as a negative amount.
  const [showCashBack, setShowCashBack] = useState(false);
  const [saving, setSaving] = useState(false);
  const [inspectEntryId, setInspectEntryId] = useState<string | null>(null);
  // Fix errors where they happen: server fix suggestions + inline field messages.
  const fixer = useErrorFixes<DepositBody>();
  const [showErrors, setShowErrors] = useState(false);

  // Reset when modal opens.
  useEffect(() => {
    if (open) {
      // Editing keeps the deposit's own account; a new deposit starts on the Preferences default.
      const def = prefs.company.defaultDepositAccountId;
      const pre = editing ? null : prefill;
      const qpAcct =
        !editing && typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search).get('depositAccountId')
          : null;
      setDepositAccountId(
        editing
          ? (editing.depositAccountId ?? '')
          : qpAcct && bankAccounts.some((a) => a.id === qpAcct)
            ? qpAcct
            : pre?.depositAccountId && bankAccounts.some((a) => a.id === pre.depositAccountId)
              ? pre.depositAccountId
              : def && bankAccounts.some((a) => a.id === def)
                ? def
                : '',
      );
      setDate(editing?.date ?? pre?.date ?? todayISO());
      setMemo(editing?.memo ?? pre?.memo ?? '');
      setSelectedIds(new Set(editing?.items.map((i) => i.id) ?? []));
      setMethodFilter('all');
      // A new deposit opens with one blank deposit line ready for the account and amount (as
      // QuickBooks' Make Deposits grid); a blank line is not saved.
      setExtraLines(
        editing?.extraLines?.length
          ? editing.extraLines
          : editing
            ? []
            : pre?.lines.length
              ? [...pre.lines, emptyExtraLine()]
              : [emptyExtraLine()],
      );
      setCashBackAccountId(editing?.cashBackAccountId ?? '');
      setCashBackAmount(editing?.cashBackAmount ?? '');
      setCashBackMemo(editing?.cashBackMemo ?? '');
      setShowCashBack(Boolean(editing?.cashBackAmount && Number(editing.cashBackAmount) !== 0));
      setFxRate('');
      fixer.clear();
      setShowErrors(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing]);

  // QB "View payment method type": all, cash and checks, credit cards, or one Payment Method list
  // entry ("Visa"), so card receipts can be deposited apart from checks (the bank batches them).
  const methodViews = depositMethodViews(undepositedItems);
  const methodView = methodViews.some((v) => v.value === methodFilter) ? methodFilter : 'all';
  const visibleItems = undepositedItems.filter((p) => matchesDepositMethodView(p, methodView));
  // Payments picked under another view stay on the deposit: say so, so nothing is deposited unseen.
  const hiddenSelected = undepositedItems.filter(
    (p) => selectedIds.has(p.id) && !matchesDepositMethodView(p, methodView),
  ).length;

  function toggleItem(id: string) {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function toggleAll() {
    const visibleSelected = visibleItems.filter((p) => selectedIds.has(p.id)).length;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (visibleSelected === visibleItems.length) {
        for (const p of visibleItems) next.delete(p.id);
      } else {
        for (const p of visibleItems) next.add(p.id);
      }
      return next;
    });
  }

  // Line-grid keys for the additional lines: Enter / Down next line (adds one), Ctrl+Insert, Ctrl+D.
  const extraGrid = useGridKeys({
    addRow: () => setExtraLines((prev) => [...prev, emptyExtraLine()]),
    removeRow: (i) => setExtraLines((prev) => prev.filter((_, k) => k !== i)),
    disabled: saving,
  });

  function patchExtraLine(index: number, patch: Partial<ExtraLine>) {
    setExtraLines((prev) => prev.map((l, i) => (i === index ? { ...l, ...patch } : l)));
  }

  const selectedTotal = undepositedItems
    .filter((p) => selectedIds.has(p.id))
    .reduce((sum, p) => sum + Number(p.amount), 0);
  const extraTotal = extraLines.reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
  const cashBackNum = Number(cashBackAmount) || 0;
  const netTotal = selectedTotal + extraTotal - cashBackNum;
  const isReconciled = Boolean(editing?.reconciled?.isReconciled);
  const reconciledRemaining =
    isReconciled && editing?.reconciled
      ? Money.round2(Money.sub(editing.reconciled.reconciledAmount, netTotal.toFixed(2)))
      : null;
  const reconciledAmountMismatch = Boolean(reconciledRemaining && !reconciledRemaining.isZero());

  // Real-time non-blocking pre-save guardrails (duplicates, dates, signs, expense account on deposit).
  const positiveExtraAccountIds = useMemo(
    () => extraLines.filter((l) => l.accountId && (Number(l.amount) || 0) > 0).map((l) => l.accountId),
    [extraLines],
  );
  const selectedPayments = useMemo(
    () => undepositedItems.filter((p) => selectedIds.has(p.id)),
    [undepositedItems, selectedIds],
  );
  const guardrailCustomerId =
    (selectedPayments.length === 1 ? selectedPayments[0].customerId : null) ??
    extraLines.find((l) => l.entityType === 'customer' && l.entityId)?.entityId ??
    null;
  const guardrailPayeeName =
    memo.trim() || (selectedPayments.length === 1 ? selectedPayments[0].customerName : null) || null;
  const guardrails = useEntryGuardrails({
    kind: 'deposit',
    date,
    amount: netTotal.toFixed(2),
    customerId: guardrailCustomerId,
    payeeName: guardrailPayeeName,
    accountIds: positiveExtraAccountIds,
    excludeDocId: editing?.id ?? null,
    enabled: open && !isReconciled,
  });
  useEffect(() => {
    if (open) guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing?.id]);

  /** Inline field messages (lib/fieldValidation.ts). */
  function validateForm(): FieldErrors {
    const filledExtra = extraLines.filter((l) => !isBlankExtraLine(l)).length;
    const entries: Record<string, string | null> = {
      account: requiredMessage(depositAccountId, 'Choose the bank account the money goes into.'),
      date: dateMessage(date, 'Deposit date'),
      cashBackAmount: amountMessage(cashBackAmount, { label: 'Cash back' }),
      cashBackAccount: cashBackNum > 0 && !cashBackAccountId ? 'Choose the account that cash back goes to.' : null,
      total:
        selectedIds.size === 0 && filledExtra === 0
          ? 'Select at least one payment or add a deposit line.'
          : netTotal <= 0
            ? 'Net deposit must be greater than zero. Lower deductions or cash back, or add more to deposit.'
            : null,
    };
    extraLines.forEach((l, i) => {
      // A blank line is left out, as in QuickBooks.
      if (isBlankExtraLine(l)) return;
      entries[`extra-${i}-account`] = requiredMessage(l.accountId, `Additional line ${i + 1}: choose where the money came from.`);
      const raw = l.amount.trim();
      const num = Number(raw);
      entries[`extra-${i}-amount`] = !raw
        ? `Additional line ${i + 1} amount is required.`
        : Number.isNaN(num) || num === 0
          ? `Additional line ${i + 1} amount must be a non-zero number (use a negative amount for merchant fees).`
          : null;
    });
    return collectErrors(entries);
  }
  const fieldErrors: FieldErrors = showErrors ? validateForm() : {};

  /** Copy a fix's changes (request-body paths) back onto the form. */
  function applyToForm(patched: DepositBody, fix: ErrorFix, extraIdx: number[] = []) {
    for (const op of fix.patch ?? []) {
      const value = getPath(patched, op.path);
      const str = typeof value === 'string' ? value : value == null ? '' : String(value);
      if (op.path === 'depositAccountId') setDepositAccountId(str);
      else if (op.path === 'date') setDate(str);
      else if (op.path === 'cashBack' && value == null) {
        setCashBackAccountId('');
        setCashBackAmount('');
      } else if (op.op === 'pull' && (op.path === 'paymentIds' || op.path === 'salesReceiptIds' || op.path === 'invoicePaymentIds')) {
        const removed = String(op.value);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          next.delete(removed);
          return next;
        });
      } else {
        const lp = parseLinePath(op.path);
        if (lp?.collection === 'extraLines' && (lp.field === 'accountId' || lp.field === 'amount')) {
          // Body line → form line (blank form lines are not sent).
          patchExtraLine(extraIdx[lp.index] ?? lp.index, { [lp.field]: str });
        }
      }
    }
  }

  /** Save the deposit. Throws on failure (the fix presenter shows it). */
  async function send(body: DepositBody) {
    setSaving(true);
    try {
      if (editing) {
        await api.patch(`/api/deposits/${editing.id}`, body);
        toast('Deposit updated.', 'success');
      } else {
        await api.post('/api/deposits', body);
        toast('Deposit created successfully.', 'success');
      }
      fixer.clear();
      onCreated();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleSubmit(returnAfter = false) {
    returnAfterSaveRef.current = returnAfter;
    setShowErrors(true);
    const errs = validateForm();
    if (hasErrors(errs)) {
      focusFirstError('dep', errs);
      return;
    }

    const paymentIds = undepositedItems
      .filter((p) => p.kind === 'payment' && selectedIds.has(p.id))
      .map((p) => p.id);
    const salesReceiptIds = undepositedItems
      .filter((p) => p.kind === 'sales_receipt' && selectedIds.has(p.id))
      .map((p) => p.id);
    const invoicePaymentIds = undepositedItems
      .filter((p) => p.kind === 'invoice_payment' && selectedIds.has(p.id))
      .map((p) => p.id);

    {
      // Blank additional lines are not sent; extraIdx maps each sent line back to its form line.
      const kept = extraLines.map((l, i) => ({ l, i })).filter(({ l }) => !isBlankExtraLine(l));
      const extraIdx = kept.map(({ i }) => i);
      const body: DepositBody = {
        depositAccountId,
        date,
        paymentIds,
        salesReceiptIds,
        invoicePaymentIds,
        extraLines: kept.map(({ l }) => extraLinePayload(l)),
        cashBack:
          cashBackNum > 0
            ? { accountId: cashBackAccountId, amount: cashBackAmount, ...(cashBackMemo.trim() ? { memo: cashBackMemo.trim() } : {}) }
            : undefined,
        memo: memo || undefined,
        ...(depCur && fxRate.trim() ? { exchangeRate: fxRate.trim() } : {}),
      };
      try {
        await send(body);
      } catch (err: unknown) {
        // Already deposited / not in Undeposited Funds / wrong account → Fix buttons.
        fixer.report(err, {
          payload: body,
          resubmit: send,
          applyToForm: (patched: DepositBody, fix: ErrorFix) => applyToForm(patched, fix, extraIdx),
          fallback: 'Failed to save deposit.',
        });
      }
    }
  }

  const allSelected =
    visibleItems.length > 0 && visibleItems.every((p) => selectedIds.has(p.id));

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? 'Edit Deposit' : 'Make Deposit'}
      size="lg"
      footer={
        <>
          <MemorizeButton
            docType="deposit"
            shortcut={open}
            defaultName={memo || undefined}
            getTemplate={() => {
              // Only the "other" lines recur: customer payments are one-time money.
              if (!depositAccountId) return 'Pick the bank account before memorizing.';
              const rows = extraLines.filter((l) => l.accountId && Number(l.amount) !== 0);
              if (rows.length === 0)
                return 'Add at least one deposit line (not a customer payment) to memorize a deposit.';
              return {
                depositAccountId,
                date,
                paymentIds: [],
                salesReceiptIds: [],
                extraLines: rows.map(extraLinePayload),
                memo: memo || undefined,
              };
            }}
          />
          {editing && (
            <Button
              variant="secondary"
              type="button"
              onClick={() => window.print()}
              title="Print a deposit summary"
            >
              <Printer className="h-4 w-4" /> Print Summary
            </Button>
          )}
          {editing && !returnTarget && depositAccountId && (
            <Button
              variant="ghost"
              type="button"
              data-nav-ignore
              onClick={() =>
                discard.askFirst(modalScope(), () => {
                  onClose();
                  router.push(registerReturnHref(depositAccountId));
                })
              }
              title="Open this bank account's register"
            >
              <BookOpen className="h-4 w-4" aria-hidden="true" /> View Register
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <SaveAndNewButton disabled={saving || reconciledAmountMismatch || (selectedIds.size === 0 && extraLines.every(isBlankExtraLine))} />
          <Button
            data-shortcut="save-close"
            onClick={() => void handleSubmit(false)}
            loading={saving}
            disabled={reconciledAmountMismatch || (selectedIds.size === 0 && extraLines.every(isBlankExtraLine))}
            title={
              reconciledAmountMismatch && editing?.reconciled
                ? `Net deposit must match the reconciled amount (${money(editing.reconciled.reconciledAmount)}).`
                : `Deposit ${money(netTotal.toFixed(2))}`
            }
          >
            Save &amp; Close
          </Button>
          <SaveAndReturnButton
            target={returnTarget}
            onClick={() => void handleSubmit(true)}
            loading={saving}
            disabled={reconciledAmountMismatch || (selectedIds.size === 0 && extraLines.every(isBlankExtraLine))}
            title={
              reconciledAmountMismatch && editing?.reconciled
                ? `Net deposit must match the reconciled amount (${money(editing.reconciled.reconciledAmount)}).`
                : undefined
            }
          />
        </>
      }
    >
      <div className="space-y-5">
        {nav}
        {fixer.panel}
        {isReconciled && editing?.reconciled ? (
          <div className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-950">
            <Lock className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
            <div className="space-y-0.5">
              <p className="font-semibold">
                Reconciled deposit — statement date {formatDate(editing.reconciled.statementDate)} (
                {editing.reconciled.glAccountName}, {money(editing.reconciled.reconciledAmount)})
              </p>
              <p className="text-xs text-amber-900/90">
                Deposit account, date, and net total are locked until you{' '}
                <Link href="/reconcile" className="font-semibold underline">
                  Undo Reconciliation
                </Link>
                . You can recategorize or split the additional lines as long as the net deposit stays{' '}
                <strong>{money(editing.reconciled.reconciledAmount)}</strong>.
              </p>
            </div>
          </div>
        ) : editing ? (
          <div className="rounded-lg border border-electric/30 bg-electric/5 px-4 py-3 text-sm text-navy/80">
            You are changing a saved deposit. Uncheck a payment to send it back to Undeposited
            Funds, or check more to add them.
          </div>
        ) : null}
        {/* Bank account */}
        <div>
          <Label htmlFor="dep-account" required>Deposit To</Label>
          <Select
            id="dep-account"
            autoFocus={!isReconciled}
            disabled={isReconciled}
            value={depositAccountId}
            onChange={(e) => setDepositAccountId(e.target.value)}
            aria-required="true"
            {...fieldA11y('dep', 'account', fieldErrors)}
          >
            <option value="">Select bank account…</option>
            {bankAccounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.code} — {a.name}
              </option>
            ))}
          </Select>
          <FieldError formId="dep" name="account" errors={fieldErrors} />
        </div>

        {/* p1 fx: foreign-currency bank account */}
        {depCur && (
          <div>
            <Label htmlFor="dep-rate">Exchange rate (1 {depCur} = ? home)</Label>
            <Input
              id="dep-rate"
              type="number"
              step="0.00000001"
              min="0.00000001"
              placeholder="Blank = Currencies list rate"
              value={fxRate}
              onChange={(e) => setFxRate(e.target.value)}
            />
            <p className="text-xs text-navy/40 mt-1">
              This account is in {depCur}: only {depCur} payments are listed and amounts are in {depCur}. Any difference
              from the rate each payment was received at is recorded as an exchange gain or loss.
            </p>
          </div>
        )}

        {/* Date */}
        <div>
          <Label htmlFor="dep-date" required>Date</Label>
          <DateInput
            id="dep-date"
            disabled={isReconciled}
            value={date}
            onChange={(e) => setDate(e.target.value)}
            aria-required="true"
            {...fieldA11y('dep', 'date', fieldErrors)}
          />
          <FieldError formId="dep" name="date" errors={fieldErrors} />
        </div>

        {/* Memo */}
        <div>
          <Label htmlFor="dep-memo">Memo</Label>
          <Input
            id="dep-memo"
            placeholder="Optional note"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>

        {/* Undeposited items list */}
        <div>
          <div className="flex items-center justify-between mb-2 gap-2">
            <Label className="mb-0">Payments in Undeposited Funds <Help term="undeposited-funds" /></Label>
            <span className="flex items-center gap-3">
              {methodViews.length > 0 && (
                <label className="flex items-center gap-1.5 text-xs text-navy/60">
                  <span>View payment method</span>
                  <select
                    value={methodView}
                    onChange={(e) => setMethodFilter(e.target.value)}
                    className="text-xs border border-slate-200 rounded-md px-2 py-1 text-navy/70 bg-white"
                    aria-label="View payment method type"
                  >
                    {methodViews.map((v) => (
                      <option key={v.value} value={v.value}>
                        {v.label} ({v.count})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {visibleItems.length > 0 && (
                <button
                  type="button"
                  onClick={toggleAll}
                  className="text-xs text-electric hover:text-electric/80 font-medium"
                >
                  {allSelected ? 'Deselect all' : 'Select all'}
                </button>
              )}
            </span>
          </div>

          {loadingItems ? (
            <div className="text-sm text-navy/40 py-4 text-center">Loading payments…</div>
          ) : visibleItems.length === 0 ? (
            <div className="text-sm text-navy/40 py-4 text-center rounded-lg border border-dashed border-slate-200">
              No undeposited payments found.
            </div>
          ) : (
            <div className="rounded-lg border border-slate-200 overflow-hidden divide-y divide-slate-100">
              {visibleItems.map((p) => {
                const checked = selectedIds.has(p.id);
                return (
                  <label
                    key={p.id}
                    className={`flex items-center gap-3 px-3 py-2.5 cursor-pointer transition-colors ${
                      checked ? 'bg-electric/5' : 'hover:bg-slate-50'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleItem(p.id)}
                      className="accent-electric"
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium text-navy truncate">
                          {p.customerName ?? p.customerId ?? 'No customer'}
                          <span className="ml-2 inline-block">
                            <Badge tone={p.kind === 'sales_receipt' ? 'info' : 'neutral'}>
                              {p.kind === 'sales_receipt'
                                ? 'Sales Receipt'
                                : p.kind === 'invoice_payment'
                                  ? 'Invoice Payment'
                                  : 'Payment'}
                            </Badge>
                          </span>
                        </span>
                        <span className="text-sm font-semibold text-navy tabular-nums shrink-0">
                          {formatCurrency(p.amount, p.currency ?? undefined)}
                        </span>
                      </div>
                      <div className="flex gap-3 text-xs text-navy/50 mt-0.5">
                        <span>{formatDate(p.date)}</span>
                        {/* The Payment Method list entry ("Visa"), else the type ("Check"). */}
                        <span>{depositMethodLabel(p)}</span>
                        {p.reference && <span>#{p.reference}</span>}
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </div>

        {hiddenSelected > 0 && (
          <p className="-mt-3 text-xs text-amber-700" role="status">
            {hiddenSelected} selected payment{hiddenSelected !== 1 ? 's are' : ' is'} not shown in this view
            and will still be deposited. Choose &quot;All payment methods&quot; to see {hiddenSelected !== 1 ? 'them' : 'it'}.
          </p>
        )}

        {/* Additional deposit lines (e.g. owner contribution) */}
        <div>
          <div className="flex items-center justify-between mb-2">
            <Label className="mb-0">Deposit Lines</Label>
            <button
              type="button"
              onClick={() => setExtraLines((prev) => [...prev, emptyExtraLine()])}
              className="text-xs text-electric font-semibold hover:text-electric/70 flex items-center gap-1"
            >
              <Plus className="h-3 w-3" /> Add Line
            </button>
          </div>
          <p className="text-xs text-navy/40 mb-2">
            Positive amounts add to the deposit; negative amounts (e.g. -12.50) deduct merchant or processing fees.
          </p>
          {extraLines.length === 0 ? (
            <p className="text-xs text-navy/40">
              Money you are depositing that isn&apos;t in Undeposited Funds: choose the account it came
              from (an income account, an owner contribution, a refund) and the amount.
            </p>
          ) : (
            <div className="space-y-2" onKeyDown={extraGrid.onKeyDown}>
              {extraLines.map((l, idx) => (
                <div key={idx} data-grid-row className="flex gap-2 items-center">
                  <div className="flex-1 min-w-0">
                    <AccountSelect
                      value={l.accountId}
                      onChange={(id) => patchExtraLine(idx, { accountId: id })}
                      aria-label={`Extra line ${idx + 1} account`}
                      placeholder="From account…"
                      {...fieldA11y('dep', `extra-${idx}-account`, fieldErrors)}
                      choices={extraAccountChoices}
                      accounts={allAccounts}
                      newAccountType="income"
                      onAccountCreated={(a) => onAccountCreated?.(a as unknown as Account)}
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <TypeaheadSelect
                      placeholder="Received From"
                      aria-label={`Extra line ${idx + 1} received from`}
                      value={receivedFromValue(l)}
                      choices={nameChoices}
                      onChange={(v) => patchExtraLine(idx, receivedFromPatch(v))}
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <Input
                      placeholder="Description"
                      value={l.description}
                      onChange={(e) => patchExtraLine(idx, { description: e.target.value })}
                    />
                  </div>
                  <div className="w-28 shrink-0">
                    <AmountInput
                      placeholder="0.00"
                      aria-label={`Extra line ${idx + 1} amount`}
                      {...fieldA11y('dep', `extra-${idx}-amount`, fieldErrors)}
                      value={l.amount}
                      onChange={(e) => patchExtraLine(idx, { amount: e.target.value })}
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setExtraLines((prev) => prev.filter((_, i) => i !== idx))}
                    className="text-red-400 hover:text-red-600"
                    title="Remove line"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
              {Object.keys(fieldErrors)
                .filter((k) => k.startsWith('extra-'))
                .map((k) => (
                  <FieldError key={k} formId="dep" name={k} errors={fieldErrors} />
                ))}
            </div>
          )}
        </div>

        {/* Cash back (behind a link: it is subtracted from the deposit) */}
        {!showCashBack ? (
          <button
            type="button"
            onClick={() => setShowCashBack(true)}
            className="text-xs text-electric font-semibold hover:text-electric/70 flex items-center gap-1"
          >
            <Plus className="h-3 w-3" /> Take cash back from this deposit
          </button>
        ) : (
        <div>
          <Label className="mb-1">Cash Back (optional)</Label>
          <p className="mb-2 text-xs text-navy/50">
            Money you kept out of this deposit; it is subtracted. To deposit money, use a deposit line above.
          </p>
          <div className="flex flex-wrap gap-2">
            <div className="flex-1 min-w-[180px]">
              <Select
                value={cashBackAccountId}
                onChange={(e) => setCashBackAccountId(e.target.value)}
                aria-label="Cash back goes to"
                {...fieldA11y('dep', 'cashBackAccount', fieldErrors)}
              >
                <option value="">Cash back goes to…</option>
                {allAccounts
                  .filter((a) => a.id !== depositAccountId)
                  .map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.code} — {a.name}
                    </option>
                  ))}
              </Select>
            </div>
            <div className="flex-1 min-w-[140px]">
              <Input
                placeholder="Cash back memo (optional)"
                aria-label="Cash back memo"
                value={cashBackMemo}
                onChange={(e) => setCashBackMemo(e.target.value)}
              />
            </div>
            <div className="w-28 shrink-0">
              <AmountInput
                placeholder="0.00"
                aria-label="Cash back amount"
                {...fieldA11y('dep', 'cashBackAmount', fieldErrors)}
                value={cashBackAmount}
                onChange={(e) => setCashBackAmount(e.target.value)}
              />
            </div>
          </div>
          <FieldError formId="dep" name="cashBackAccount" errors={fieldErrors} />
          <FieldError formId="dep" name="cashBackAmount" errors={fieldErrors} />
        </div>
        )}
        <FieldError formId="dep" name="total" errors={fieldErrors} />

        <EntryGuardrailsBanner
          warnings={guardrails.warnings}
          onDismiss={guardrails.dismiss}
          onInspectEntry={(id) => setInspectEntryId(id)}
        />

        {/* Live total */}
        {(selectedIds.size > 0 || extraTotal !== 0 || cashBackNum > 0) && (
          <div className="rounded-lg bg-navy/5 px-4 py-3 space-y-1">
            <div className="flex items-center justify-between text-sm text-navy/70">
              <span>
                Selected ({selectedIds.size} item{selectedIds.size !== 1 ? 's' : ''})
              </span>
              <span className="tabular-nums">{money(selectedTotal.toFixed(2))}</span>
            </div>
            {extraTotal !== 0 && (
              <div className="flex items-center justify-between text-sm text-navy/70">
                <span>Additional lines</span>
                <span className="tabular-nums">{money(extraTotal.toFixed(2))}</span>
              </div>
            )}
            {cashBackNum > 0 && (
              <div className="flex items-center justify-between text-sm text-navy/70">
                <span>Cash back</span>
                <span className="tabular-nums">-{money(cashBackNum.toFixed(2))}</span>
              </div>
            )}
            <div className="flex items-center justify-between border-t border-navy/10 pt-1">
              <span className="text-sm font-semibold text-navy/70">Net deposit</span>
              <span className="text-lg font-bold text-navy tabular-nums">
                {money(netTotal.toFixed(2))}
              </span>
            </div>
            {isReconciled && editing?.reconciled && reconciledRemaining && (
              <div
                className={`text-xs font-medium pt-1 ${
                  reconciledAmountMismatch ? 'text-red-700' : 'text-emerald-700'
                }`}
              >
                {reconciledAmountMismatch
                  ? `Reconciled total: ${money(editing.reconciled.reconciledAmount)} — Remaining to allocate: ${money(reconciledRemaining.toFixed(2))}`
                  : `Matches reconciled total (${money(editing.reconciled.reconciledAmount)})`}
              </div>
            )}
          </div>
        )}
      </div>
      <AttachmentPanel className="mt-4" entityType="deposit" entityId={editing?.id} />
      <EntryDetailModal entryId={inspectEntryId} back="/deposits" onClose={() => setInspectEntryId(null)} />
      {discard.dialog}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

function DepositsPageContent() {
  const [deposits, setDeposits] = useState<Deposit[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [undepositedItems, setUndepositedItems] = useState<UndepositedItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingItems, setLoadingItems] = useState(false);
  const [showModal, setShowModal] = useState(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [pendingVoid, setPendingVoid] = useState<string | null>(null);
  const [editing, setEditing] = useState<DepositEdit | null>(null);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);

  /** Remounts the form: Revert / Clear, and moving to another deposit (Previous / Next). */
  const [formKey, setFormKey] = useState(0);
  const nav = useAdjacentTransactions(deposits, editing?.id ?? null, (d) => d.date);
  async function goTo(d: Deposit) {
    await openEdit(d.id);
    setFormKey((k) => k + 1);
  }

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that deposit.
  useOpenParam((id) => void openEdit(id), !loading);

  async function openEdit(id: string) {
    setLoadingEditId(id);
    try {
      const [dep] = await Promise.all([
        api.get<Deposit>(`/api/deposits/${id}`),
        fetchSupportingData(),
      ]);
      setEditing(depositToEdit(dep));
      setShowModal(true);
    } catch (err: unknown) {
      toastError(err, 'Failed to load the deposit.');
    } finally {
      setLoadingEditId(null);
    }
  }

  const fetchDeposits = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await api.get<Deposit[]>('/api/deposits');
      setDeposits(rows);
    } catch (err: unknown) {
      toastError(err, 'Failed to load deposits.');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchSupportingData = useCallback(async () => {
    try {
      const [accts, items] = await Promise.all([
        api.get<Account[]>('/api/accounts'),
        (async () => {
          setLoadingItems(true);
          const r = await api.get<UndepositedItem[]>('/api/deposits/undeposited');
          setLoadingItems(false);
          return r;
        })(),
      ]);
      setAccounts(accts);
      setUndepositedItems(items);
    } catch (err: unknown) {
      toastError(err, 'Failed to load data.');
      setLoadingItems(false);
    }
  }, []);

  useEffect(() => {
    fetchDeposits();
    fetchSupportingData();
  }, [fetchDeposits, fetchSupportingData]);

  function openModal() {
    // Refresh undeposited items each time the modal is opened.
    setEditing(null);
    fetchSupportingData();
    setShowModal(true);
  }

  // Quick Actions & Missing-Recurring Radar navigate here with ?new=1 (with optional accountId/amount).
  useNewParam((sp) => {
    const qAccountId = sp.get('accountId');
    const qAmount = sp.get('amount');
    if (qAccountId || qAmount) {
      setPrefill({
        lines: [{ ...emptyExtraLine(), accountId: qAccountId ?? '', amount: qAmount ?? '' }],
      });
      setFormKey((k) => k + 1);
    }
    openModal();
  });
  // A register's Splits button (or the command bar): a NEW deposit filled in, one line per split.
  const [prefill, setPrefill] = useState<DepositPrefill | null>(null);
  usePrefill(
    'deposit',
    (p) => {
      setPrefill({
        depositAccountId: p.paymentAccountId,
        date: p.date,
        memo: p.memo,
        lines: p.lines
          .filter((l) => l.accountId || l.amount)
          .map((l) => ({ ...emptyExtraLine(), accountId: l.accountId ?? '', amount: l.amount ?? '', description: l.description ?? '' })),
      });
      setFormKey((k) => k + 1);
      openModal();
    },
    !loading && accounts.length > 0,
  );
  // Drill-downs (the transaction log) link here with ?focus=<id> — open that deposit.
  useFocusId(true, (id) => void openEdit(id));

  function handleCreated() {
    fetchDeposits();
    fetchSupportingData();
  }

  async function handleVoid(id: string) {
    setVoidingId(id);
    try {
      await api.del(`/api/deposits/${id}`);
      toast('Deposit voided — items returned to Undeposited Funds.', 'success');
      await Promise.all([fetchDeposits(), fetchSupportingData()]);
    } catch (err: unknown) {
      toastError(err, 'Failed to void deposit.');
    } finally {
      setVoidingId(null);
      setPendingVoid(null);
    }
  }

  // "Deposit To": bank accounts and other current assets — never UF, A/R, inventory or fixed assets
  // (a deposit being edited keeps the account it was saved to, so the select can show it).
  const bankAccounts = depositToAccounts(accounts, [editing?.depositAccountId]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Make Deposits"
        icon={Landmark}
        action={
          <Button data-shortcut="new" onClick={openModal}>
            <Plus className="h-4 w-4" /> Make Deposit
          </Button>
        }
      />

      {/* Undeposited Funds summary banner */}
      {undepositedItems.length > 0 && (
        <div className="mb-6 flex items-center justify-between rounded-xl bg-gold/10 border border-gold/30 px-5 py-3">
          <div>
            <p className="text-sm font-semibold text-navy">
              {undepositedItems.length} undeposited item
              {undepositedItems.length !== 1 ? 's' : ''} in Undeposited Funds
            </p>
            <p className="text-xs text-navy/60 mt-0.5">
              Total:{' '}
              <strong>
                {formatCurrency(
                  undepositedItems
                    .reduce((s, p) => s + Number(p.amount), 0)
                    .toFixed(2),
                )}
              </strong>
            </p>
          </div>
          <Button size="sm" onClick={openModal}>
            Make Deposit
          </Button>
        </div>
      )}

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="py-20 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : deposits.length === 0 ? (
          <EmptyState
            icon={Landmark}
            title="No deposits yet"
            message="After you receive payments, take them to the bank and record the deposit here so your books match your bank statement."
            action={
              <Button onClick={openModal}>
                <Plus className="h-4 w-4" /> Make Deposit
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Date</Th>
                <Th>Account</Th>
                <Th>Lines</Th>
                <Th>Memo</Th>
                <Th>Status</Th>
                <Th numeric>Total</Th>
                <Th />
              </Tr>
            </thead>
            <tbody>
              {deposits.map((dep) => (
                <RowDropAttachTr
                  key={dep.id}
                  entityType="deposit"
                  entityId={dep.id}
                  attachLabel={
                    dep.memo?.trim()
                      ? `Deposit (${dep.memo.trim().slice(0, 32)})`
                      : `Deposit (${formatDate(dep.date)})`
                  }
                  data-source-ref={`deposit:${dep.id}`}
                  data-row-open={!dep.voidedAt ? '' : undefined}
                  onDoubleClick={() => {
                    if (!dep.voidedAt) void openEdit(dep.id);
                  }}
                  className={`transition-colors hover:bg-electric/[.04] ${dep.voidedAt ? 'opacity-60' : 'cursor-pointer'}`}
                >
                  <Td className="text-navy/70">{formatDate(dep.date)}</Td>
                  <Td className="font-medium text-navy">
                    {dep.accountCode ? (
                      <span>
                        <span className="text-navy/50 text-xs mr-1">{dep.accountCode}</span>
                        {dep.accountName}
                      </span>
                    ) : (
                      dep.depositAccountId
                    )}
                  </Td>
                  <Td className="text-navy/70">
                    {dep.lines.length} line{dep.lines.length !== 1 ? 's' : ''}
                  </Td>
                  <Td className="text-navy/60 text-sm">{dep.memo ?? '—'}</Td>
                  <Td>
                    {dep.voidedAt ? (
                      <Badge tone="void">Voided</Badge>
                    ) : (
                      <Badge tone="success">Posted</Badge>
                    )}
                  </Td>
                  <Td numeric className="font-semibold text-navy">
                    {formatCurrency(dep.total, dep.currency ?? undefined)}
                  </Td>
                  <Td className="text-right">
                    {!dep.voidedAt && (
                      <Button variant="ghost" size="sm" loading={loadingEditId === dep.id} onClick={() => openEdit(dep.id)}>
                        <Pencil className="h-4 w-4" />
                        Edit
                      </Button>
                    )}
                    {!dep.voidedAt && (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-red-500 hover:text-red-700 hover:bg-red-50"
                        disabled={voidingId === dep.id}
                        onClick={() => setPendingVoid(dep.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                        Void
                      </Button>
                    )}
                  </Td>
                </RowDropAttachTr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Summary footer (voided deposits excluded) */}
      {deposits.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {deposits.length} deposit{deposits.length !== 1 ? 's' : ''}
          </span>
          <span>
            Total deposited:{' '}
            <span className="font-semibold text-navy/70">
              {/* In home currency: a foreign deposit counts at its home value (not its EUR amount). */}
              {formatCurrency(depositListHomeTotal(deposits))}
            </span>
          </span>
        </div>
      )}

      <MakeDepositModal
        key={formKey}
        open={showModal}
        nav={
          <TransactionNav
            sourceRef={editing ? `deposit:${editing.id}` : null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editing?.id ?? 'new'}`}
          />
        }
        onClose={() => {
          setShowModal(false);
          setEditing(null);
          setPrefill(null);
        }}
        onCreated={handleCreated}
        editing={editing}
        prefill={prefill}
        bankAccounts={bankAccounts}
        allAccounts={accounts}
        onAccountCreated={(a) => setAccounts((prev) => [...prev, a])}
        undepositedItems={undepositedItems}
        loadingItems={loadingItems}
      />

      <ConfirmDialog
        open={!!pendingVoid}
        title="Void deposit?"
        message="Items will be returned to Undeposited Funds."
        confirmLabel="Void"
        tone="danger"
        loading={!!voidingId}
        onConfirm={() => pendingVoid && handleVoid(pendingVoid)}
        onClose={() => setPendingVoid(null)}
      />
    </main>
  );
}

export default function DepositsPage() {
  return (
    <Suspense fallback={null}>
      <DepositsPageContent />
    </Suspense>
  );
}
