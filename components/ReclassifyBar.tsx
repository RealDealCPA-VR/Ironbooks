'use client';
/**
 * Reusable sticky bulk-reclassification action bar.
 *
 * Used by:
 *  - /accountant/reclassify (two-pane Batch Reclassify workspace)
 *  - General Ledger & Transaction Detail reports (Wave 2B)
 *  - Account Registers & Find Transactions (Wave 2B)
 *
 * Enforces every accounting invariant:
 *  - excludes control accounts (bank, A/R, A/P, card, inventory, sales tax, payroll) from targets;
 *  - uses searchable <AccountSelect> with inline Quick-Add;
 *  - shows live Debit / Credit / Net balance impact before confirming;
 *  - defaults to `mode: 'skip_ineligible'` so locked/item/reconciled rows are cleanly skipped and
 *    reported with exact Entry # instead of aborting the whole batch;
 *  - automatically arms 30-second UndoToast (Ctrl+Z) through lib/undoClient.ts;
 *  - offers 1-click "Retry closed-period rows with password" when any skipped lines hit closing date.
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowRight, CheckCircle2, Lock, X } from 'lucide-react';
import { Button, ConfirmDialog, Label, Select, toast, toastError } from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import { api } from '@/lib/client';
import { Money, formatCurrency } from '@/lib/money';
import { usePreferences } from '@/lib/usePreferences';
import { recordPayeeCoding } from '@/lib/ruleSuggestion';
import type { Account } from '@/components/accounts/AccountForm';

export interface ReclassifyBarAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string;
  isActive?: boolean;
}

export interface ReclassifyBarClass {
  id: string;
  name: string;
  isActive?: boolean;
}

export interface ReclassifyBarLine {
  lineId: string;
  accountId?: string;
  debit?: string | null;
  credit?: string | null;
  canAccount?: boolean;
  canClass?: boolean;
  /** Optional payee / vendor / customer name used to suggest a reusable bank rule. */
  payee?: string | null;
  /** Alias matching ReclassifyLineRow.name from /api/accountant/reclassify. */
  name?: string | null;
}

export interface ReclassifyBarSkipped {
  lineId: string;
  entryId: string;
  entryNumber: number;
  reason: string;
  code: string;
}

export interface ReclassifyBarResult {
  batchId: string | null;
  linesChanged: number;
  entriesChanged: number;
  documentsUpdated: number;
  skipped: ReclassifyBarSkipped[];
  impact: { debit: string; credit: string; net: string };
}

export interface ReclassifyBarProps {
  /** Currently selected lines (at least lineId + optional debit/credit/eligibility). */
  selectedLines: ReclassifyBarLine[];
  /** All company accounts (for AccountSelect + Quick-Add parent choices). */
  accounts: ReclassifyBarAccount[];
  /** Control account IDs that must NEVER be offered as target accounts. */
  controlAccountIds?: ReadonlySet<string> | readonly string[];
  /** Optional single source account ID to exclude from target choices (prevents same-account no-op). */
  sourceAccountId?: string | null;
  /** Optional label of the source account (shown in impact preview: "From X -> To Y"). */
  sourceAccountLabel?: string | null;
  /** True when the current view is a control account (disables target account picker, still allows class-only!). */
  isControlSource?: boolean;
  /** Active company classes. */
  classes: ReclassifyBarClass[];
  /** Force showing class selector even if class tracking is off (e.g. selected lines carry classes that can be cleared). */
  showClassOverride?: boolean;
  /** Called when a new account is created inline via AccountSelect. */
  onAccountCreated?: (account: Account) => void;
  /** Called after a successful reclassification (even partial) so the host reloads data. */
  onSuccess: (result: ReclassifyBarResult) => void | Promise<void>;
  /** Called to clear selection. */
  onClearSelection: () => void;
  /** Optional callback to inspect a skipped entry by entryId. */
  onInspectEntry?: (entryId: string) => void;
  /** Optional wrapper classes (defaults to sticky bottom bar). */
  className?: string;
  /** Optional DOM id for the target account input (defaults to "reclass-bar-account"). */
  accountInputId?: string;
  /** Optional DOM id for the target class select (defaults to "reclass-bar-class"). */
  classSelectId?: string;
}

const acctLabel = (a: Pick<ReclassifyBarAccount, 'code' | 'name'>) => (a.code ? `${a.code} · ${a.name}` : a.name);

export function ReclassifyBar({
  selectedLines,
  accounts,
  controlAccountIds,
  sourceAccountId,
  sourceAccountLabel,
  isControlSource = false,
  classes,
  showClassOverride = false,
  onAccountCreated,
  onSuccess,
  onClearSelection,
  onInspectEntry,
  className,
  accountInputId = 'reclass-bar-account',
  classSelectId = 'reclass-bar-class',
}: ReclassifyBarProps) {
  const classOn = usePreferences().company.classTrackingEnabled;
  const showClass = classOn || showClassOverride;

  const [newAccountId, setNewAccountId] = useState('');
  const [classMode, setClassMode] = useState<'keep' | 'clear' | string>('keep');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [lastSkipped, setLastSkipped] = useState<ReclassifyBarSkipped[]>([]);
  const [lastAction, setLastAction] = useState<{ newAccountId?: string; newClassId?: string | null } | null>(null);

  // Reset destination pickers whenever the user switches to a different source account / control mode.
  useEffect(() => {
    setNewAccountId('');
    setClassMode('keep');
    setLastSkipped([]);
  }, [sourceAccountId, isControlSource]);

  const controlSet = useMemo(() => {
    if (!controlAccountIds) return new Set<string>();
    return controlAccountIds instanceof Set ? controlAccountIds : new Set(controlAccountIds);
  }, [controlAccountIds]);

  const targetAccounts = useMemo(
    () =>
      accounts.filter(
        (a) => a.isActive !== false && !controlSet.has(a.id) && (!sourceAccountId || a.id !== sourceAccountId),
      ),
    [accounts, controlSet, sourceAccountId],
  );

  const accountChoices = useMemo(
    () =>
      targetAccounts.map((a) => ({
        id: a.id,
        label: acctLabel(a),
        terms: [a.code, a.name].filter(Boolean),
      })),
    [targetAccounts],
  );

  const activeClasses = useMemo(() => classes.filter((c) => c.isActive !== false), [classes]);

  const totals = useMemo(() => {
    let debit = Money.zero();
    let credit = Money.zero();
    let preflightAccountBlocked = 0;
    let preflightClassBlocked = 0;
    for (const l of selectedLines) {
      if (l.debit) debit = debit.plus(Money.of(l.debit));
      if (l.credit) credit = credit.plus(Money.of(l.credit));
      if (l.canAccount === false) preflightAccountBlocked += 1;
      if (l.canClass === false) preflightClassBlocked += 1;
    }
    return {
      debit: debit.toFixed(2),
      credit: credit.toFixed(2),
      net: debit.minus(credit).toFixed(2),
      preflightAccountBlocked,
      preflightClassBlocked,
    };
  }, [selectedLines]);

  const effectiveNewAccountId = isControlSource ? '' : newAccountId;
  const canApply = selectedLines.length > 0 && (effectiveNewAccountId !== '' || classMode !== 'keep');
  const targetAccount = targetAccounts.find((a) => a.id === effectiveNewAccountId) ?? null;
  const targetClassLabel =
    classMode === 'keep'
      ? null
      : classMode === 'clear'
        ? 'No class'
        : activeClasses.find((c) => c.id === classMode)?.name ?? null;

  const expectedSkippedCount =
    (effectiveNewAccountId ? totals.preflightAccountBlocked : 0) +
    (!effectiveNewAccountId && classMode !== 'keep' ? totals.preflightClassBlocked : 0);

  async function execute(lineIds: string[], mode: 'skip_ineligible' | 'all', override?: { newAccountId?: string; newClassId?: string | null }) {
    setSaving(true);
    try {
      const body: Record<string, unknown> = { lineIds, mode };
      const acctId = override ? override.newAccountId : effectiveNewAccountId || undefined;
      const clsId = override
        ? override.newClassId
        : classMode === 'clear'
          ? null
          : classMode !== 'keep'
            ? classMode
            : undefined;
      if (acctId) body.newAccountId = acctId;
      if (clsId !== undefined) body.newClassId = clsId;

      setLastAction({ newAccountId: acctId, newClassId: clsId });
      const res = await api.post<ReclassifyBarResult>('/api/accountant/reclassify', body);

      setLastSkipped(res.skipped ?? []);
      setConfirmOpen(false);

      if (res.linesChanged > 0) {
        // "Turn This Fix Into a Rule" loop: record payee -> non-control account coding counts.
        if (acctId && !controlSet.has(acctId)) {
          const movedAcct = accounts.find((a) => a.id === acctId);
          if (movedAcct) {
            const skippedSet = new Set((res.skipped ?? []).map((s) => s.lineId));
            const sentSet = new Set(lineIds);
            const countsByPayee = new Map<string, { payee: string; count: number; debitCount: number; creditCount: number }>();
            for (const l of selectedLines) {
              if (!sentSet.has(l.lineId) || skippedSet.has(l.lineId)) continue;
              const rawPayee = (l.payee ?? l.name ?? '').trim();
              if (!rawPayee) continue;
              const key = rawPayee.toLowerCase();
              const cur = countsByPayee.get(key) ?? { payee: rawPayee, count: 0, debitCount: 0, creditCount: 0 };
              cur.count += 1;
              if (l.debit && Number(l.debit) > 0) cur.debitCount += 1;
              else if (l.credit && Number(l.credit) > 0) cur.creditCount += 1;
              countsByPayee.set(key, cur);
            }
            for (const group of countsByPayee.values()) {
              const direction =
                group.debitCount > 0 && group.creditCount === 0
                  ? 'out'
                  : group.creditCount > 0 && group.debitCount === 0
                    ? 'in'
                    : 'any';
              recordPayeeCoding({
                payee: group.payee,
                accountId: acctId,
                accountLabel: acctLabel(movedAcct),
                classId: typeof clsId === 'string' ? clsId : null,
                count: group.count,
                direction,
              });
            }
          }
        }

        const docs = res.documentsUpdated ?? 0;
        const skippedNote = res.skipped?.length ? ` (${res.skipped.length} skipped — see below)` : '';
        toast(
          `Reclassified ${res.linesChanged} line(s) in ${res.entriesChanged} transaction(s)` +
            (docs > 0 ? ` and updated ${docs} source form(s)` : '') +
            `${skippedNote}. Press Ctrl+Z to undo.`,
          res.skipped?.length ? 'info' : 'success',
        );
        setNewAccountId('');
        setClassMode('keep');
        await onSuccess(res);
      } else if (res.skipped?.length) {
        toast(`No lines were moved — ${res.skipped.length} line(s) were skipped. Review the reasons below.`, 'info');
      }
    } catch (err) {
      toastError(err, 'Could not reclassify the selected lines.');
    } finally {
      setSaving(false);
    }
  }

  const closedSkipped = useMemo(() => lastSkipped.filter((s) => s.code === 'PERIOD_CLOSED'), [lastSkipped]);

  if (selectedLines.length === 0 && lastSkipped.length === 0) return null;

  return (
    <div
      className={
        className ??
        'sticky bottom-3 z-30 mt-4 rounded-xl border border-electric/30 bg-white/95 p-4 shadow-xl backdrop-blur print-hidden'
      }
      data-reclassify-bar=""
    >
      {selectedLines.length > 0 && (
        <div className="flex flex-wrap items-end gap-3">
          {/* Live selection + balance impact summary */}
          <div className="min-w-[210px]">
            <div className="flex items-center gap-2 text-sm font-bold text-navy">
              <CheckCircle2 className="h-4 w-4 text-electric shrink-0" aria-hidden="true" />
              <span>
                {selectedLines.length} line{selectedLines.length === 1 ? '' : 's'} selected
              </span>
              <button
                type="button"
                onClick={onClearSelection}
                className="text-xs font-normal text-navy/50 hover:text-navy underline"
              >
                Clear
              </button>
            </div>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-xs tabular-nums text-navy/60">
              <span>Dr {formatCurrency(totals.debit)}</span>
              <span>Cr {formatCurrency(totals.credit)}</span>
              <span className="font-semibold text-navy/80">Net {formatCurrency(totals.net)}</span>
            </div>
            {expectedSkippedCount > 0 && (
              <div className="mt-1 flex items-center gap-1 text-xs text-amber-700">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {expectedSkippedCount} locked/ineligible line{expectedSkippedCount === 1 ? '' : 's'} will be skipped
                </span>
              </div>
            )}
          </div>

          {/* Target Account (searchable AccountSelect excluding control accounts) */}
          <div className="min-w-[260px] flex-1 max-w-sm">
            <Label htmlFor={accountInputId}>
              {isControlSource ? 'Change account to (control account — class only)' : 'Change account to'}
            </Label>
            {isControlSource ? (
              <div className="flex items-center gap-1.5 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-navy/60">
                <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                Control accounts cannot move accounts; change class below
              </div>
            ) : (
              <AccountSelect
                id={accountInputId}
                aria-label="Change account to"
                placeholder="Search target account…"
                value={newAccountId}
                onChange={setNewAccountId}
                choices={accountChoices}
                accounts={accounts}
                onAccountCreated={(a) => {
                  onAccountCreated?.(a);
                }}
              />
            )}
          </div>

          {/* Target Class */}
          {showClass && (
            <div className="min-w-[180px]">
              <Label htmlFor={classSelectId}>Change class to</Label>
              <Select
                id={classSelectId}
                value={classMode}
                onChange={(e) => setClassMode(e.target.value)}
              >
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

          {/* Action button */}
          <div className="flex items-center gap-2 ml-auto">
            <Button
              disabled={!canApply}
              loading={saving}
              onClick={() => setConfirmOpen(true)}
            >
              Reclassify {selectedLines.length} line{selectedLines.length === 1 ? '' : 's'}
            </Button>
          </div>
        </div>
      )}

      {/* Skipped lines report (from partial-success mode) */}
      {lastSkipped.length > 0 && (
        <div
          role="status"
          className={`${selectedLines.length > 0 ? 'mt-3 border-t border-slate-100 pt-3' : ''} rounded-lg bg-amber-50/80 border border-amber-200 p-3 text-xs text-amber-950`}
        >
          <div className="flex items-center justify-between gap-2 mb-1.5">
            <span className="font-semibold flex items-center gap-1.5">
              <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
              {lastSkipped.length} line{lastSkipped.length === 1 ? '' : 's'} skipped (nothing changed on these):
            </span>
            <div className="flex items-center gap-2">
              {closedSkipped.length > 0 && lastAction && (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={saving}
                  onClick={() =>
                    void execute(
                      closedSkipped.map((s) => s.lineId),
                      'all',
                      lastAction,
                    )
                  }
                >
                  <Lock className="h-3.5 w-3.5" /> Retry {closedSkipped.length} closed-period row(s) with password
                </Button>
              )}
              <button
                type="button"
                aria-label="Dismiss skipped notice"
                onClick={() => setLastSkipped([])}
                className="rounded p-0.5 text-amber-700 hover:bg-amber-100"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
          <ul className="max-h-36 overflow-y-auto space-y-1 pl-5 list-disc">
            {lastSkipped.map((s) => (
              <li key={s.lineId} className="leading-snug">
                <span className="font-semibold">Entry #{s.entryNumber}:</span> {s.reason}
                {onInspectEntry && (
                  <>
                    {' '}
                    <button
                      type="button"
                      onClick={() => onInspectEntry(s.entryId)}
                      className="text-electric underline font-medium"
                    >
                      Inspect
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title="Confirm reclassification"
        message={
          <div className="space-y-2 text-sm">
            <p>
              Reclassifying{' '}
              <span className="font-semibold text-navy">
                {selectedLines.length} line{selectedLines.length === 1 ? '' : 's'}
              </span>
              :
            </p>
            {targetAccount && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs">
                <span className="font-medium text-navy/70">{sourceAccountLabel || 'Selected account(s)'}</span>
                <ArrowRight className="h-3.5 w-3.5 text-electric shrink-0" aria-hidden="true" />
                <span className="font-semibold text-navy">{acctLabel(targetAccount)}</span>
              </div>
            )}
            {targetClassLabel && (
              <p className="text-xs text-navy/70">
                Class will be set to <span className="font-semibold text-navy">{targetClassLabel}</span>.
              </p>
            )}
            <div className="flex flex-wrap gap-4 rounded-lg bg-electric/5 px-3 py-2 text-xs tabular-nums text-navy">
              <span>
                Debits: <strong>{formatCurrency(totals.debit)}</strong>
              </span>
              <span>
                Credits: <strong>{formatCurrency(totals.credit)}</strong>
              </span>
              <span>
                Net moved: <strong>{formatCurrency(totals.net)}</strong>
              </span>
            </div>
            {expectedSkippedCount > 0 && (
              <p className="text-xs text-amber-800">
                {expectedSkippedCount} locked/ineligible line{expectedSkippedCount === 1 ? '' : 's'} (item lines, reconciled, or closed fiscal period) will be skipped and listed after saving.
              </p>
            )}
            <p className="text-xs text-navy/50">
              Amounts never change, so your books remain balanced. Original invoices, bills, checks, credits, and deposits are updated to match, and you can undo this batch in one click.
            </p>
          </div>
        }
        confirmLabel={`Reclassify ${selectedLines.length} line${selectedLines.length === 1 ? '' : 's'}`}
        loading={saving}
        onConfirm={() =>
          void execute(
            selectedLines.map((l) => l.lineId),
            'skip_ineligible',
          )
        }
        onClose={() => setConfirmOpen(false)}
      />
    </div>
  );
}

export default ReclassifyBar;
