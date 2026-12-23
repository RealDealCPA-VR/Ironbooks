'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import { ArchiveRestore, Search, Trash2 } from 'lucide-react';
import {
  Badge, Button, Card, ConfirmDialog, EmptyState, Input, Label, PageHeader, Select, Table, Td, Th, Tr, toast, toastError,
} from '@/components/ui';
import EntryDetailModal from '@/components/EntryDetailModal';
import { api } from '@/lib/client';
import { BackToCenter, money, monthsAgo, today } from '../_shared';

interface Txn {
  key: string;
  typeLabel: string;
  entryNumber: number | null;
  date: string;
  description: string;
  amount: string;
  status: 'posted' | 'draft' | 'open' | 'void' | 'closed';
  canDelete?: boolean;
  version?: string | null;
}
interface DeletedTxn {
  id: string;
  typeLabel: string;
  label: string;
  date: string;
  amount: string;
  deletedAt: string;
}
interface VoidResult {
  key: string;
  ok: boolean;
  action: 'void' | 'delete';
  error?: string;
}

const TYPES: Array<[string, string]> = [
  ['', 'All types'],
  ['invoice', 'Invoices'],
  ['sales_receipt', 'Sales receipts'],
  ['credit_memo', 'Credit memos'],
  ['payment', 'Customer payments'],
  ['bill', 'Bills'],
  ['bill_payment', 'Bill payments'],
  ['check', 'Checks / expenses'],
  ['deposit', 'Deposits'],
  ['vendor_credit', 'Bill credits'],
  ['paycheck', 'Paychecks'],
  ['journal', 'Journal entries'],
  ['transfer', 'Transfers'],
  ['item_receipt', 'Item receipts'],
  ['inventory_adjustment', 'Inventory adjustments'],
  ['expense_report', 'Expense reports'],
  ['estimate', 'Estimates'],
  ['sales_order', 'Sales orders'],
  ['purchase_order', 'Purchase orders'],
];

export default function BatchVoidPage() {
  const [from, setFrom] = useState(monthsAgo(1));
  const [to, setTo] = useState(today());
  const [type, setType] = useState('');
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState<Txn[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastIdxRef = useRef<number | null>(null);
  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);
  const [results, setResults] = useState<Map<string, VoidResult>>(new Map());
  const [loading, setLoading] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  /** QB Batch Delete/Void: void everything selected, or delete the ones QuickBooks lets you delete. */
  const [action, setAction] = useState<'void' | 'delete'>('void');
  const [deleted, setDeleted] = useState<DeletedTxn[]>([]);
  const [restoreSel, setRestoreSel] = useState<Set<string>>(new Set());
  const [restoring, setRestoring] = useState(false);

  async function loadDeleted() {
    try {
      const res = await api.get<{ deleted: DeletedTxn[] }>('/api/accountant/batch-void?view=deleted');
      setDeleted(res.deleted);
      setRestoreSel(new Set());
    } catch (err) {
      toastError(err, 'Could not load the deleted transactions.');
    }
  }
  useEffect(() => {
    loadDeleted();
  }, []);

  async function restore() {
    setRestoring(true);
    try {
      const res = await api.post<{ results: Array<{ id: string; ok: boolean; error?: string }>; restored: number }>(
        '/api/accountant/batch-void/restore',
        { ids: [...restoreSel] },
      );
      const failed = res.results.filter((r) => !r.ok);
      toast(
        `${res.restored} transaction(s) restored${failed.length ? `; ${failed.length} could not be: ${failed.map((f) => f.error).join(' ')}` : ''}.`,
        failed.length ? 'info' : 'success',
      );
      await loadDeleted();
      if (rows !== null) await load();
    } catch (err) {
      toastError(err, 'Could not restore the transactions.');
    } finally {
      setRestoring(false);
    }
  }

  async function load() {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ from, to, ...(type ? { type } : {}) });
      const res = await api.get<{ transactions: Txn[] }>(`/api/accountant/batch-void?${qs}`);
      setRows(res.transactions);
      setSelected(new Set());
      lastIdxRef.current = null;
    } catch (err) {
      toastError(err, 'Could not load transactions.');
    } finally {
      setLoading(false);
    }
  }

  async function run() {
    setSaving(true);
    try {
      const versions = Object.fromEntries((rows ?? []).filter((r) => selected.has(r.key)).map((r) => [r.key, r.version ?? null]));
      const res = await api.post<{ results: VoidResult[]; succeeded: number; failed: number; salesTaxFixesVoided?: number }>('/api/accountant/batch-void', {
        keys: [...selected],
        action,
        versions,
      });
      setResults(new Map(res.results.map((r) => [r.key, r])));
      toast(
        `${res.succeeded} transaction(s) ${action === 'delete' ? 'deleted' : 'voided'}${res.failed ? `; ${res.failed} could not be (see the reasons in the list)` : ''}.` +
          (res.salesTaxFixesVoided ? ` ${res.salesTaxFixesVoided} sales tax correction(s) for those payments were undone too.` : ''),
        res.failed ? 'info' : 'success',
      );
      setConfirm(false);
      const qs = new URLSearchParams({ from, to, ...(type ? { type } : {}) });
      const fresh = await api.get<{ transactions: Txn[] }>(`/api/accountant/batch-void?${qs}`);
      // Keep failed rows visible with their reason.
      const failedKeys = new Set(res.results.filter((r) => !r.ok).map((r) => r.key));
      setRows(fresh.transactions);
      setSelected(failedKeys);
      if (action === 'delete') await loadDeleted();
    } catch (err) {
      toastError(err, 'Could not void the transactions.');
    } finally {
      setSaving(false);
    }
  }

  const visibleRows = useMemo(() => {
    if (!rows) return null;
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.description.toLowerCase().includes(q) ||
        r.typeLabel.toLowerCase().includes(q) ||
        String(r.entryNumber ?? '').includes(q) ||
        r.amount.includes(q),
    );
  }, [rows, search]);

  const toggleRow = (idx: number, key: string, shiftKey: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const checked = !next.has(key);
      if (shiftKey && lastIdxRef.current !== null && visibleRows) {
        const lo = Math.min(lastIdxRef.current, idx);
        const hi = Math.max(lastIdxRef.current, idx);
        for (let k = lo; k <= hi; k++) {
          const id = visibleRows[k]?.key;
          if (!id) continue;
          if (checked) next.add(id);
          else next.delete(id);
        }
      } else {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
    lastIdxRef.current = idx;
  };

  async function inspectTxn(key: string) {
    const colon = key.indexOf(':');
    if (colon < 0) return;
    const kind = key.slice(0, colon);
    const id = key.slice(colon + 1);
    if (kind === 'journal') {
      setDetailEntryId(id);
      return;
    }
    const sourceMap: Record<string, string> = {
      invoice: 'invoice',
      bill: 'bill',
      check: 'expense',
      sales_receipt: 'salesreceipt',
      credit_memo: 'credit_memo',
      payment: 'payment',
      deposit: 'deposit',
      vendor_credit: 'vendor_credit',
      paycheck: 'paycheck',
      bill_payment: 'bill_payment',
    };
    const prefix = sourceMap[kind];
    if (!prefix) {
      toast('This transaction type does not post a general ledger entry.', 'info');
      return;
    }
    try {
      const r = await api.get<{ entryId?: string }>(`/api/journal-entries/for-source?ref=${encodeURIComponent(`${prefix}:${id}`)}`);
      if (r.entryId) setDetailEntryId(r.entryId);
    } catch {
      toast('No posted journal entry found for this transaction.', 'info');
    }
  }

  const allVisibleSelected =
    visibleRows !== null && visibleRows.length > 0 && visibleRows.every((r) => selected.has(r.key));

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <BackToCenter />
      <PageHeader title="Batch Delete/Void Transactions" icon={Trash2} />
      <p className="mb-4 max-w-3xl text-sm text-navy/60">
        Select transactions to void or delete in one step. Voiding keeps the transaction on record with a zero amount, so your
        history stays complete. Delete removes General Journal entries you entered, estimates, sales orders and purchase
        orders (other transactions are voided, as in QuickBooks); deleted ones are listed below and can be restored.
        Transactions that other transactions depend on (for example an invoice with a payment applied), reconciled lines and
        closed periods are protected. Unposted draft journal entries are deleted.
      </p>
      <Card className="mb-6 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <Label htmlFor="bv-from">From</Label>
            <Input id="bv-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="bv-to">To</Label>
            <Input id="bv-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="bv-type">Type</Label>
            <Select id="bv-type" value={type} onChange={(e) => setType(e.target.value)}>
              {TYPES.map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </Select>
          </div>
          <Button variant="secondary" loading={loading} onClick={load}>Show transactions</Button>
        </div>
      </Card>
      {visibleRows !== null && (
        <Card className="p-6">
          {rows && rows.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search className="h-4 w-4 text-navy/30 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                <Input
                  aria-label="Filter transactions"
                  className="pl-9"
                  placeholder="Filter by description, type, #, amount…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <span className="text-xs text-navy/50">
                Tip: Shift+Click to select a range · Double-click a row to inspect
              </span>
            </div>
          )}
          {visibleRows.length === 0 ? (
            <EmptyState icon={Trash2} title="No transactions" message="Nothing matches these dates and filters." />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th>
                      <input
                        type="checkbox"
                        aria-label="Select all"
                        checked={allVisibleSelected}
                        onChange={() => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (allVisibleSelected) {
                              for (const r of visibleRows) next.delete(r.key);
                            } else {
                              for (const r of visibleRows) next.add(r.key);
                            }
                            return next;
                          });
                        }}
                      />
                    </Th>
                    <Th>Date</Th>
                    <Th>Type</Th>
                    <Th>Entry #</Th>
                    <Th>Description</Th>
                    <Th>Can delete</Th>
                    <Th numeric>Amount</Th>
                    <Th>Result</Th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((r, idx) => {
                    const res = results.get(r.key);
                    const isJournal = r.key.startsWith('journal:');
                    return (
                      <Tr
                        key={r.key}
                        data-journal-entry={isJournal ? r.key.slice(8) : undefined}
                        onDoubleClick={() => void inspectTxn(r.key)}
                        title="Double-click to inspect transaction"
                        className="cursor-pointer"
                      >
                        <Td>
                          <input
                            type="checkbox"
                            aria-label={`Select ${r.typeLabel} ${r.entryNumber ?? ''}`}
                            checked={selected.has(r.key)}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => toggleRow(idx, r.key, (e.nativeEvent as MouseEvent).shiftKey)}
                          />
                        </Td>
                        <Td>{r.date.slice(0, 10)}</Td>
                        <Td>
                          {r.typeLabel} {r.status === 'draft' && <Badge tone="neutral">Draft</Badge>}
                          {r.status === 'void' && <Badge tone="neutral">Void</Badge>}
                        </Td>
                        <Td>{r.entryNumber ?? ''}</Td>
                        <Td>{r.description}</Td>
                        <Td>{r.canDelete ? 'Yes' : 'Void only'}</Td>
                        <Td numeric>{money(r.amount)}</Td>
                        <Td className="text-sm">{res && !res.ok ? <span className="text-red-600">{res.error}</span> : null}</Td>
                      </Tr>
                    );
                  })}
                </tbody>
              </Table>
              <div className="mt-4 flex flex-wrap items-end justify-end gap-3">
                <div>
                  <Label htmlFor="bv-action">Action</Label>
                  <Select id="bv-action" value={action} onChange={(e) => setAction(e.target.value as 'void' | 'delete')}>
                    <option value="void">Void</option>
                    <option value="delete">Delete (where allowed)</option>
                  </Select>
                </div>
                <Button variant="danger" disabled={selected.size === 0} onClick={() => setConfirm(true)}>
                  {action === 'delete' ? 'Delete' : 'Void'} {selected.size || ''} selected
                </Button>
              </div>
            </>
          )}
        </Card>
      )}
      <Card className="mt-6 p-6">
        <h2 className="mb-2 flex items-center gap-2 text-sm font-bold text-navy">
          <ArchiveRestore className="h-4 w-4" aria-hidden /> Deleted transactions you can restore
        </h2>
        {deleted.length === 0 ? (
          <p className="text-sm text-navy/50">Nothing deleted with Batch Delete is waiting to be restored.</p>
        ) : (
          <>
            <Table>
              <thead>
                <tr>
                  <Th>
                    <input
                      type="checkbox"
                      aria-label="Select all deleted transactions"
                      checked={restoreSel.size === deleted.length}
                      onChange={(e) => setRestoreSel(e.target.checked ? new Set(deleted.map((x) => x.id)) : new Set())}
                    />
                  </Th>
                  <Th>Date</Th>
                  <Th>Type</Th>
                  <Th>Transaction</Th>
                  <Th numeric>Amount</Th>
                  <Th>Deleted</Th>
                </tr>
              </thead>
              <tbody>
                {deleted.map((x) => (
                  <Tr key={x.id}>
                    <Td>
                      <input
                        type="checkbox"
                        aria-label={`Select ${x.label}`}
                        checked={restoreSel.has(x.id)}
                        onChange={() => {
                          const n = new Set(restoreSel);
                          if (n.has(x.id)) n.delete(x.id);
                          else n.add(x.id);
                          setRestoreSel(n);
                        }}
                      />
                    </Td>
                    <Td>{x.date.slice(0, 10)}</Td>
                    <Td>{x.typeLabel}</Td>
                    <Td>{x.label}</Td>
                    <Td numeric>{money(x.amount)}</Td>
                    <Td>{x.deletedAt.slice(0, 10)}</Td>
                  </Tr>
                ))}
              </tbody>
            </Table>
            <div className="mt-4 flex justify-end">
              <Button variant="secondary" loading={restoring} disabled={restoreSel.size === 0} onClick={restore}>
                Restore {restoreSel.size || ''} selected
              </Button>
            </div>
          </>
        )}
      </Card>
      <ConfirmDialog
        open={confirm}
        tone="danger"
        title={action === 'delete' ? 'Delete the selected transactions?' : 'Void the selected transactions?'}
        message={
          action === 'delete'
            ? `${selected.size} transaction(s) will be deleted where QuickBooks allows it (the others are refused with the reason). Each delete is in the audit trail and on the Voided/Deleted Transactions report, and can be restored below.`
            : `${selected.size} transaction(s) will be voided (drafts deleted). Each one is recorded in the audit trail and on the Voided/Deleted Transactions report.`
        }
        confirmLabel={action === 'delete' ? 'Delete' : 'Void'}
        loading={saving}
        onConfirm={run}
        onClose={() => setConfirm(false)}
      />
      <EntryDetailModal entryId={detailEntryId} onClose={() => setDetailEntryId(null)} />
    </main>
  );
}
