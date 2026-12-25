'use client';

import { Suspense, useEffect, useMemo, useRef, useState, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  Lock,
  NotebookPen,
  Plus,
  Trash2,
  Pencil,
  Undo2,
  PlusCircle,
  MinusCircle,
  CheckCircle2,
  XCircle,
} from 'lucide-react';
import { sourceFormHref } from '@/lib/reports/drilldown';
import {
  AmountInput,
  Button,
  Card,
  DateInput,
  Input,
  Label,
  Badge,
  Table,
  Th,
  Td,
  Tr,
  Modal,
  ConfirmDialog,
  EmptyState,
  Spinner,
  PageHeader,
  toast,
  toastError,
  useGridKeys,
  DocNumberInput,
} from '@/components/ui';
import { Help } from '@/components/Help';
import { TypeaheadSelect } from '@/components/TypeaheadSelect';
import { AccountSelect } from '@/components/AccountSelect';
import type { TypeaheadChoice } from '@/lib/typeahead';
import { computeJournalBalance, journalPayloadAmount, journalPayloadLines, normalizeAmount } from '@/lib/journalBalance';
import { api } from '@/lib/client';
import { useOpenParam } from '@/lib/useOpenParam';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import { Money, formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/format';
import { firstOfNextMonthISO, todayISO } from '@/lib/dates';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import EntryDetailModal from '@/components/EntryDetailModal';
import { EntryGuardrailsBanner } from '@/components/EntryGuardrailsBanner';
import { useEntryGuardrails } from '@/lib/useEntryGuardrails';
// wave2 prefs: Preferences-driven labels/warnings, memorize (Ctrl+M), attachments
import { usePreferences } from '@/lib/usePreferences';
import { classWarningApplies, confirmTransactionDate } from '@/lib/formPrefs';
import { formatAccountLabel } from '@/lib/preferences';
import MemorizeButton from '@/components/MemorizeButton';
import AttachmentPanel from '@/components/AttachmentPanel';
import { activeOrSelected, otherNameLabel, type OtherNameEntry } from '@/lib/lists/otherNameOptions';
import { useErrorFixes } from '@/components/ErrorFixPanel';
import { FieldError, fieldA11y } from '@/components/FieldError';
import { applyFixPatch, balanceFixes, formLineUpdates, missingClassCheck, missingClassFixes, type ErrorFix } from '@/lib/errorFixes';
import { collectErrors, dateMessage, requiredMessage } from '@/lib/fieldValidation';
import { isJournalScreenEntry } from '@/lib/journalScreen';
import { TransactionNav, useAdjacentTransactions } from '@/components/TransactionNav';
import { SaveAndNewButton } from '@/components/FormShortcuts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface JournalEntry {
  id: string;
  entryNumber: number;
  date: string;
  description: string;
  reference: string | null;
  status: string;
  sourceRef?: string | null;
  isAdjusting?: boolean;
  createdAt: string;
  voidedAt: string | null;
}

interface EntryDetailLine {
  id: string;
  accountId: string;
  debit: string | null;
  credit: string | null;
  memo: string | null;
  classId: string | null;
  entityType?: string | null;
  entityId?: string | null;
  /** Lines on a bank / card account kept in a foreign currency: the amount in that currency. */
  currency?: string | null;
  foreignAmount?: string | null;
}

interface EntryReconciledInfo {
  isReconciled: true;
  reconciliationId: string;
  statementDate: string;
  bankAccountId: string;
  glAccountId: string;
  glAccountName: string;
  reconciledAmount: string;
  reconciledLines: Array<{ lineId: string; accountId: string; accountName: string }>;
}

interface EntryDetail {
  id: string;
  entryNumber: number;
  date: string;
  description: string;
  reference: string | null;
  status: string;
  sourceRef: string | null;
  isAdjusting?: boolean;
  lines: EntryDetailLine[];
  reconciled?: EntryReconciledInfo | null;
}

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string;
  /** A bank / card account kept in another currency (null or the home code = home currency). */
  currency?: string | null;
}

/** A row of the currency list (for the home code and the list rate shown as the default). */
interface CurrencyOption {
  code: string;
  rateToBase: string;
  isBase: boolean;
}

/** A customer / vendor / employee / Other Names entry for the QB "Name" column. value = "<kind>:<id>". */
interface NameOption {
  value: string;
  label: string;
  kind: 'customer' | 'vendor' | 'employee' | 'other';
  /** Inactive entries are offered only on the line that already uses them. */
  inactive?: boolean;
}

const NAME_GROUP_LABEL: Record<NameOption['kind'], string> = {
  customer: 'Customers',
  vendor: 'Vendors',
  employee: 'Employees',
  other: 'Other Names',
};

interface ClassOption {
  id: string;
  name: string;
}

interface LineRow {
  id: number; // client-side key only
  /** Original DB journal_entry_lines.id when loaded for editing (used to lock reconciled lines). */
  sourceLineId?: string | null;
  accountId: string;
  debit: string;
  credit: string;
  memo: string;
  classId: string;
  /** "<kind>:<id>" or '' (QB Name column). */
  name: string;
  /** On an account kept in a foreign currency: the amount in that currency ('' = convert at the rate). */
  foreignAmount: string;
  /** The foreign amount came with the saved entry (it is dropped when the line's amount or the rate changes). */
  foreignSaved?: boolean;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// todayISO (local date) and firstOfNextMonthISO (QB default reversing date, UTC year-month like
// the server's defaultReversalDate) live in lib/dates.ts.

function statusTone(status: string): 'success' | 'void' | 'neutral' {
  if (status === 'posted') return 'success';
  if (status === 'void') return 'void';
  return 'neutral';
}

// ---------------------------------------------------------------------------
// Entry form modal (create + edit)
// ---------------------------------------------------------------------------

function emptyLine(id: number): LineRow {
  return { id, accountId: '', debit: '', credit: '', memo: '', classId: '', name: '', foreignAmount: '' };
}

let lineCounter = 0;

const FOREIGN_AMOUNT_RE = /^\d+(\.\d{1,2})?$/;
const RATE_RE = /^\d+(\.\d+)?$/;

/** Body sent to /api/journal-entries (fix patches address its paths). */
interface JournalPayload {
  date: string;
  description: string;
  reference: string | null;
  isAdjusting: boolean;
  /** Multi-currency: the rate typed for the entry's foreign bank / card lines, and its currency. */
  currency?: string;
  exchangeRate?: string;
  lines: Array<{
    accountId: string;
    debit: string | undefined;
    credit: string | undefined;
    memo: string | null;
    classId: string | null;
    entityType: string | null;
    entityId: string | null;
    foreignAmount?: string;
  }>;
}

interface EntryFormModalProps {
  open: boolean;
  onClose: () => void;
  onSaved: () => void;
  accounts: Account[];
  classes: ClassOption[];
  names: NameOption[];
  /** The currency list (empty when it can't be read): home code and list rates. */
  currencies?: CurrencyOption[];
  /** When set, the modal edits this entry (prefilled) instead of creating a new one. */
  editEntry: EntryDetail | null;
  /** QB's Previous / Next / Revert / Journal toolbar (components/TransactionNav.tsx). */
  nav?: React.ReactNode;
  /** An account was set up from a line's Account column ("Account Not Found — Set Up"). */
  onAccountCreated?: (account: Account) => void;
}

/** Which kind of name a line's account requires (QB: A/R needs a customer, A/P a vendor). */
const NAME_HINT = { customer: 'Customer', vendor: 'Vendor', employee: 'Employee', other: 'Other name' } as const;

function requiredNameKind(acct: Account | undefined): 'customer' | 'vendor' | null {
  if (!acct) return null;
  if (acct.type === 'asset' && acct.subtype === 'accounts_receivable') return 'customer';
  if (acct.type === 'liability' && acct.subtype === 'accounts_payable') return 'vendor';
  return null;
}

function EntryFormModal({
  open,
  onClose,
  onSaved,
  accounts,
  classes,
  names,
  currencies = [],
  editEntry,
  nav = null,
  onAccountCreated,
}: EntryFormModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const [date, setDate] = useState(todayISO());
  const [description, setDescription] = useState('');
  const [reference, setReference] = useState('');
  /** The Entry No. the server suggested (sent only if the user changed it). */
  const [suggestedRef, setSuggestedRef] = useState('');
  const [isAdjusting, setIsAdjusting] = useState(false);
  /** Multi-currency: home units per 1 unit of the entry's foreign currency ('' = list / saved rate). */
  const [exchangeRate, setExchangeRate] = useState('');
  const [lines, setLines] = useState<LineRow[]>(() => [
    emptyLine(++lineCounter),
    emptyLine(++lineCounter),
  ]);
  const [saving, setSaving] = useState(false);
  const [inspectEntryId, setInspectEntryId] = useState<string | null>(null);
  const prefs = usePreferences();
  const fixer = useErrorFixes<JournalPayload>();
  /** Fields the user has left (inline messages show after the first visit, not while typing). */
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const touch = (k: string) => setTouched((t) => (t[k] ? t : { ...t, [k]: true }));

  const editing = !!editEntry;

  // Reset / prefill on open
  useEffect(() => {
    if (!open) return;
    if (editEntry) {
      setDate(editEntry.date.slice(0, 10));
      setDescription(editEntry.description);
      setReference(editEntry.reference ?? '');
      setSuggestedRef('');
      setIsAdjusting(!!editEntry.isAdjusting);
      setLines(
        editEntry.lines.map((l) => ({
          id: ++lineCounter,
          sourceLineId: l.id,
          accountId: l.accountId,
          debit: l.debit ?? '',
          credit: l.credit ?? '',
          memo: l.memo ?? '',
          classId: l.classId ?? '',
          name: l.entityType && l.entityId ? `${l.entityType}:${l.entityId}` : '',
          // The saved foreign amount, shown as it is kept (see updateLine for when it is dropped).
          foreignAmount: l.currency && l.foreignAmount != null ? l.foreignAmount : '',
          foreignSaved: Boolean(l.currency && l.foreignAmount != null),
        })),
      );
      setExchangeRate('');
    } else {
      setDate(todayISO());
      setDescription('');
      setReference('');
      setSuggestedRef('');
      // Preferences > Accounting 'Automatically number journal entries': next Entry No. — the
      // server's, from journal entries only (the newest entries of every kind carry invoice,
      // bill and check numbers, which the journal's numbering never follows).
      if (prefs.company.autoAssignJeNumbers) {
        api
          .get<{ nextNumber?: string }>('/api/journal-entries?nextNumber=1&limit=1')
          .then((d) => {
            if (d.nextNumber) {
              setSuggestedRef(d.nextNumber);
              setReference((r) => r || d.nextNumber!);
            }
          })
          .catch(() => {});
      }
      setIsAdjusting(false);
      setLines([emptyLine(++lineCounter), emptyLine(++lineCounter)]);
      setExchangeRate('');
    }
    setSaving(false);
    setTouched({});
    fixer.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editEntry]);

  const updateLine = (id: number, field: keyof LineRow, value: string) => {
    setLines((prev) =>
      prev.map((l) => {
        if (l.id !== id) return l;
        // A foreign amount belongs to its account, and one that came with the saved entry to the
        // line as saved: another account or amount drops it, so the line converts at the rate
        // (as the server does for a changed line). Typing a foreign amount makes it the user's own.
        const fx: Partial<LineRow> =
          (field === 'accountId' && value !== l.accountId) || ((field === 'debit' || field === 'credit') && l.foreignSaved)
            ? { foreignAmount: '', foreignSaved: false }
            : field === 'foreignAmount'
              ? { foreignSaved: false }
              : {};
        // Entering debit clears credit and vice versa
        if (field === 'debit' && value) return { ...l, ...fx, debit: value, credit: '' };
        if (field === 'credit' && value) return { ...l, ...fx, credit: value, debit: '' };
        return { ...l, ...fx, [field]: value };
      }),
    );
  };

  /** A new rate converts again every foreign amount that only came with the saved entry. */
  const changeRate = (value: string) => {
    setExchangeRate(value);
    setLines((prev) => prev.map((l) => (l.foreignSaved ? { ...l, foreignAmount: '', foreignSaved: false } : l)));
  };

  const addLine = () => setLines((prev) => [...prev, emptyLine(++lineCounter)]);
  const removeLine = (id: number) =>
    setLines((prev) => (prev.length > 2 ? prev.filter((l) => l.id !== id) : prev));

  // Find-as-you-type pickers for the line grid (type a name or account number, then Tab).
  const accountChoices: TypeaheadChoice[] = accounts
    .filter((a) => a.subtype !== 'non_posting')
    .map((a) => ({ id: a.id, label: formatAccountLabel(a, prefs.company), terms: [a.code, a.name] }));
  const classChoices: TypeaheadChoice[] = classes.map((c) => ({ id: c.id, label: c.name }));
  /** A/R lines list only customers and A/P lines only vendors (as the server requires). */
  /** Inactive names are offered only on the line that already uses them (gapsa). */
  const nameChoicesFor = (need: 'customer' | 'vendor' | null, selected?: string | null): TypeaheadChoice[] =>
    activeOrSelected(names, selected)
      .filter((n) => !need || n.kind === need)
      .map((n) => ({ id: n.value, label: n.label, hint: NAME_HINT[n.kind] }));

  // Line-grid keyboard ergonomics: Ctrl+Insert add / Ctrl+Delete remove / Enter down.
  const grid = useGridKeys({
    addRow: addLine,
    removeRow: (idx) => {
      const line = lines[idx];
      if (line) removeLine(line.id);
    },
    disabled: saving,
  });

  // Live, decimal-exact balance check (lib/journalBalance.ts). Save stays disabled until
  // debits equal credits, so an UNBALANCED error never reaches the user.
  const bal = computeJournalBalance(lines);
  const missingHeader = !date ? 'Enter a date.' : !description.trim() ? 'Enter a description.' : null;
  // QB rule: lines on Accounts Receivable need a customer, lines on Accounts Payable a vendor.
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const nameProblemIdx = lines.findIndex((l) => {
    const need = requiredNameKind(accountById.get(l.accountId));
    return need !== null && !l.name.startsWith(`${need}:`);
  });
  const nameBlocker =
    nameProblemIdx >= 0
      ? `Line ${nameProblemIdx + 1} uses ${
          requiredNameKind(accountById.get(lines[nameProblemIdx].accountId)) === 'customer'
            ? 'Accounts Receivable — pick the customer'
            : 'Accounts Payable — pick the vendor'
        } in the Name column.`
      : null;

  // Multi-currency: lines on a bank / card account kept in a foreign currency also record the
  // amount in that currency. It can be typed per line; a blank one is converted at the rate typed
  // here, else the currency list's rate (on an edit, the rate the entry was saved at).
  const homeCode = currencies.find((c) => c.isBase)?.code.trim().toUpperCase() ?? null;
  const foreignOf = (accountId: string): string | null => {
    const code = (accountById.get(accountId)?.currency ?? '').trim().toUpperCase();
    return code && code !== homeCode ? code : null;
  };
  const foreignCodes = [...new Set(lines.map((l) => foreignOf(l.accountId)).filter((c): c is string => !!c))];
  const entryCurrency = foreignCodes.length === 1 ? foreignCodes[0] : null;
  const listRate = (code: string) => currencies.find((c) => c.code.trim().toUpperCase() === code)?.rateToBase ?? null;
  const rateText = exchangeRate.trim();
  const rateOk = rateText !== '' && RATE_RE.test(rateText) && Number(rateText) > 0;
  /** The amount a blank foreign amount will get (shown as its placeholder), when it can be told. */
  const convertedHint = (l: LineRow, code: string): string => {
    const home = normalizeAmount(l.debit || l.credit);
    const rate = code === entryCurrency && rateOk ? rateText : editing ? null : listRate(code);
    if (!home || !FOREIGN_AMOUNT_RE.test(home) || !rate || !(Number(rate) > 0)) return 'converted at the rate';
    return Money.toString(Money.round2(Money.div(home, rate)));
  };
  const fxProblemIdx = lines.findIndex((l) => {
    const fa = normalizeAmount(l.foreignAmount);
    return !!foreignOf(l.accountId) && fa !== '' && !FOREIGN_AMOUNT_RE.test(fa);
  });
  const fxBlocker =
    fxProblemIdx >= 0
      ? `Line ${fxProblemIdx + 1}: the amount in ${foreignOf(lines[fxProblemIdx].accountId)} isn’t a number (use digits like 100.00).`
      : entryCurrency && rateText !== '' && !rateOk
        ? `The exchange rate isn’t a number above zero (use digits like 1.0850).`
        : null;
  const blocker = missingHeader ?? nameBlocker ?? fxBlocker ?? bal.blocker;
  const canSubmit = bal.canSave && !missingHeader && !nameBlocker && !fxBlocker;

  // Inline field messages (lib/fieldValidation.ts), shown once the field has been visited.
  const fieldErrors = collectErrors({
    date: touched.date ? dateMessage(date, 'Date') : null,
    description: touched.description
      ? requiredMessage(description, 'Enter a description so you can find this entry later.')
      : null,
  });

  // Fix-it for an out-of-balance entry, right where the difference shows: the same builder the
  // server uses (lib/errorFixes.ts), applied to the form's own lines.
  const formBalanceFixes: ErrorFix[] =
    !bal.balanced && bal.invalidLines.length === 0 && Number(bal.difference) !== 0 ? balanceFixes(lines) : [];
  const applyFormBalanceFix = (fix: ErrorFix) => {
    setLines((prev) => applyFixPatch({ lines: prev }, fix.patch).lines);
  };

  // Which form line each payload line came from (the payload skips lines without an account).
  const payloadLineIds = lines.filter((l) => l.accountId).map((l) => l.id);

  /** journalPayloadLines plus the typed foreign amount of each line on a foreign bank / card account. */
  const payloadLinesWithFx = (): JournalPayload['lines'] => {
    const withAccount = lines.filter((l) => l.accountId);
    return journalPayloadLines(lines).map((pl, i) => {
      const src = withAccount[i];
      const fa = src && foreignOf(src.accountId) ? journalPayloadAmount(src.foreignAmount) : undefined;
      return fa ? { ...pl, foreignAmount: fa } : pl;
    });
  };

  /** Copy a fix's changes (request-body paths) back onto the form. */
  const applyToForm = (patched: JournalPayload, fix: ErrorFix) => {
    if ((fix.patch ?? []).some((op) => op.path === 'date') && typeof patched.date === 'string') setDate(patched.date);
    const updates = formLineUpdates<JournalPayload['lines'][number], number>(fix, patched, 'lines', payloadLineIds);
    if (updates.length === 0) return;
    const byId = new Map(updates.map((u) => [u.key, u.line]));
    setLines((prev) =>
      prev.map((l) => {
        const pl = byId.get(l.id);
        return pl
          ? { ...l, accountId: pl.accountId, debit: pl.debit ?? '', credit: pl.credit ?? '', classId: pl.classId ?? '' }
          : l;
      }),
    );
  };

  /** Post / update. Throws on failure (the fix presenter shows it). */
  const send = async (payload: JournalPayload) => {
    setSaving(true);
    try {
      if (editing && editEntry) {
        await api.patch(`/api/journal-entries/${editEntry.id}`, payload);
        toast('Journal entry updated', 'success');
      } else {
        await api.post('/api/journal-entries', payload);
        toast('Journal entry posted', 'success');
      }
      fixer.clear();
      onSaved();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSubmit = async (returnAfter = false) => {
    returnAfterSaveRef.current = returnAfter;
    setTouched({ date: true, description: true });
    if (!canSubmit) return;
    // Preferences: date range warning.
    if (!confirmTransactionDate(date, prefs)) return;
    const payload: JournalPayload = {
      date,
      description: description.trim(),
      // The suggested Entry No. left as it was is not sent: the server numbers it as it saves, so
      // two people entering journal entries at once never both get "1005".
      reference: reference.trim() && reference.trim() !== suggestedRef ? reference.trim() : null,
      isAdjusting,
      ...(entryCurrency && rateOk ? { currency: entryCurrency, exchangeRate: rateText } : {}),
      // Exactly what the Save gate validated ("1,250.00 " -> "1250.00"), names included, and the
      // amount in its own currency on a line of a foreign bank / card account.
      lines: payloadLinesWithFx(),
    };
    const ctx = { payload, resubmit: send, applyToForm, fallback: 'Failed to save entry.' };
    // Class tracking "warn when a line has no class" (lib/formPrefs.ts): offer fixes instead of a
    // yes/no box — use the class already on another line, or save without one.
    const classless = classWarningApplies(null, prefs) ? missingClassCheck(payload.lines, classes) : null;
    if (classless) {
      fixer.offer(
        { title: 'Some lines have no class', message: classless.message },
        missingClassFixes(classless),
        ctx,
      );
      return;
    }
    try {
      await send(payload);
    } catch (err: unknown) {
      fixer.report(err, ctx);
    }
  };

  const isReconciled = Boolean(editing && editEntry?.reconciled?.isReconciled);
  const reconciledLineIds = new Set((editEntry?.reconciled?.reconciledLines ?? []).map((r) => r.lineId));
  const diffIsZero = Number(bal.difference) === 0;

  // Real-time non-blocking pre-save guardrails (duplicates, vendor coding memory, dates).
  const guardrailAccountIds = useMemo(
    () => lines.filter((l) => l.accountId).map((l) => l.accountId),
    [lines],
  );
  const firstVendorId = lines.find((l) => l.name.startsWith('vendor:'))?.name.slice('vendor:'.length) ?? null;
  const firstCustomerId = lines.find((l) => l.name.startsWith('customer:'))?.name.slice('customer:'.length) ?? null;
  const guardrailAmount = Number(bal.totalDebits) > 0 ? bal.totalDebits : bal.totalCredits;
  const guardrails = useEntryGuardrails({
    kind: 'journal',
    date,
    amount: guardrailAmount,
    payeeName: description.trim() || null,
    vendorId: firstVendorId,
    customerId: firstCustomerId,
    accountIds: guardrailAccountIds,
    excludeEntryId: editEntry?.id ?? null,
    enabled: open && !isReconciled,
  });
  useEffect(() => {
    if (open) guardrails.resetDismissed();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editEntry?.id]);

  const gridCols = 'grid-cols-[1fr_130px_110px_120px_92px_92px_28px]';

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title={editing ? `Edit Journal Entry #${editEntry?.entryNumber}` : 'New Journal Entry'}
      footer={
        <>
          <MemorizeButton
            docType="journal_entry"
            shortcut={open}
            defaultName={description.trim() || undefined}
            getTemplate={() => {
              if (!bal.canSave) return 'Balance the entry (debits = credits) before memorizing.';
              if (!description.trim()) return 'Enter a description before memorizing.';
              // The same lines a save posts (the Name column too: A/R and A/P lines need it).
              return {
                date,
                description: description.trim(),
                reference: reference.trim() || null,
                isAdjusting,
                lines: journalPayloadLines(lines),
              };
            }}
          />
          <Button variant="secondary" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <SaveAndNewButton disabled={saving || !canSubmit} />
          <Button
            data-shortcut="save-close"
            onClick={() => void handleSubmit(false)}
            disabled={!canSubmit}
            loading={saving}
            aria-describedby={blocker ? 'je-save-blocker' : undefined}
            title={blocker ?? undefined}
          >
            Save &amp; Close
          </Button>
          <SaveAndReturnButton
            target={returnTarget}
            onClick={() => void handleSubmit(true)}
            disabled={!canSubmit}
            loading={saving}
            title={blocker ?? undefined}
          />
        </>
      }
    >
      {fixer.panel}
      {isReconciled && editEntry?.reconciled ? (
        <div className="mb-4 flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
          <Lock className="h-4 w-4 mt-0.5 shrink-0 text-amber-700" aria-hidden="true" />
          <div>
            <p className="font-semibold">
              Reconciled journal entry — statement date {formatDate(editEntry.reconciled.statementDate)}
            </p>
            <p className="mt-0.5 text-amber-900/90">
              Date and reconciled bank/card line(s) are locked until you{' '}
              <Link href="/reconcile" className="font-semibold underline">
                Undo Reconciliation
              </Link>
              . You can recategorize or split the other lines as long as the entry remains balanced.
            </p>
          </div>
        </div>
      ) : editing ? (
        <p className="mb-4 rounded-lg bg-gold/10 border border-gold/30 px-3 py-2 text-xs text-navy/80">
          Changing the date or a line&apos;s account, amount, class or name voids the original entry
          and posts a corrected one (the audit trail keeps both versions). Memo, description,
          Entry No. and Adjusting Entry changes keep the same entry.
        </p>
      ) : null}

      {/* Header fields */}
      <div className="mb-4">{nav}</div>
      <div className="grid grid-cols-2 gap-4 mb-5">
        <div>
          <Label htmlFor="je-date" required>Date</Label>
          <DateInput
            id="je-date"
            autoFocus={!isReconciled}
            disabled={isReconciled}
            value={date}
            onChange={(e) => setDate(e.target.value)}
            onBlur={() => touch('date')}
            aria-required="true"
            {...fieldA11y('je', 'date', fieldErrors)}
          />
          <FieldError formId="je" name="date" errors={fieldErrors} />
        </div>
        <div>
          <Label htmlFor="je-ref">Reference (optional)</Label>
          <DocNumberInput
            id="je-ref"
            placeholder="e.g. JE-001"
            maxLength={100}
            value={reference}
            onChange={(e) => setReference(e.target.value)}
          />
        </div>
        <div className="col-span-2">
          <Label htmlFor="je-desc" required>Description</Label>
          <Input
            id="je-desc"
            placeholder="Memo / narration"
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            onBlur={() => touch('description')}
            aria-required="true"
            {...fieldA11y('je', 'description', fieldErrors)}
          />
          <FieldError formId="je" name="description" errors={fieldErrors} />
        </div>
        <label className="col-span-2 inline-flex items-center gap-2 text-sm text-navy/80">
          <input
            type="checkbox"
            checked={isAdjusting}
            onChange={(e) => setIsAdjusting(e.target.checked)}
            className="h-4 w-4 rounded border-slate-300"
          />
          Adjusting entry <Help term="adjusting-entry" side="bottom" />
          <span className="text-xs text-navy/50">(year-end or accountant adjustment)</span>
        </label>
      </div>

      {foreignCodes.length > 0 && (
        <div className="mb-4 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-navy/70" data-testid="je-fx">
          {entryCurrency ? (
            <div className="flex flex-wrap items-center gap-2">
              <Label htmlFor="je-rate" className="mb-0">Exchange rate</Label>
              <span>1 {entryCurrency} =</span>
              <Input
                id="je-rate"
                className="w-32 text-right"
                inputMode="decimal"
                placeholder={editing ? 'as saved' : (listRate(entryCurrency) ?? '')}
                value={exchangeRate}
                onChange={(e) => changeRate(e.target.value)}
              />
              <span>{homeCode ?? 'home currency'}</span>
            </div>
          ) : null}
          <p className="mt-1">
            {entryCurrency
              ? `Lines on an account kept in ${entryCurrency} also record the amount in ${entryCurrency}. Type it on the line, or leave it blank to convert at this rate (blank rate: ${
                  editing ? 'the rate the entry was saved at' : 'the currency list’s rate'
                }).`
              : `This entry uses accounts kept in ${foreignCodes.join(' and ')}. Type each of those lines’ amount in its own currency, or leave it blank to convert at the currency list’s rate.`}
          </p>
        </div>
      )}

      <p className="mb-4 flex items-start gap-1.5 rounded-lg bg-electric/5 px-3 py-2 text-xs text-navy/70">
        <span>
          Each line moves money into or out of an account. Put the amount in <strong>Debit</strong> or{' '}
          <strong>Credit</strong> &mdash; the totals must match before you can save.
        </span>
        <Help term="debit-credit" side="bottom" />
      </p>

      {/* Line items */}
      <div className="mb-3">
        <div className={`grid ${gridCols} gap-2 mb-1 px-1`}>
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Account</span>
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide inline-flex items-center gap-1">
            Name <Help term="name-on-journal-line" side="bottom" />
          </span>
          {/* Class fields are hidden while "Use class tracking" is off (QB); a saved class still shows. */}
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide inline-flex items-center gap-1">
            {prefs.company.classTrackingEnabled && (
              <>
                Class <Help term="class" side="bottom" />
              </>
            )}
          </span>
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide">Memo</span>
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide text-right">Debit</span>
          <span className="text-xs font-semibold text-navy/50 uppercase tracking-wide text-right">Credit</span>
          <span />
        </div>

        <div className="flex flex-col gap-2" onKeyDown={grid.onKeyDown}>
          {lines.map((line, idx) => {
            const lineLocked = Boolean(line.sourceLineId && reconciledLineIds.has(line.sourceLineId));
            return (
              <div key={line.id} data-grid-row className={`grid ${gridCols} gap-2 items-center`}>
                <AccountSelect
                  aria-label={`Line ${idx + 1} account`}
                  placeholder="— Select account —"
                  disabled={lineLocked}
                  value={line.accountId}
                  onChange={(id) => updateLine(line.id, 'accountId', id)}
                  choices={accountChoices}
                  accounts={accounts}
                  onAccountCreated={(a) => onAccountCreated?.(a as unknown as Account)}
                />

                <TypeaheadSelect
                  aria-label={`Line ${idx + 1} name`}
                  aria-invalid={nameProblemIdx === idx || undefined}
                  disabled={lineLocked}
                  placeholder={
                    requiredNameKind(accountById.get(line.accountId)) === 'customer'
                      ? '— Pick customer —'
                      : requiredNameKind(accountById.get(line.accountId)) === 'vendor'
                        ? '— Pick vendor —'
                        : '— No name —'
                  }
                  value={line.name}
                  onChange={(id) => updateLine(line.id, 'name', id)}
                  choices={nameChoicesFor(requiredNameKind(accountById.get(line.accountId)), line.name)}
                />

                {prefs.company.classTrackingEnabled || line.classId ? (
                  <TypeaheadSelect
                    aria-label={`Line ${idx + 1} class`}
                    placeholder="— No class —"
                    disabled={lineLocked}
                    value={line.classId}
                    onChange={(id) => updateLine(line.id, 'classId', id)}
                    choices={classChoices}
                  />
                ) : (
                  <span />
                )}

                <Input
                  aria-label={`Line ${idx + 1} memo`}
                  placeholder="Line memo"
                  value={line.memo}
                  onChange={(e) => updateLine(line.id, 'memo', e.target.value)}
                />

                <AmountInput
                  aria-label={`Line ${idx + 1} debit`}
                  aria-invalid={bal.invalidLines.includes(idx + 1) || undefined}
                  placeholder="0.00"
                  disabled={lineLocked}
                  value={line.debit}
                  onChange={(e) => updateLine(line.id, 'debit', e.target.value)}
                  className="text-right"
                />

                <AmountInput
                  aria-label={`Line ${idx + 1} credit`}
                  aria-invalid={bal.invalidLines.includes(idx + 1) || undefined}
                  placeholder="0.00"
                  disabled={lineLocked}
                  value={line.credit}
                  onChange={(e) => updateLine(line.id, 'credit', e.target.value)}
                  className="text-right"
                />

                <button
                  type="button"
                  onClick={() => removeLine(line.id)}
                  disabled={lines.length <= 2 || lineLocked}
                  className="text-red-400 hover:text-red-600 disabled:opacity-20 transition-colors"
                  title={lineLocked ? 'Reconciled line cannot be removed' : 'Remove line'}
                  aria-label={`Remove line ${idx + 1}`}
                >
                  <MinusCircle className="h-5 w-5" />
                </button>

                {foreignOf(line.accountId) && (
                  <div className="col-span-full flex items-center justify-end gap-2 pr-9 text-xs text-navy/60">
                    <label htmlFor={`je-fx-${line.id}`}>Amount in {foreignOf(line.accountId)}</label>
                    <AmountInput
                      id={`je-fx-${line.id}`}
                      aria-label={`Line ${idx + 1} amount in ${foreignOf(line.accountId)}`}
                      aria-invalid={fxProblemIdx === idx || undefined}
                      disabled={lineLocked}
                      placeholder={convertedHint(line, foreignOf(line.accountId)!)}
                      value={line.foreignAmount}
                      onChange={(e) => updateLine(line.id, 'foreignAmount', e.target.value)}
                      className="w-40 text-right"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={addLine}
          className="mt-3 flex items-center gap-1.5 text-electric text-sm font-medium hover:text-electric/80 transition-colors"
        >
          <PlusCircle className="h-4 w-4" /> Add line
        </button>
      </div>

      {/* Real-time pre-save guardrails */}
      <EntryGuardrailsBanner
        className="mb-3"
        warnings={guardrails.warnings}
        onDismiss={guardrails.dismiss}
        onInspectEntry={(id) => setInspectEntryId(id)}
        onSwitchAccount={(accountId, accountLabel) => {
          const debitIdx = lines.findIndex(
            (row) => row.accountId && row.accountId !== accountId && Number(row.debit) > 0,
          );
          const targetIdx =
            debitIdx >= 0
              ? debitIdx
              : lines.findIndex((row) => row.accountId && row.accountId !== accountId);
          if (targetIdx < 0) return;
          setLines((prev) => prev.map((row, i) => (i === targetIdx ? { ...row, accountId } : row)));
          toast(`Switched account to ${accountLabel}.`, 'info');
        }}
      />

      {/* Totals + balance indicator */}
      <div className="border-t border-slate-100 pt-4 mt-2">
        <div className={`grid ${gridCols} gap-2 items-center`}>
          <span className="text-sm font-bold text-navy text-right">Totals</span>
          <span />
          <span />
          <span />
          <span className="text-sm font-bold text-navy text-right tabular-nums">
            {formatCurrency(bal.totalDebits)}
          </span>
          <span className="text-sm font-bold text-navy text-right tabular-nums">
            {formatCurrency(bal.totalCredits)}
          </span>
          <span />
        </div>
        {/* Live difference indicator, announced politely as amounts change. */}
        <div className="mt-3 flex flex-col items-end gap-1" aria-live="polite">
          {bal.balanced ? (
            <span className="flex items-center gap-1 text-emerald text-sm font-semibold">
              <CheckCircle2 className="h-4 w-4" aria-hidden="true" /> Balanced &mdash; debits equal credits
            </span>
          ) : (
            <span
              className={`flex items-center gap-1 text-sm font-semibold ${
                diffIsZero ? 'text-navy/50' : 'text-red-500'
              }`}
            >
              <XCircle className="h-4 w-4" aria-hidden="true" />
              Difference: <span className="tabular-nums">{formatCurrency(bal.difference)}</span>
            </span>
          )}
          {blocker && (
            <p id="je-save-blocker" className="text-xs text-navy/60 text-right max-w-md">
              {blocker}
            </p>
          )}
          {blocker === bal.blocker && formBalanceFixes.length > 0 && (
            <div className="flex flex-wrap justify-end gap-2" role="group" aria-label="Ways to balance this entry">
              {formBalanceFixes.map((fix) => (
                <Button key={fix.id} type="button" size="sm" variant="secondary" onClick={() => applyFormBalanceFix(fix)}>
                  Fix: {fix.label}
                </Button>
              ))}
            </div>
          )}
        </div>
      </div>
      {open && <AttachmentPanel className="mt-4" entityType="journal_entry" entityId={editEntry?.id} />}
      <EntryDetailModal entryId={inspectEntryId} back="/journal" onClose={() => setInspectEntryId(null)} />
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Reverse modal — one-click reversing entry (QB "Reverse" button)
// ---------------------------------------------------------------------------

interface ReverseModalProps {
  entry: JournalEntry | null;
  onClose: () => void;
  onReversed: () => void;
}

function ReverseModal({ entry, onClose, onReversed }: ReverseModalProps) {
  const [asOfDate, setAsOfDate] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (entry) {
      setAsOfDate(firstOfNextMonthISO(entry.date));
      setLoading(false);
    }
  }, [entry]);

  const handleReverse = async () => {
    if (!entry || !asOfDate) return;
    setLoading(true);
    try {
      const data = await api.post<{ entry: JournalEntry }>(
        `/api/journal-entries/${entry.id}/reverse`,
        { asOfDate },
      );
      toast(`Reversing entry #${data.entry.entryNumber} posted`, 'success');
      onReversed();
      onClose();
    } catch (err: unknown) {
      toastError(err, 'Failed to reverse entry.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open={!!entry}
      onClose={onClose}
      showReturnLink={false}
      title="Reverse Journal Entry"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={loading}>
            Cancel
          </Button>
          <Button onClick={handleReverse} disabled={!asOfDate} loading={loading}>
            Post Reversing Entry
          </Button>
        </>
      }
    >
      <p className="text-navy/80 text-sm mb-4">
        Post the opposite of <span className="font-semibold">#{entry?.entryNumber}</span> — &ldquo;
        {entry?.description}&rdquo; (debits and credits swapped). The original entry stays posted;
        the reversal is referenced <span className="font-mono text-xs">REV of #{entry?.entryNumber}</span>.
      </p>
      <div>
        <Label htmlFor="rev-date">Reversal date</Label>
        <DateInput
          id="rev-date"
          value={asOfDate}
          onChange={(e) => setAsOfDate(e.target.value)}
        />
        <p className="text-xs text-navy/40 mt-1">Defaults to the 1st of the next month.</p>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

/** Entries the list loads at a time ("Show older entries" adds as many again). */
const JOURNAL_PAGE = 100;
/** The most the server gives in one answer (app/api/journal-entries/route.ts). */
const JOURNAL_MAX_PER_REQUEST = 500;

function JournalPageContent() {
  const router = useRouter();
  const [entries, setEntries] = useState<JournalEntry[]>([]);
  // The list used to stop at the newest 100 entries with no way to reach an older one, so an
  // older entry could not be opened, voided or reversed from here. Now: From / To dates, and
  // "Show older entries" while there are more.
  const [range, setRange] = useState({ from: '', to: '' });
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  /** How many entries the list shows; a reload (after a save, a void) keeps that many. */
  const shown = useRef(JOURNAL_PAGE);
  const rangeRef = useRef(range);
  /** Only the latest load fills the list (a slow answer for an earlier date range is dropped). */
  const loadSeq = useRef(0);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [currencies, setCurrencies] = useState<CurrencyOption[]>([]);
  const [classes, setClasses] = useState<ClassOption[]>([]);
  const [names, setNames] = useState<NameOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editTarget, setEditTarget] = useState<EntryDetail | null>(null);
  /** Remounts the form: Revert / Clear, and moving to another entry (Previous / Next). */
  const [formKey, setFormKey] = useState(0);
  const [voidTarget, setVoidTarget] = useState<JournalEntry | null>(null);
  const [voiding, setVoiding] = useState(false);
  const [reverseTarget, setReverseTarget] = useState<JournalEntry | null>(null);
  const [detailId, setDetailId] = useState<string | null>(null);

  const fetchEntries = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const { from, to } = rangeRef.current;
      const want = shown.current;
      const rows: JournalEntry[] = [];
      const seen = new Set<string>();
      let offset = 0;
      let more = true;
      while (more && offset < want) {
        const limit = Math.min(JOURNAL_MAX_PER_REQUEST, want - offset);
        const qs = new URLSearchParams({ limit: String(limit), offset: String(offset) });
        if (from) qs.set('from', from);
        if (to) qs.set('to', to);
        const data = await api.get<{ entries: JournalEntry[] }>(`/api/journal-entries?${qs.toString()}`);
        for (const e of data.entries) {
          if (seen.has(e.id)) continue;
          seen.add(e.id);
          rows.push(e);
        }
        offset += data.entries.length;
        // A full answer means there may be older entries still.
        more = data.entries.length === limit;
      }
      if (seq !== loadSeq.current) return;
      setEntries(rows);
      setHasMore(more);
    } catch (err: unknown) {
      if (seq === loadSeq.current) toastError(err, 'Failed to load journal entries.');
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  const changeRange = (next: { from: string; to: string }) => {
    setRange(next);
    rangeRef.current = next;
    shown.current = JOURNAL_PAGE;
    void fetchEntries();
  };

  const showOlder = async () => {
    shown.current += JOURNAL_PAGE;
    setLoadingMore(true);
    try {
      await fetchEntries();
    } finally {
      setLoadingMore(false);
    }
  };

  const fetchAccounts = useCallback(async () => {
    try {
      const data = await api.get<Account[]>('/api/accounts');
      setAccounts(data);
      // Multi-currency: the home code and list rates, only when an account is kept in a currency.
      if (data.some((a) => a.currency)) {
        setCurrencies(await api.get<CurrencyOption[]>('/api/currencies').catch(() => []));
      }
    } catch {
      // non-fatal — modal will show empty account list
    }
  }, []);

  const fetchClasses = useCallback(async () => {
    try {
      const data = await api.get<ClassOption[]>('/api/classes');
      setClasses(data);
    } catch {
      // non-fatal — class column will show no options
    }
  }, []);

  // Names for the QB "Name" column. Each list is optional (permissions may hide one).
  const fetchNames = useCallback(async () => {
    const [cust, vend, emp, other] = await Promise.all([
      api.get<Array<{ id: string; displayName: string }>>('/api/customers').catch(() => []),
      api.get<Array<{ id: string; displayName: string }>>('/api/vendors').catch(() => []),
      api.get<Array<{ id: string; firstName: string; lastName: string }>>('/api/employees').catch(() => []),
      // QB "Other Names" (payees that are not customers, vendors or employees).
      api
        .get<{ entries: OtherNameEntry[] }>('/api/lists/other-names?includeInactive=true')
        .then((d) => d.entries)
        .catch(() => []),
    ]);
    const list = (v: unknown) => (Array.isArray(v) ? v : []);
    setNames([
      ...list(cust).map((c) => ({ value: `customer:${c.id}`, label: c.displayName, kind: 'customer' as const })),
      ...list(vend).map((v) => ({ value: `vendor:${v.id}`, label: v.displayName, kind: 'vendor' as const })),
      ...list(emp).map((e) => ({
        value: `employee:${e.id}`,
        label: `${e.firstName} ${e.lastName}`.trim(),
        kind: 'employee' as const,
      })),
      ...list(other).map((o: OtherNameEntry) => ({
        value: `other:${o.id}`,
        label: otherNameLabel(o),
        kind: 'other' as const,
        inactive: o.isActive === false,
      })),
    ]);
  }, []);

  useEffect(() => {
    fetchEntries();
    fetchAccounts();
    fetchClasses();
    fetchNames();
  }, [fetchEntries, fetchAccounts, fetchClasses, fetchNames]);

  // Quick Actions navigate here with ?new=1 — open the create modal.
  useNewParam(() => {
    setEditTarget(null);
    setShowForm(true);
  });
  // Drill-downs (Inventory Center, reports, the transaction log) link here with ?focus=<entry id>:
  // show that entry's Transaction Journal (any entry, also one a document or adjustment posted).
  useFocusId(true, (id) => setDetailId(id));

  // Previous / Next walk the general journal entries made here (not ones a document posted).
  const manualEntries = entries.filter((e) => !e.sourceRef || e.sourceRef === 'manual');
  const nav = useAdjacentTransactions(manualEntries, editTarget?.id ?? null, (e) => e.date, (e) => e.entryNumber);
  const goTo = async (e: JournalEntry) => {
    await openEdit(e);
    setFormKey((k) => k + 1);
  };

  // QuickZoom from a report line (/reports/open → ?open=<id>): open that journal entry.
  useOpenParam((id) => void openEdit({ id } as JournalEntry), !loading);

  const openEdit = async (entry: JournalEntry) => {
    try {
      const data = await api.get<{ entry: EntryDetail }>(`/api/journal-entries/${entry.id}`);
      if (data.entry.sourceRef && data.entry.sourceRef !== 'manual') {
        router.push(sourceFormHref(data.entry.id, '/journal'));
        return;
      }
      setEditTarget(data.entry);
      setShowForm(true);
    } catch (err: unknown) {
      toastError(err, 'Failed to load entry.');
    }
  };

  const handleVoid = async () => {
    if (!voidTarget) return;
    setVoiding(true);
    try {
      await api.del(`/api/journal-entries/${voidTarget.id}`);
      toast('Entry voided', 'success');
      setVoidTarget(null);
      fetchEntries();
    } catch (err: unknown) {
      toastError(err, 'Failed to void entry.');
    } finally {
      setVoiding(false);
    }
  };

  // Entry dates are calendar days (UTC midnight from the API): lib/format.ts formatDate shows
  // the day they name ("Jun 9, 2026"), not the day before in US time zones.
  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Journal Entries"
        icon={NotebookPen}
        action={
          <Button
            onClick={() => {
              setEditTarget(null);
              setShowForm(true);
            }}
          >
            <Plus className="h-4 w-4" /> New Journal Entry
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-end gap-3" data-journal-dates="" data-filter-form="">
        <div>
          <Label htmlFor="journal-from">From</Label>
          <DateInput
            id="journal-from"
            value={range.from}
            onChange={(e) => changeRange({ ...range, from: e.target.value })}
          />
        </div>
        <div>
          <Label htmlFor="journal-to">To</Label>
          <DateInput
            id="journal-to"
            value={range.to}
            onChange={(e) => changeRange({ ...range, to: e.target.value })}
          />
        </div>
        {(range.from || range.to) && (
          <Button variant="secondary" onClick={() => changeRange({ from: '', to: '' })}>
            All Dates
          </Button>
        )}
      </div>

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="p-12 flex justify-center text-electric">
            <Spinner className="h-6 w-6" />
          </div>
        ) : entries.length === 0 && (range.from || range.to) ? (
          <EmptyState
            icon={NotebookPen}
            title="No journal entries in these dates"
            message="Change the From and To dates, or choose All Dates."
          />
        ) : entries.length === 0 ? (
          <EmptyState
            icon={NotebookPen}
            title="No journal entries yet"
            message="Journal entries are for adjustments and corrections. For everyday work, use Create Invoices, Enter Bills or Write Checks; they make the entries for you."
            action={
              <Button
                onClick={() => {
                  setEditTarget(null);
                  setShowForm(true);
                }}
              >
                <Plus className="h-4 w-4" /> New Journal Entry
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>#</Th>
                <Th>Date</Th>
                <Th>Description</Th>
                <Th>Reference</Th>
                <Th>Status</Th>
                <Th className="text-right">Actions</Th>
              </tr>
            </thead>
            <tbody>
              {entries.map((entry) => (
                <Tr
                  key={entry.id}
                  onClick={() => setDetailId(entry.id)}
                  onDoubleClick={() => {
                    if (entry.status === 'posted') {
                      setDetailId(null);
                      void openEdit(entry);
                    }
                  }}
                  className="cursor-pointer"
                  title="Click for entry detail, double-click to edit"
                  data-row-open=""
                  data-journal-entry={entry.id}
                >
                  <Td className="font-mono text-xs text-navy/60">{entry.entryNumber}</Td>
                  <Td className="whitespace-nowrap">{formatDate(entry.date)}</Td>
                  <Td className="max-w-xs truncate" title={entry.description}>
                    {entry.description}
                    {entry.isAdjusting && (
                      <Badge tone="info" className="ml-2">
                        Adjusting
                      </Badge>
                    )}
                  </Td>
                  <Td className="text-navy/50 text-xs">{entry.reference ?? '—'}</Td>
                  <Td>
                    <Badge tone={statusTone(entry.status)}>
                      {entry.status === 'void'
                        ? 'Voided'
                        : entry.status.charAt(0).toUpperCase() + entry.status.slice(1)}
                    </Badge>
                  </Td>
                  <Td className="text-right">
                    {entry.status === 'posted' && (
                      <span className="inline-flex items-center gap-3">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            openEdit(entry);
                          }}
                          className="inline-flex items-center gap-1 text-xs text-electric hover:text-electric/80 font-medium transition-colors"
                          title="Edit this entry"
                        >
                          <Pencil className="h-3.5 w-3.5" />
                          Edit
                        </button>
                        {/* Document-posted entries are reversed / voided through their document. */}
                        {isJournalScreenEntry(entry.sourceRef, 'reverse') && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setReverseTarget(entry);
                          }}
                          className="inline-flex items-center gap-1 text-xs text-gold hover:text-gold/80 font-semibold transition-colors"
                          title="Post a reversing entry (debits/credits swapped)"
                        >
                          <Undo2 className="h-3.5 w-3.5" />
                          Reverse
                        </button>
                        )}
                        {isJournalScreenEntry(entry.sourceRef, 'void') && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setVoidTarget(entry);
                          }}
                          className="inline-flex items-center gap-1 text-xs text-red-500 hover:text-red-700 font-medium transition-colors"
                          title="Void this entry"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Void
                        </button>
                        )}
                      </span>
                    )}
                    {entry.status === 'void' && (
                      <span className="text-xs text-navy/30 italic">Voided</span>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
        {!loading && entries.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-navy/10 px-4 py-3 text-sm text-navy/60">
            <span data-journal-count="">
              {hasMore
                ? `Showing the newest ${entries.length} entries${range.from || range.to ? ' in these dates' : ''}.`
                : `${entries.length} ${entries.length === 1 ? 'entry' : 'entries'}${range.from || range.to ? ' in these dates' : ''}.`}
            </span>
            {hasMore && (
              <Button variant="secondary" size="sm" loading={loadingMore} onClick={showOlder}>
                Show older entries
              </Button>
            )}
          </div>
        )}
      </Card>

      <EntryFormModal
        key={formKey}
        open={showForm}
        nav={
          <TransactionNav
            sourceRef={null}
            journalEntryId={editTarget?.id ?? null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editTarget?.id ?? 'new'}`}
          />
        }
        onClose={() => {
          setShowForm(false);
          setEditTarget(null);
        }}
        onSaved={fetchEntries}
        accounts={accounts}
        currencies={currencies}
        onAccountCreated={(a) => setAccounts((prev) => [...prev, a])}
        classes={classes}
        names={names}
        editEntry={editTarget}
      />

      <ConfirmDialog
        open={!!voidTarget}
        title="Void Journal Entry"
        message={
          <>
            Are you sure you want to void{' '}
            <span className="font-semibold">#{voidTarget?.entryNumber}</span> — &ldquo;
            {voidTarget?.description}&rdquo;? This will reverse all balance impacts and cannot be
            undone.
          </>
        }
        confirmLabel="Void Entry"
        tone="danger"
        loading={voiding}
        onConfirm={handleVoid}
        onClose={() => setVoidTarget(null)}
      />

      <ReverseModal
        entry={reverseTarget}
        onClose={() => setReverseTarget(null)}
        onReversed={fetchEntries}
      />

      <EntryDetailModal entryId={detailId} back="/journal" onClose={() => setDetailId(null)} />
    </main>
  );
}

export default function JournalPage() {
  return (
    <Suspense fallback={null}>
      <JournalPageContent />
    </Suspense>
  );
}
