'use client';

import { Suspense, useEffect, useRef, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import { ArrowLeftRight, BookOpen, Pencil, Plus, Trash2 } from 'lucide-react';
import {
  AmountInput,
  Button,
  Card,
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
  Badge,
  ConfirmDialog,
  PageHeader,
  toast, toastError,
} from '@/components/ui';
import { api } from '@/lib/client';
import { useOpenParam } from '@/lib/useOpenParam';
import { useFocusId, useNewParam } from '@/lib/useFocusParam';
import { registerReturnHref } from '@/lib/returnNav';
import { useReturnTarget } from '@/lib/useReturnTarget';
import SaveAndReturnButton from '@/components/SaveAndReturnButton';
import { ReconciledLockBanner } from '@/components/ReconciledLockBanner';
import { SaveAndNewButton } from '@/components/FormShortcuts';
import { TransactionNav, useAdjacentTransactions, useDiscardGuard } from '@/components/TransactionNav';
import AttachmentPanel from '@/components/AttachmentPanel';
// wave2 prefs: Memorize (Ctrl+M)
import MemorizeButton from '@/components/MemorizeButton';
import { formatCurrency } from '@/lib/money';
import { formatDate, todayISO } from '@/lib/dates';
import { transferAccounts } from './transferAccounts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  subtype?: string | null;
  isActive?: boolean;
  /** p1 fx: currency of a bank / card account (null = home). */
  currency?: string | null;
}

interface TransferReconciledInfo {
  isReconciled: true;
  reconciliationId: string;
  statementDate: string;
  bankAccountId: string;
  glAccountId: string;
  glAccountName: string;
  reconciledAmount: string;
  reconciledLines: Array<{ accountId: string; accountName: string }>;
}

interface Transfer {
  id: string;
  date: string;
  fromAccountId: string;
  toAccountId: string;
  amount: string;
  memo: string | null;
  postedEntryId: string | null;
  voidedAt?: string | null;
  createdAt: string;
  /** p1 fx: `amount` is in `currency` (FROM account; null = home); `toAmount` in `toCurrency`. */
  currency?: string | null;
  exchangeRate?: string | null;
  toCurrency?: string | null;
  toAmount?: string | null;
  homeAmount?: string | null;
  reconciled?: TransferReconciledInfo | null;
}

// ---------------------------------------------------------------------------
// New Transfer Modal
// ---------------------------------------------------------------------------

interface NewTransferModalProps {
  open: boolean;
  onClose: () => void;
  accounts: Account[];
  onCreated: () => void;
  /** When set, the modal edits this saved transfer (PATCH) instead of creating one. */
  editing?: Transfer | null;
  /** QB Previous / Next / Revert / Journal toolbar. */
  nav?: React.ReactNode;
}

function NewTransferModal({ open, onClose, accounts: allAccounts, onCreated, editing, nav = null }: NewTransferModalProps) {
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const returnAfterSaveRef = useRef(false);
  const discard = useDiscardGuard();
  const modalScope = () => document.querySelector<HTMLElement>('[role="dialog"][data-modal]');
  // Balance-sheet accounts only, never A/R, A/P, Undeposited Funds or Inventory (transferAccounts).
  const accounts = transferAccounts(allAccounts, [editing?.fromAccountId, editing?.toAccountId]);
  const [fromAccountId, setFromAccountId] = useState('');
  const [toAccountId, setToAccountId] = useState('');
  const [amount, setAmount] = useState('');
  const [date, setDate] = useState(() => todayISO());
  const [memo, setMemo] = useState('');
  const [saving, setSaving] = useState(false);
  // p1 fx: foreign-currency accounts.
  const [toAmount, setToAmount] = useState('');
  const [rate, setRate] = useState('');
  const [homeAmount, setHomeAmount] = useState('');
  const fromCur = accounts.find((a) => a.id === fromAccountId)?.currency || null;
  const toCur = accounts.find((a) => a.id === toAccountId)?.currency || null;
  const crossCurrency = !!fromAccountId && !!toAccountId && fromCur !== toCur;
  const sameForeign = !!fromCur && fromCur === toCur;
  const isReconciled = Boolean(editing?.reconciled?.isReconciled);
  const reconciledAcctIds = new Set((editing?.reconciled?.reconciledLines ?? []).map((l) => l.accountId));
  const fromLocked = isReconciled && reconciledAcctIds.has(editing?.fromAccountId ?? '');
  const toLocked = isReconciled && reconciledAcctIds.has(editing?.toAccountId ?? '');

  // Reset form when modal opens.
  useEffect(() => {
    if (open) {
      const qpFrom =
        !editing && typeof window !== 'undefined'
          ? new URLSearchParams(window.location.search).get('fromAccountId')
          : null;
      setFromAccountId(editing?.fromAccountId ?? (qpFrom && accounts.some((a) => a.id === qpFrom) ? qpFrom : ''));
      setToAccountId(editing?.toAccountId ?? '');
      setAmount(editing?.amount ?? '');
      setDate(editing ? editing.date.slice(0, 10) : todayISO());
      setMemo(editing?.memo ?? '');
      setToAmount(editing?.toCurrency !== editing?.currency ? (editing?.toAmount ?? '') : '');
      setRate('');
      setHomeAmount('');
    }
  }, [open, editing]);

  async function handleSubmit(returnAfter = false) {
    returnAfterSaveRef.current = returnAfter;
    if (!fromAccountId) { toast('Please select a From account.', 'danger'); return; }
    if (!toAccountId) { toast('Please select a To account.', 'danger'); return; }
    if (fromAccountId === toAccountId) { toast('From and To accounts must be different.', 'danger'); return; }
    // The amount fields take QuickMath and text, so anything that is not a number is refused here.
    if (!(Number(amount) > 0)) { toast('Amount must be greater than zero.', 'danger'); return; }
    if (crossCurrency && toAmount.trim() && !(Number(toAmount) > 0)) { toast('The amount received must be a number greater than zero.', 'danger'); return; }
    if ((crossCurrency || sameForeign) && homeAmount.trim() && !(Number(homeAmount) > 0)) { toast('The home-currency value must be a number greater than zero.', 'danger'); return; }
    if (!date) { toast('Please enter a date.', 'danger'); return; }

    setSaving(true);
    try {
      if (crossCurrency && !toAmount.trim() && !rate.trim()) {
        toast(`Enter the amount that arrived in ${toCur ?? 'home currency'} (or the exchange rate).`, 'danger');
        setSaving(false);
        return;
      }
      const body = {
        fromAccountId,
        toAccountId,
        amount,
        date,
        memo: memo || null,
        ...(crossCurrency && toAmount.trim() ? { toAmount: toAmount.trim() } : {}),
        ...((crossCurrency || sameForeign) && rate.trim() ? { exchangeRate: rate.trim() } : {}),
        ...((crossCurrency || sameForeign) && homeAmount.trim() ? { homeAmount: homeAmount.trim() } : {}),
      };
      if (editing) {
        // Date, amount, and reconciled accounts are already locked in the UI; memo & unreconciled
        // side edits save directly without a redundant confirm box.
        await api.patch(`/api/transfers/${editing.id}`, body);
        toast('Transfer updated.', 'success');
      } else {
        await api.post('/api/transfers', body);
        toast('Transfer recorded.', 'success');
      }
      onCreated();
      onClose();
      if (returnAfterSaveRef.current && returnTarget) {
        returnAfterSaveRef.current = false;
        router.push(returnTarget.href);
      }
    } catch (err: unknown) {
      toastError(err, 'Failed to create transfer.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={editing ? 'Edit Transfer' : 'New Transfer'}
      footer={
        <>
          <MemorizeButton
            docType="transfer"
            shortcut={open}
            defaultName={memo || undefined}
            getTemplate={() => {
              if (!fromAccountId || !toAccountId) return 'Pick both accounts before memorizing.';
              if (fromAccountId === toAccountId) return 'From and To accounts must be different.';
              if (!(Number(amount) > 0)) return 'Enter an amount before memorizing.';
              return { fromAccountId, toAccountId, amount, date, memo: memo || null };
            }}
          />
          {editing && !returnTarget && fromAccountId && (
            <Button
              variant="ghost"
              type="button"
              data-nav-ignore
              onClick={() =>
                discard.askFirst(modalScope(), () => {
                  onClose();
                  router.push(registerReturnHref(fromAccountId));
                })
              }
              title="Open the From account's register"
            >
              <BookOpen className="h-4 w-4" aria-hidden="true" /> View Register
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
          <SaveAndNewButton disabled={saving} />
          <Button data-shortcut="save-close" onClick={() => void handleSubmit(false)} loading={saving}>
            {editing ? 'Save Changes' : 'Record Transfer'}
          </Button>
          <SaveAndReturnButton target={returnTarget} onClick={() => void handleSubmit(true)} loading={saving} />
        </>
      }
    >
      <div className="space-y-4" data-qb-tab-order="">
        {nav}
        {isReconciled && editing?.reconciled && (
          <ReconciledLockBanner
            kindLabel="Reconciled transfer"
            info={editing.reconciled}
            lockedFields="Date, amount, and reconciled account(s)"
            allowedGuidance={
              <>
                You can still edit the memo
                {!fromLocked || !toLocked ? ' or change the unreconciled account' : ''}.
              </>
            }
          />
        )}
        {/* Date */}
        <div>
          <Label htmlFor="tr-date" required>Date</Label>
          <Input
            id="tr-date"
            type="date"
            autoFocus={!isReconciled}
            disabled={isReconciled}
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
        </div>

        {/* From / To accounts */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label htmlFor="tr-from" required>From Account</Label>
            <Select
              id="tr-from"
              disabled={fromLocked}
              value={fromAccountId}
              onChange={(e) => setFromAccountId(e.target.value)}
            >
              <option value="">Select account…</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="tr-to" required>To Account</Label>
            <Select
              id="tr-to"
              disabled={toLocked}
              value={toAccountId}
              onChange={(e) => setToAccountId(e.target.value)}
            >
              <option value="">Select account…</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.code} — {a.name}
                </option>
              ))}
            </Select>
          </div>
        </div>

        {/* Amount */}
        <div>
          <Label htmlFor="tr-amount" required>Amount{fromCur ? ` (${fromCur})` : crossCurrency ? ' (home currency)' : ''}</Label>
          <AmountInput
            id="tr-amount"
            placeholder="0.00"
            disabled={isReconciled}
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </div>

        {/* p1 fx: transfers between currencies */}
        {crossCurrency && (
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="tr-to-amount" required>Amount received ({toCur ?? 'home currency'})</Label>
              <AmountInput id="tr-to-amount" value={toAmount} onChange={(e) => setToAmount(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="tr-rate">or rate (1 {fromCur ?? 'home'} = ? {toCur ?? 'home'})</Label>
              <Input id="tr-rate" type="number" min="0.00000001" step="0.00000001" value={rate} onChange={(e) => setRate(e.target.value)} />
            </div>
          </div>
        )}
        {sameForeign && (
          <div>
            <Label htmlFor="tr-rate2">Exchange rate (1 {fromCur} = ? home; blank = Currencies list)</Label>
            <Input id="tr-rate2" type="number" min="0.00000001" step="0.00000001" value={rate} onChange={(e) => setRate(e.target.value)} />
          </div>
        )}
        {(crossCurrency || sameForeign) && (
          <div>
            <Label htmlFor="tr-home">Home-currency value (optional)</Label>
            <AmountInput id="tr-home" placeholder="Calculated for you" value={homeAmount} onChange={(e) => setHomeAmount(e.target.value)} />
            <p className="text-xs text-navy/40 mt-1">Both accounts record this home value; leave blank to calculate it from the amounts.</p>
          </div>
        )}

        {/* Memo */}
        <div>
          <Label htmlFor="tr-memo">Memo</Label>
          <Input
            id="tr-memo"
            placeholder="Optional note…"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
          />
        </div>
        <AttachmentPanel className="mt-4" entityType="transfer" entityId={editing?.id} />
      </div>
      {discard.dialog}
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

function TransfersPageContent() {
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [showNew, setShowNew] = useState(false);
  const [editing, setEditing] = useState<Transfer | null>(null);
  const [loadingEditId, setLoadingEditId] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);
  const [pendingVoid, setPendingVoid] = useState<Transfer | null>(null);
  const [voiding, setVoiding] = useState(false);

  const activeTransfers = transfers.filter((t) => !t.voidedAt);
  const nav = useAdjacentTransactions(activeTransfers, editing?.id ?? null, (t) => t.date);

  async function openEditById(id: string) {
    setLoadingEditId(id);
    try {
      const tr = await api.get<Transfer>(`/api/transfers/${id}`);
      if (tr.voidedAt) {
        toast('This transfer is void.', 'info');
        return;
      }
      setEditing(tr);
      setShowNew(true);
    } catch (err: unknown) {
      toastError(err, 'Failed to load the transfer.');
    } finally {
      setLoadingEditId(null);
    }
  }

  async function goTo(tr: Transfer) {
    await openEditById(tr.id);
    setFormKey((k) => k + 1);
  }

  // QuickZoom / deep-links: ?open=<id>, ?focus=<id>, ?new=1
  useOpenParam((id) => void openEditById(id), !loading);
  useFocusId(true, (id) => void openEditById(id));
  useNewParam(() => {
    setEditing(null);
    setShowNew(true);
  });

  async function handleVoid(tr: Transfer) {
    setVoiding(true);
    try {
      await api.del(`/api/transfers/${tr.id}`);
      toast('Transfer voided.', 'success');
      setPendingVoid(null);
      await fetchData();
    } catch (err: unknown) {
      toastError(err, 'Failed to void transfer.');
    } finally {
      setVoiding(false);
    }
  }

  // Build id -> display name map for rendering.
  const accountMap = Object.fromEntries(
    accounts.map((a) => [a.id, `${a.code} — ${a.name}`]),
  );

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const [trList, acctList] = await Promise.all([
        api.get<Transfer[]>('/api/transfers'),
        api.get<Account[]>('/api/accounts'),
      ]);
      setTransfers(trList);
      setAccounts(acctList);
    } catch (err: unknown) {
      toastError(err, 'Failed to load transfers.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Transfers"
        icon={ArrowLeftRight}
        action={
          <Button onClick={() => { setEditing(null); setShowNew(true); }}>
            <Plus className="h-4 w-4" /> New Transfer
          </Button>
        }
      />

      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="py-20 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : transfers.length === 0 ? (
          <EmptyState
            icon={ArrowLeftRight}
            title="No transfers yet"
            message="Moved money between your own accounts (for example, checking to savings)? Record it here. It is not income or an expense."
            action={
              <Button onClick={() => setShowNew(true)}>
                <Plus className="h-4 w-4" /> New Transfer
              </Button>
            }
          />
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Date</Th>
                <Th>From</Th>
                <Th>To</Th>
                <Th numeric>Amount</Th>
                <Th>Memo</Th>
                <Th className="text-right">Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {transfers.map((tr) => (
                <Tr
                  key={tr.id}
                  data-journal-entry={tr.postedEntryId ?? undefined}
                  data-source-ref={`transfer:${tr.id}`}
                  data-row-open={!tr.voidedAt ? '' : undefined}
                  className={!tr.voidedAt ? 'cursor-pointer' : undefined}
                  onDoubleClick={() => {
                    if (!tr.voidedAt) void openEditById(tr.id);
                  }}
                >
                  <Td className="text-navy/70">{formatDate(tr.date)}</Td>
                  <Td className="text-navy/80">
                    {accountMap[tr.fromAccountId] ?? tr.fromAccountId}
                  </Td>
                  <Td className="text-navy/80">
                    {accountMap[tr.toAccountId] ?? tr.toAccountId}
                  </Td>
                  <Td numeric className="font-semibold text-navy">
                    {formatCurrency(tr.amount, tr.currency ?? undefined)}
                    {tr.toCurrency !== tr.currency && tr.toAmount && (
                      <span className="block text-xs font-normal text-navy/50">
                        → {formatCurrency(tr.toAmount, tr.toCurrency ?? undefined)}
                      </span>
                    )}
                  </Td>
                  <Td className="text-navy/50 text-sm">{tr.memo ?? '—'}</Td>
                  <Td className="text-right whitespace-nowrap">
                    {tr.voidedAt ? (
                      <Badge tone="danger">Void</Badge>
                    ) : (
                      <>
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={loadingEditId === tr.id}
                          onClick={() => void openEditById(tr.id)}
                        >
                          <Pencil className="h-4 w-4" /> Edit
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          className="text-red-500 hover:text-red-700 hover:bg-red-50"
                          onClick={() => setPendingVoid(tr)}
                        >
                          <Trash2 className="h-4 w-4" /> Void
                        </Button>
                      </>
                    )}
                  </Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      {/* Summary footer */}
      {transfers.length > 0 && !loading && (
        <div className="mt-4 flex gap-6 text-sm text-navy/50">
          <span>
            {transfers.length} transfer{transfers.length !== 1 ? 's' : ''}
          </span>
          <span>
            Total moved:{' '}
            <span className="font-semibold text-navy/70">
              {formatCurrency(
                transfers
                  .filter((t) => !t.voidedAt)
                  .reduce((s, t) => s + Number(t.homeAmount ?? t.amount), 0)
                  .toFixed(2),
              )}
            </span>
          </span>
        </div>
      )}

      <NewTransferModal
        key={formKey}
        open={showNew}
        nav={
          <TransactionNav
            sourceRef={editing ? `transfer:${editing.id}` : null}
            journalEntryId={editing?.postedEntryId ?? null}
            onPrevious={nav.prev ? () => void goTo(nav.prev!) : null}
            onNext={nav.next ? () => void goTo(nav.next!) : null}
            onRevert={() => setFormKey((k) => k + 1)}
            loadKey={`${formKey}:${editing?.id ?? 'new'}`}
          />
        }
        onClose={() => { setShowNew(false); setEditing(null); }}
        accounts={accounts}
        onCreated={fetchData}
        editing={editing}
      />

      <ConfirmDialog
        open={!!pendingVoid}
        title="Void transfer?"
        message={`Void this ${formatCurrency(pendingVoid?.amount ?? '0')} transfer? Both account balances go back to how they were before it.`}
        confirmLabel="Void"
        tone="danger"
        loading={voiding}
        onConfirm={() => pendingVoid && handleVoid(pendingVoid)}
        onClose={() => setPendingVoid(null)}
      />
    </main>
  );
}

export default function TransfersPage() {
  return (
    <Suspense fallback={null}>
      <TransfersPageContent />
    </Suspense>
  );
}
