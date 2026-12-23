'use client';

import { useMemo, useRef, useState } from 'react';
import { ArrowLeftRight, Search } from 'lucide-react';
import {
  Badge, Button, Card, ConfirmDialog, EmptyState, Input, Label, PageHeader, Select, Table, Td, Th, Tr, toast, toastError,
} from '@/components/ui';
import EntryDetailModal from '@/components/EntryDetailModal';
import { Help } from '@/components/Help';
import { api } from '@/lib/client';
import { usePreferences } from '@/lib/usePreferences';
import { type AccountOpt, type NamedOpt, BackToCenter, accountLabel, money, monthsAgo, today, useList } from '../_shared';

interface Line {
  lineId: string;
  entryId: string;
  entryNumber: number;
  date: string;
  description: string;
  sourceType: string;
  memo: string | null;
  debit: string | null;
  credit: string | null;
  className: string | null;
}

const SOURCE_TYPES = ['', 'Invoice', 'Sales Receipt', 'Credit Memo', 'Bill', 'Check / Expense', 'Journal Entry'];

export default function ReclassifyPage() {
  const accounts = useList<AccountOpt>('/api/accounts');
  const classes = useList<NamedOpt>('/api/classes');
  const [accountId, setAccountId] = useState('');
  const [from, setFrom] = useState(monthsAgo(12));
  const [to, setTo] = useState(today());
  const [sourceType, setSourceType] = useState('');
  const [lines, setLines] = useState<Line[] | null>(null);
  const [search, setSearch] = useState('');
  const [isControl, setIsControl] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const lastIdxRef = useRef<number | null>(null);
  const [detailEntryId, setDetailEntryId] = useState<string | null>(null);
  const [newAccountId, setNewAccountId] = useState('');
  const [classMode, setClassMode] = useState<'keep' | 'clear' | string>('keep');
  // A1: "Use class tracking" off: no Class column or new class, unless lines already carry one
  // (they can still be cleared).
  const classOn = usePreferences().company.classTrackingEnabled;
  const showClass = classOn || (lines ?? []).some((l) => !!l.className);
  const [loading, setLoading] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);

  async function load() {
    if (!accountId) return toast('Choose the account to look in first.', 'info');
    setLoading(true);
    try {
      const qs = new URLSearchParams({ accountId, from, to, ...(sourceType ? { sourceType } : {}) });
      const res = await api.get<{ lines: Line[]; isControlAccount: boolean }>(`/api/accountant/reclassify?${qs}`);
      setLines(res.lines);
      setIsControl(res.isControlAccount);
      setSelected(new Set());
      lastIdxRef.current = null;
    } catch (err) {
      toastError(err, 'Could not load transactions.');
    } finally {
      setLoading(false);
    }
  }

  async function apply() {
    setSaving(true);
    try {
      const body: Record<string, unknown> = { lineIds: [...selected] };
      if (newAccountId) body.newAccountId = newAccountId;
      if (classMode === 'clear') body.newClassId = null;
      else if (classMode !== 'keep') body.newClassId = classMode;
      const res = await api.post<{ linesChanged: number; entriesChanged: number; documentsUpdated?: number }>(
        '/api/accountant/reclassify',
        body,
      );
      const docs = res.documentsUpdated ?? 0;
      toast(
        `Reclassified ${res.linesChanged} line(s) in ${res.entriesChanged} transaction(s)` +
          (docs > 0 ? ` and updated ${docs} original form(s) to match.` : '.'),
        'success',
      );
      setConfirm(false);
      await load();
    } catch (err) {
      toastError(err, 'Could not reclassify.');
    } finally {
      setSaving(false);
    }
  }

  const visibleLines = useMemo(() => {
    if (!lines) return null;
    const q = search.trim().toLowerCase();
    if (!q) return lines;
    return lines.filter(
      (l) =>
        l.description.toLowerCase().includes(q) ||
        (l.memo ?? '').toLowerCase().includes(q) ||
        l.sourceType.toLowerCase().includes(q) ||
        String(l.entryNumber).includes(q) ||
        (l.className ?? '').toLowerCase().includes(q),
    );
  }, [lines, search]);

  const toggleLine = (idx: number, lineId: string, shiftKey: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      const checked = !next.has(lineId);
      if (shiftKey && lastIdxRef.current !== null && visibleLines) {
        const lo = Math.min(lastIdxRef.current, idx);
        const hi = Math.max(lastIdxRef.current, idx);
        for (let k = lo; k <= hi; k++) {
          const id = visibleLines[k]?.lineId;
          if (!id) continue;
          if (checked) next.add(id);
          else next.delete(id);
        }
      } else {
        if (checked) next.add(lineId);
        else next.delete(lineId);
      }
      return next;
    });
    lastIdxRef.current = idx;
  };

  const allSelected = visibleLines !== null && visibleLines.length > 0 && visibleLines.every((l) => selected.has(l.lineId));
  const canApply = selected.size > 0 && (newAccountId !== '' || classMode !== 'keep') && !isControl;
  const targetName = accounts.find((a) => a.id === newAccountId);

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <BackToCenter />
      <PageHeader title="Reclassify Transactions" icon={ArrowLeftRight} />
      <p className="mb-4 max-w-3xl text-sm text-navy/60">
        Pick an account and a date range, tick the lines that were posted to the wrong account <Help term="chart-of-accounts" /> or
        class, then choose where they belong. Amounts never change, so your books stay balanced. Every change is recorded in the
        audit trail. The original invoice, bill, check, deposit or credit is updated too, so editing it later keeps the new
        account. Lines that come from an item keep the item&apos;s account (you can still change their class) — change the
        item&apos;s account instead.
      </p>

      <Card className="mb-6 p-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-[260px]">
            <Label htmlFor="rc-acct">Account to look in</Label>
            <Select id="rc-acct" value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">Choose an account…</option>
              {accounts.map((a) => (
                <option key={a.id} value={a.id}>{accountLabel(a)}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label htmlFor="rc-from">From</Label>
            <Input id="rc-from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="rc-to">To</Label>
            <Input id="rc-to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
          <div>
            <Label htmlFor="rc-type">Show</Label>
            <Select id="rc-type" value={sourceType} onChange={(e) => setSourceType(e.target.value)}>
              {SOURCE_TYPES.map((t) => (
                <option key={t} value={t}>{t || 'All transaction types'}</option>
              ))}
            </Select>
          </div>
          <Button onClick={load} loading={loading} variant="secondary">Show transactions</Button>
        </div>
      </Card>

      {visibleLines !== null && (
        <Card className="p-6">
          {isControl && (
            <p className="mb-4 rounded-lg bg-gold/20 p-3 text-sm text-yellow-800">
              This account is linked to bank, customer, vendor, inventory, sales tax or payroll records, so its lines can’t be
              reclassified here. Edit the original transaction instead.
            </p>
          )}
          {lines && lines.length > 0 && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="relative flex-1 min-w-[200px] max-w-sm">
                <Search className="h-4 w-4 text-navy/30 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
                <Input
                  aria-label="Filter transactions"
                  className="pl-9"
                  placeholder="Filter by description, memo, #, type, class…"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <span className="text-xs text-navy/50">
                Tip: Shift+Click to select a range · Double-click a row to inspect
              </span>
            </div>
          )}
          {visibleLines.length === 0 ? (
            <EmptyState icon={ArrowLeftRight} title="No transactions" message="Nothing matches the selected account and filters." />
          ) : (
            <>
              <Table>
                <thead>
                  <tr>
                    <Th>
                      <input
                        type="checkbox"
                        aria-label="Select all"
                        checked={allSelected}
                        onChange={() => {
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (allSelected) {
                              for (const l of visibleLines) next.delete(l.lineId);
                            } else {
                              for (const l of visibleLines) next.add(l.lineId);
                            }
                            return next;
                          });
                        }}
                      />
                    </Th>
                    <Th>Date</Th>
                    <Th>Type</Th>
                    <Th>#</Th>
                    <Th>Description / memo</Th>
                    {showClass && <Th>Class</Th>}
                    <Th numeric>Debit</Th>
                    <Th numeric>Credit</Th>
                  </tr>
                </thead>
                <tbody>
                  {visibleLines.map((l, idx) => (
                    <Tr
                      key={l.lineId}
                      data-journal-entry={l.entryId}
                      onDoubleClick={() => setDetailEntryId(l.entryId)}
                      title="Double-click to inspect transaction; Ctrl+Y for Transaction Journal"
                      className="cursor-pointer"
                    >
                      <Td>
                        <input
                          type="checkbox"
                          aria-label={`Select entry ${l.entryNumber}`}
                          checked={selected.has(l.lineId)}
                          onClick={(e) => e.stopPropagation()}
                          onChange={(e) => toggleLine(idx, l.lineId, (e.nativeEvent as MouseEvent).shiftKey)}
                        />
                      </Td>
                      <Td>{l.date.slice(0, 10)}</Td>
                      <Td><Badge tone="neutral">{l.sourceType}</Badge></Td>
                      <Td>{l.entryNumber}</Td>
                      <Td>
                        {l.description}
                        {l.memo && l.memo !== l.description ? <span className="block text-xs text-navy/50">{l.memo}</span> : null}
                      </Td>
                      {showClass && <Td>{l.className ?? ''}</Td>}
                      <Td numeric>{l.debit ? money(l.debit) : ''}</Td>
                      <Td numeric>{l.credit ? money(l.credit) : ''}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>

              <div className="mt-6 flex flex-wrap items-end gap-3 border-t border-slate-100 pt-4">
                <div className="min-w-[260px]">
                  <Label htmlFor="rc-new">Change account to</Label>
                  <Select id="rc-new" value={newAccountId} onChange={(e) => setNewAccountId(e.target.value)}>
                    <option value="">Keep the same account</option>
                    {accounts
                      .filter((a) => a.id !== accountId && a.isActive !== false)
                      .map((a) => (
                        <option key={a.id} value={a.id}>{accountLabel(a)}</option>
                      ))}
                  </Select>
                </div>
                {showClass && (
                  <div className="min-w-[200px]">
                    <Label htmlFor="rc-class">Change class to</Label>
                    <Select id="rc-class" value={classMode} onChange={(e) => setClassMode(e.target.value)}>
                      <option value="keep">Keep the same class</option>
                      <option value="clear">No class</option>
                      {classOn &&
                        classes.map((c) => (
                          <option key={c.id} value={c.id}>{c.name}</option>
                        ))}
                    </Select>
                  </div>
                )}
                <Button disabled={!canApply} onClick={() => setConfirm(true)}>
                  Reclassify {selected.size > 0 ? `${selected.size} line(s)` : ''}
                </Button>
              </div>
            </>
          )}
        </Card>
      )}

      <ConfirmDialog
        open={confirm}
        title="Reclassify the selected lines?"
        message={`${selected.size} line(s) will be moved${targetName ? ` to ${accountLabel(targetName)}` : ''}${classMode !== 'keep' ? ' and their class changed' : ''}. Amounts stay the same.`}
        confirmLabel="Reclassify"
        loading={saving}
        onConfirm={apply}
        onClose={() => setConfirm(false)}
      />
      <EntryDetailModal entryId={detailEntryId} onClose={() => setDetailEntryId(null)} />
    </main>
  );
}
