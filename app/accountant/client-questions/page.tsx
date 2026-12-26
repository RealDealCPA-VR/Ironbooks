'use client';

/**
 * Ask the Client — Client Questions Packet & Response Reclassification Workspace (Pillar 2A).
 *
 * Accountants review every charge flagged "Needs Client ?", refine questions, export a clean
 * CSV / branded PDF packet or copy an email-ready table, capture client responses, pick the
 * destination account with searchable <AccountSelect>, and bulk-reclassify & mark resolved in
 * one click via POST /api/accountant/client-questions/apply.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCopy,
  ClipboardPaste,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  HelpCircle,
  Lock,
  Save,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  Spinner,
  Table,
  Td,
  Th,
  Tr,
  toast,
  toastError,
} from '@/components/ui';
import { AccountSelect } from '@/components/AccountSelect';
import EntryDetailModal from '@/components/EntryDetailModal';
import { api } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { broadcastDataChanged } from '@/lib/pinnedWatch';
import { useRangeSelection } from '@/lib/useRangeSelection';
import type { TickmarkStatus, TickmarkSummaryCounts } from '@/lib/types/uxSuite';
import type {
  ClientQuestionItem,
  ImportClientQuestionsCsvResult,
  ImportClientQuestionsMatchedItem,
} from '@/lib/services/accountant/tickmarks';
import { BackToCenter, type AccountOpt } from '../_shared';

interface ClientQuestionsPayload {
  items: ClientQuestionItem[];
  counts: TickmarkSummaryCounts;
  controlAccountIds: string[];
  totalAmount: string;
}

interface RowDraft {
  clientQuestion: string;
  clientAnswer: string;
  targetAccountId: string;
  dirty: boolean;
}

interface ApplyResponse {
  linesReclassified: number;
  entriesChanged: number;
  documentsUpdated: number;
  tickmarksUpdated: number;
  skipped: Array<{ lineId: string; entryId: string; entryNumber: number; reason: string; code: string }>;
}

const STATUS_BADGE: Record<TickmarkStatus, { label: string; tone: 'warning' | 'success' | 'info' }> = {
  needs_client: { label: 'Needs Client ?', tone: 'warning' },
  reviewed: { label: 'Reviewed ✓', tone: 'success' },
  adjusted: { label: 'Adjusted', tone: 'info' },
};

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export default function ClientQuestionsPage() {
  const [statusTab, setStatusTab] = useState<'needs_client' | 'all' | 'adjusted' | 'reviewed'>('needs_client');
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<ClientQuestionItem[]>([]);
  const [counts, setCounts] = useState<TickmarkSummaryCounts>({ reviewed: 0, needsClient: 0, adjusted: 0, total: 0 });
  const [controlIds, setControlIds] = useState<string[]>([]);
  const [totalAmount, setTotalAmount] = useState('0.00');
  const [accounts, setAccounts] = useState<AccountOpt[]>([]);
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [exporting, setExporting] = useState<'csv' | 'pdf' | null>(null);
  const [importingCsv, setImportingCsv] = useState(false);
  const [pasteModalOpen, setPasteModalOpen] = useState(false);
  const [pasteCsvText, setPasteCsvText] = useState('');
  const [lastImportResult, setLastImportResult] = useState<ImportClientQuestionsCsvResult | null>(null);
  const csvFileInputRef = useRef<HTMLInputElement | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const [lastSkipped, setLastSkipped] = useState<ApplyResponse['skipped']>([]);
  const [peekEntryId, setPeekEntryId] = useState<string | null>(null);

  const load = useCallback(
    async (
      importedPrefills?: Map<string, ImportClientQuestionsMatchedItem>,
    ): Promise<ClientQuestionItem[]> => {
      setLoading(true);
      const qs = new URLSearchParams({ view: 'client-questions', status: statusTab });
      if (search.trim()) qs.set('search', search.trim());
      const res = await api
        .get<ClientQuestionsPayload>(`/api/accountant/tickmarks?${qs.toString()}`)
        .catch((err) => {
          toastError(err, 'Could not load client questions.');
          return null;
        });
      const loadedItems = res?.items ?? [];
      if (res) {
        setItems(loadedItems);
        setCounts(res.counts ?? { reviewed: 0, needsClient: 0, adjusted: 0, total: 0 });
        setControlIds(res.controlAccountIds ?? []);
        setTotalAmount(res.totalAmount ?? '0.00');
        setDrafts((prev) => {
          const next: Record<string, RowDraft> = {};
          for (const it of loadedItems) {
            const existing = prev[it.id];
            const imported = importedPrefills?.get(it.id);
            if (imported) {
              const canUseSuggested =
                Boolean(imported.suggestedAccountId) &&
                it.canReclassifyAccount &&
                imported.suggestedAccountId !== it.accountId;
              const nextQuestion = existing?.dirty ? existing.clientQuestion : (it.clientQuestion ?? '');
              next[it.id] = {
                clientQuestion: nextQuestion,
                clientAnswer: imported.clientAnswer,
                targetAccountId: canUseSuggested
                  ? imported.suggestedAccountId!
                  : (existing?.targetAccountId ?? ''),
                dirty: Boolean(existing?.dirty && existing.clientQuestion !== (it.clientQuestion ?? '')),
              };
            } else {
              next[it.id] = existing?.dirty
                ? existing
                : {
                    clientQuestion: it.clientQuestion ?? '',
                    clientAnswer: it.clientAnswer ?? '',
                    targetAccountId: existing?.targetAccountId ?? '',
                    dirty: false,
                  };
            }
          }
          return next;
        });
      } else {
        setItems([]);
      }
      setLoading(false);
      return loadedItems;
    },
    [statusTab, search],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Soft lookup so restricted roles never suffer a page-load lockout (lib/permissions/model.test.ts).
  useEffect(() => {
    let alive = true;
    api
      .get<{ accounts: AccountOpt[]; controlAccountIds?: string[] }>('/api/accountant/reclassify?view=accounts')
      .then((res) => {
        if (!alive) return;
        setAccounts(res.accounts ?? []);
        if (res.controlAccountIds?.length) setControlIds(res.controlAccountIds);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const controlSet = useMemo(() => new Set(controlIds), [controlIds]);
  const targetAccounts = useMemo(
    () => accounts.filter((a) => a.isActive !== false && !controlSet.has(a.id)),
    [accounts, controlSet],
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

  const orderedIds = useMemo(() => items.map((i) => i.id), [items]);
  const selection = useRangeSelection(orderedIds);

  const selectedItems = useMemo(
    () => items.filter((i) => selection.has(i.id)),
    [items, selection],
  );

  const answeredCount = useMemo(
    () =>
      items.filter((i) => {
        const d = drafts[i.id];
        return Boolean((d?.clientAnswer ?? i.clientAnswer ?? '').trim() || d?.targetAccountId);
      }).length,
    [items, drafts],
  );

  const updateDraft = (id: string, patch: Partial<RowDraft>) => {
    setDrafts((prev) => {
      const base = prev[id] ?? { clientQuestion: '', clientAnswer: '', targetAccountId: '', dirty: false };
      return { ...prev, [id]: { ...base, ...patch, dirty: true } };
    });
  };

  async function saveSingleRow(item: ClientQuestionItem) {
    const d = drafts[item.id];
    if (!d) return;
    setSavingId(item.id);
    try {
      await api.post('/api/accountant/tickmarks', {
        entityType: item.entityType,
        entityKey: item.entityKey,
        status: item.status,
        note: item.note,
        clientQuestion: d.clientQuestion.trim() || null,
        clientAnswer: d.clientAnswer.trim() || null,
      });
      setDrafts((prev) => ({ ...prev, [item.id]: { ...d, dirty: false } }));
      toast('Saved question & response.', 'success');
    } catch (err) {
      toastError(err, 'Could not save this item.');
    } finally {
      setSavingId(null);
    }
  }

  async function removeTickmark(item: ClientQuestionItem) {
    setSavingId(item.id);
    try {
      await api.del(`/api/accountant/tickmarks?id=${encodeURIComponent(item.id)}`);
      toast('Removed from Client Questions.', 'info');
      selection.clear();
      await load();
    } catch (err) {
      toastError(err, 'Could not remove tickmark.');
    } finally {
      setSavingId(null);
    }
  }

  async function importCsvText(csvText: string) {
    if (!csvText.trim()) {
      toast('Choose a CSV file or paste CSV text first.', 'info');
      return;
    }
    setImportingCsv(true);
    try {
      const res = await api.post<ImportClientQuestionsCsvResult>(
        '/api/accountant/client-questions/import',
        { csvText },
      );
      setLastImportResult(res);
      const importedById = new Map(res.items.map((x) => [x.tickmarkId, x]));
      const freshItems = await load(importedById);
      const matchedVisibleIds = freshItems
        .filter((it) => importedById.has(it.id))
        .map((it) => it.id);
      if (matchedVisibleIds.length > 0) {
        selection.selectOnly(matchedVisibleIds);
      }
      broadcastDataChanged();

      const suggestedCount = res.items.filter((x) => Boolean(x.suggestedAccountId)).length;
      if (res.matched === 0) {
        toast(
          res.skipped.length > 0
            ? `No rows matched (${res.skipped.length} skipped — see details below).`
            : 'No client answers found in this CSV.',
          'info',
        );
      } else {
        const parts = [`matched ${res.matched} row(s)`];
        if (res.updated > 0) parts.push(`saved ${res.updated} answer(s)`);
        if (suggestedCount > 0) parts.push(`pre-filled ${suggestedCount} target account(s)`);
        if (res.skipped.length > 0) parts.push(`${res.skipped.length} skipped`);
        toast(
          `CSV imported: ${parts.join(', ')}. Review and click Apply & Reclassify Selected.`,
          res.skipped.length > 0 ? 'info' : 'success',
        );
      }
      setPasteModalOpen(false);
      setPasteCsvText('');
    } catch (err) {
      toastError(err, 'Could not import client CSV.');
    } finally {
      setImportingCsv(false);
    }
  }

  async function handleCsvFileSelected(file: File | undefined) {
    if (!file) return;
    try {
      const text = await file.text();
      await importCsvText(text);
    } catch (err) {
      toastError(err, 'Could not read the selected CSV file.');
    }
  }

  async function exportPacket(format: 'csv' | 'pdf') {
    setExporting(format);
    try {
      const tickmarkIds = selectedItems.length > 0 ? selectedItems.map((i) => i.id) : undefined;
      const res = await fetch('/api/accountant/client-questions/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          format,
          status: statusTab,
          tickmarkIds,
        }),
      });
      if (!res.ok) {
        const errBody = await res.json().catch(() => null);
        throw new Error(errBody?.error || `Export failed (${res.status}).`);
      }
      const blob = await res.blob();
      const disp = res.headers.get('content-disposition') ?? '';
      const fname = /filename="([^"]+)"/.exec(disp)?.[1] ?? `client-questions.${format}`;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast(`Downloaded ${fname}.`, 'success');
    } catch (err) {
      toastError(err, `Could not export ${format.toUpperCase()} packet.`);
    } finally {
      setExporting(null);
    }
  }

  async function copyEmailTable() {
    const rows = selectedItems.length > 0 ? selectedItems : items;
    if (rows.length === 0) {
      toast('No client questions to copy.', 'info');
      return;
    }

    const plainLines = [
      'Hi — could you please clarify the following transactions so we can finalize your books?',
      '',
      ['Date', 'Payee', 'Amount', 'Current Account', 'Question'].join('\t'),
      ...rows.map((r) => {
        const q = (drafts[r.id]?.clientQuestion ?? r.clientQuestion ?? 'Please clarify this charge.').trim();
        return [r.date ?? '', r.payee || r.memo || '(Unknown)', formatCurrency(r.amount), r.accountLabel, q].join('\t');
      }),
    ].join('\n');

    const html = [
      '<p>Hi &mdash; could you please clarify the following transactions so we can finalize your books?</p>',
      '<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:13px;">',
      '<thead><tr style="background:#f1f5f9;"><th>Date</th><th>Payee</th><th>Memo</th><th style="text-align:right;">Amount</th><th>Current Account</th><th>Question</th><th>Your Reply</th></tr></thead>',
      '<tbody>',
      ...rows.map((r) => {
        const q = (drafts[r.id]?.clientQuestion ?? r.clientQuestion ?? 'Please clarify this charge.').trim();
        return `<tr><td>${escapeHtml(r.date ?? '')}</td><td>${escapeHtml(r.payee || '(No payee)')}</td><td>${escapeHtml(r.memo)}</td><td style="text-align:right;">${escapeHtml(formatCurrency(r.amount))}</td><td>${escapeHtml(r.accountLabel)}</td><td>${escapeHtml(q)}</td><td></td></tr>`;
      }),
      '</tbody></table>',
    ].join('');

    try {
      if (typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': new Blob([plainLines], { type: 'text/plain' }),
            'text/html': new Blob([html], { type: 'text/html' }),
          }),
        ]);
      } else {
        await navigator.clipboard.writeText(plainLines);
      }
      toast(`Copied email table for ${rows.length} question${rows.length === 1 ? '' : 's'}.`, 'success');
    } catch {
      toast('Could not copy to clipboard — try Download CSV instead.', 'danger');
    }
  }

  async function applySelected() {
    const candidates = selectedItems.filter((it) => it.lineId);
    if (candidates.length === 0) {
      toast('Select at least one transaction line to apply.', 'info');
      return;
    }

    setApplying(true);
    setLastSkipped([]);
    try {
      const payload = {
        items: candidates.map((it) => {
          const d = drafts[it.id];
          const targetAcct = d?.targetAccountId || null;
          return {
            tickmarkId: it.id,
            lineId: it.lineId!,
            ...(targetAcct && targetAcct !== it.accountId ? { newAccountId: targetAcct } : {}),
            clientAnswer: (d?.clientAnswer ?? it.clientAnswer ?? '').trim() || null,
            markStatus: targetAcct && targetAcct !== it.accountId ? ('adjusted' as const) : ('reviewed' as const),
          };
        }),
      };

      const res = await api.post<ApplyResponse>('/api/accountant/client-questions/apply', payload);
      setLastSkipped(res.skipped ?? []);
      broadcastDataChanged();
      selection.clear();

      const parts: string[] = [];
      if (res.linesReclassified > 0) parts.push(`reclassified ${res.linesReclassified} line(s)`);
      if (res.documentsUpdated > 0) parts.push(`updated ${res.documentsUpdated} source form(s)`);
      parts.push(`updated ${res.tickmarksUpdated} tickmark(s)`);
      if (res.skipped?.length) parts.push(`${res.skipped.length} skipped`);

      toast(`Applied: ${parts.join(', ')}.`, res.skipped?.length ? 'info' : 'success');
      await load();
    } catch (err) {
      toastError(err, 'Could not apply & reclassify selected items.');
    } finally {
      setApplying(false);
    }
  }

  const selectedLineCount = selectedItems.filter((i) => i.lineId).length;
  const selectedReclassCount = selectedItems.filter(
    (i) => i.lineId && drafts[i.id]?.targetAccountId && drafts[i.id].targetAccountId !== i.accountId,
  ).length;

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <BackToCenter />
      <PageHeader
        title="Ask the Client"
        iconNode={<HelpCircle className="h-8 w-8 text-electric" />}
        action={
          <div className="flex flex-wrap items-center gap-2 print-hidden">
            <input
              ref={csvFileInputRef}
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              aria-label="Upload completed client questions CSV"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                void handleCsvFileSelected(file);
              }}
            />
            <Button
              variant="secondary"
              size="sm"
              loading={importingCsv}
              onClick={() => csvFileInputRef.current?.click()}
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              Import Client CSV…
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={importingCsv}
              onClick={() => setPasteModalOpen(true)}
              title="Paste client-completed CSV text directly"
            >
              <ClipboardPaste className="h-4 w-4" aria-hidden="true" />
              Paste CSV
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={exporting === 'csv'}
              disabled={items.length === 0}
              onClick={() => void exportPacket('csv')}
            >
              <FileSpreadsheet className="h-4 w-4" aria-hidden="true" />
              Download CSV
            </Button>
            <Button
              variant="secondary"
              size="sm"
              loading={exporting === 'pdf'}
              disabled={items.length === 0}
              onClick={() => void exportPacket('pdf')}
            >
              <FileText className="h-4 w-4" aria-hidden="true" />
              Download PDF
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={items.length === 0}
              onClick={() => void copyEmailTable()}
            >
              <ClipboardCopy className="h-4 w-4" aria-hidden="true" />
              Copy Email Table
            </Button>
          </div>
        }
      />

      {/* Summary KPI cards */}
      <div className="grid gap-4 sm:grid-cols-4 mb-6">
        <Card className="p-4">
          <div className="text-xs uppercase tracking-wide text-navy/50">Open Client Questions</div>
          <div className="mt-1 text-2xl font-bold text-amber-700 tabular-nums">{counts.needsClient}</div>
          <div className="text-xs text-navy/50">Flagged on GL / detail reports</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs uppercase tracking-wide text-navy/50">Answered / Ready</div>
          <div className="mt-1 text-2xl font-bold text-electric tabular-nums">{answeredCount}</div>
          <div className="text-xs text-navy/50">In current view</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs uppercase tracking-wide text-navy/50">Adjusted</div>
          <div className="mt-1 text-2xl font-bold text-indigo-700 tabular-nums">{counts.adjusted}</div>
          <div className="text-xs text-navy/50">Reclassified &amp; resolved</div>
        </Card>
        <Card className="p-4">
          <div className="text-xs uppercase tracking-wide text-navy/50">Total Flagged Amount</div>
          <div className="mt-1 text-2xl font-bold text-navy tabular-nums">{formatCurrency(totalAmount)}</div>
          <div className="text-xs text-navy/50">{items.length} item(s) shown</div>
        </Card>
      </div>

      {/* Filters & status tabs */}
      <Card className="p-4 mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['needs_client', `Open (${counts.needsClient})`],
                ['adjusted', `Adjusted (${counts.adjusted})`],
                ['reviewed', `Reviewed (${counts.reviewed})`],
                ['all', `All (${counts.total})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setStatusTab(k);
                  selection.clear();
                }}
                className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  statusTab === k
                    ? 'bg-electric text-white shadow-xs'
                    : 'bg-slate-100 text-navy/75 hover:bg-slate-200'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative min-w-[220px] max-w-xs flex-1">
            <Search className="h-4 w-4 text-navy/40 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search payee, memo, question…"
              aria-label="Search client questions"
              className="pl-9"
            />
          </div>
        </div>
      </Card>

      {/* CSV import summary & skipped rows notice */}
      {lastImportResult && (
        <div
          role="status"
          className={`mb-4 rounded-xl border p-4 text-xs ${
            lastImportResult.skipped.length > 0
              ? 'border-amber-200 bg-amber-50 text-amber-950'
              : 'border-emerald/30 bg-emerald/10 text-navy'
          }`}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold">
              {lastImportResult.skipped.length > 0 ? (
                <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4 w-4 text-emerald shrink-0" />
              )}
              <span>
                CSV Import: matched {lastImportResult.matched} row(s), saved {lastImportResult.updated} answer(s)
                {lastImportResult.items.some((i) => i.suggestedAccountId)
                  ? `, pre-filled ${lastImportResult.items.filter((i) => i.suggestedAccountId).length} suggested account(s)`
                  : ''}
                {lastImportResult.skipped.length > 0 ? `, ${lastImportResult.skipped.length} skipped` : ''}.
              </span>
            </div>
            <button
              type="button"
              aria-label="Dismiss CSV import summary"
              onClick={() => setLastImportResult(null)}
              className="rounded p-0.5 opacity-60 hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
          {lastImportResult.skipped.length > 0 && (
            <ul className="mt-2 list-disc pl-6 space-y-0.5 max-h-36 overflow-y-auto">
              {lastImportResult.skipped.slice(0, 25).map((s) => (
                <li key={`${s.rowNumber}-${s.reason}`}>
                  <strong>Row {s.rowNumber}:</strong> {s.reason}
                </li>
              ))}
              {lastImportResult.skipped.length > 25 && (
                <li>…and {lastImportResult.skipped.length - 25} more skipped row(s).</li>
              )}
            </ul>
          )}
        </div>
      )}

      {/* Skipped notice if any lines were ineligible during Apply */}
      {lastSkipped.length > 0 && (
        <div
          role="status"
          className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs text-amber-950"
        >
          <div className="flex items-center gap-2 font-semibold mb-1">
            <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" />
            {lastSkipped.length} line(s) could not be reclassified (answers were saved; review below):
          </div>
          <ul className="list-disc pl-6 space-y-0.5">
            {lastSkipped.map((s) => (
              <li key={s.lineId}>
                <strong>Entry #{s.entryNumber}:</strong> {s.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Main Questions Grid */}
      <Card className="p-0 overflow-hidden">
        {loading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-navy/55">
            <Spinner className="h-5 w-5 text-electric" />
            Loading flagged items…
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={HelpCircle}
            title={statusTab === 'needs_client' ? 'No open client questions' : 'No matching tickmarks'}
            message="Open the General Ledger, Transaction Detail by Account, or P&L Detail report and stamp any charge with “Needs Client ?” (or bulk-flag lines in Reclassify mode) to build a client question packet."
          />
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <thead>
                <tr>
                  <Th className="w-9">
                    <input
                      type="checkbox"
                      checked={selection.allSelected}
                      onChange={() => selection.toggleAll()}
                      aria-label="Select all client questions"
                      className="h-3.5 w-3.5 accent-electric cursor-pointer"
                    />
                  </Th>
                  <Th>Date / Txn</Th>
                  <Th>Payee &amp; Memo</Th>
                  <Th>Current Account</Th>
                  <Th numeric>Amount</Th>
                  <Th className="min-w-[220px]">Question for Client</Th>
                  <Th className="min-w-[220px]">Client Answer</Th>
                  <Th className="min-w-[230px]">Target Account</Th>
                  <Th>Status</Th>
                </tr>
              </thead>
              <tbody>
                {items.map((it, idx) => {
                  const d = drafts[it.id] ?? {
                    clientQuestion: it.clientQuestion ?? '',
                    clientAnswer: it.clientAnswer ?? '',
                    targetAccountId: '',
                    dirty: false,
                  };
                  const badge = STATUS_BADGE[it.status];
                  return (
                    <Tr key={it.id} className="align-top">
                      <Td>
                        <input
                          type="checkbox"
                          checked={selection.has(it.id)}
                          onChange={() => undefined}
                          onClick={(e) => {
                            e.stopPropagation();
                            selection.toggle(idx, it.id, e.shiftKey);
                          }}
                          aria-label={`Select ${it.payee || it.memo || it.id}`}
                          className="mt-1 h-3.5 w-3.5 accent-electric cursor-pointer"
                        />
                      </Td>
                      <Td className="whitespace-nowrap">
                        <div className="text-xs font-semibold text-navy tabular-nums">{it.date ?? '—'}</div>
                        <div className="text-[11px] text-navy/55">
                          {it.type}
                          {it.num ? ` #${it.num.replace(/^#/, '')}` : ''}
                        </div>
                      </Td>
                      <Td className="max-w-[210px]">
                        <div className="flex items-start gap-1">
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-semibold text-navy truncate">
                              {it.payee || '(No payee)'}
                            </div>
                            {it.memo && (
                              <div className="text-[11px] text-navy/55 line-clamp-2">{it.memo}</div>
                            )}
                          </div>
                          {it.entryId && (
                            <button
                              type="button"
                              onClick={() => setPeekEntryId(it.entryId)}
                              title="Quick peek transaction"
                              aria-label="Quick peek transaction"
                              className="rounded p-1 text-navy/40 hover:bg-electric/10 hover:text-electric shrink-0"
                            >
                              <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      </Td>
                      <Td className="text-xs text-navy/80 max-w-[170px]">
                        <div className="truncate font-medium">{it.accountLabel || '—'}</div>
                        {it.className && (
                          <div className="text-[11px] text-navy/50">Class: {it.className}</div>
                        )}
                      </Td>
                      <Td numeric className="whitespace-nowrap text-xs font-bold tabular-nums text-navy">
                        {formatCurrency(it.amount)}
                      </Td>
                      <Td>
                        <textarea
                          rows={2}
                          value={d.clientQuestion}
                          onChange={(e) => updateDraft(it.id, { clientQuestion: e.target.value })}
                          placeholder="What was this charge for?"
                          aria-label={`Question for ${it.payee || it.id}`}
                          className="w-full rounded-lg border border-slate-200 px-2 py-1 text-xs text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
                        />
                      </Td>
                      <Td>
                        <textarea
                          rows={2}
                          value={d.clientAnswer}
                          onChange={(e) => updateDraft(it.id, { clientAnswer: e.target.value })}
                          placeholder="Type or paste client reply…"
                          aria-label={`Client answer for ${it.payee || it.id}`}
                          className="w-full rounded-lg border border-slate-200 px-2 py-1 text-xs text-navy outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
                        />
                      </Td>
                      <Td>
                        {it.lineId && it.canReclassifyAccount ? (
                          <AccountSelect
                            aria-label={`Target account for ${it.payee || it.id}`}
                            placeholder="Keep current or choose new…"
                            value={d.targetAccountId}
                            onChange={(val) => {
                              updateDraft(it.id, { targetAccountId: val });
                              if (val && !selection.has(it.id)) {
                                selection.setSelected((prev) => new Set(prev).add(it.id));
                              }
                            }}
                            choices={accountChoices.filter((c) => c.id !== it.accountId)}
                            accounts={accounts}
                            onAccountCreated={(a) =>
                              setAccounts((prev) => [
                                ...prev,
                                { id: a.id, code: a.code, name: a.name, type: a.type, subtype: a.subtype, isActive: a.isActive },
                              ])
                            }
                          />
                        ) : (
                          <div className="flex items-center gap-1 text-[11px] text-navy/50 pt-1">
                            <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            <span>{it.blockReason || 'Cannot reclassify account'}</span>
                          </div>
                        )}
                      </Td>
                      <Td className="whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1.5">
                          <Badge tone={badge.tone}>{badge.label}</Badge>
                          <div className="flex items-center gap-1">
                            {d.dirty && (
                              <button
                                type="button"
                                disabled={savingId === it.id}
                                onClick={() => void saveSingleRow(it)}
                                className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-semibold text-electric hover:bg-electric/10"
                                title="Save question & answer"
                              >
                                <Save className="h-3 w-3" aria-hidden="true" />
                                Save
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={savingId === it.id}
                              onClick={() => void removeTickmark(it)}
                              className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] text-navy/45 hover:bg-rose-50 hover:text-rose-600"
                              title="Remove tickmark"
                            >
                              <Trash2 className="h-3 w-3" aria-hidden="true" />
                            </button>
                          </div>
                        </div>
                      </Td>
                    </Tr>
                  );
                })}
              </tbody>
            </Table>
          </div>
        )}
      </Card>

      {/* Sticky Apply & Reclassify action bar */}
      {selectedItems.length > 0 && (
        <div className="sticky bottom-3 z-30 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-electric/30 bg-white/95 p-4 shadow-xl backdrop-blur print-hidden">
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className="inline-flex items-center gap-1.5 font-bold text-navy">
              <CheckCircle2 className="h-4 w-4 text-electric" aria-hidden="true" />
              {selectedItems.length} item{selectedItems.length === 1 ? '' : 's'} selected
            </span>
            {selectedReclassCount > 0 && (
              <Badge tone="info">
                {selectedReclassCount} to reclassify → Adjusted
              </Badge>
            )}
            <button
              type="button"
              onClick={selection.clear}
              className="text-xs text-navy/55 underline hover:text-navy"
            >
              Clear selection
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              loading={exporting === 'pdf'}
              onClick={() => void exportPacket('pdf')}
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              Export Selected PDF
            </Button>
            <Button
              loading={applying}
              disabled={selectedLineCount === 0}
              onClick={() => void applySelected()}
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              Apply &amp; Reclassify Selected ({selectedLineCount})
            </Button>
          </div>
        </div>
      )}

      <Modal
        open={pasteModalOpen}
        onClose={() => !importingCsv && setPasteModalOpen(false)}
        title="Import Client Answers from CSV"
        size="lg"
        confirmChanges={false}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={() => csvFileInputRef.current?.click()}
              disabled={importingCsv}
            >
              <Upload className="h-4 w-4" aria-hidden="true" />
              Choose .csv File…
            </Button>
            <Button
              variant="secondary"
              onClick={() => setPasteModalOpen(false)}
              disabled={importingCsv}
            >
              Cancel
            </Button>
            <Button
              loading={importingCsv}
              disabled={!pasteCsvText.trim()}
              onClick={() => void importCsvText(pasteCsvText)}
            >
              Import Answers
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-navy/70">
            Paste the CSV returned by your client (with <strong>Client Answer</strong> and optional{' '}
            <strong>Suggested Account</strong> filled in) or pick the <code>.csv</code> file. Matched
            questions stay open for your review and auto-select so you can apply &amp; reclassify in one click.
          </p>
          <textarea
            rows={10}
            value={pasteCsvText}
            onChange={(e) => setPasteCsvText(e.target.value)}
            placeholder="Date,Type,Num,Payee,Memo,Current Account,Amount,Status,Question,Client Answer,Suggested Account,Tickmark ID"
            aria-label="Paste client questions CSV text"
            className="w-full rounded-lg border border-slate-200 bg-white p-3 font-mono text-xs text-navy placeholder:text-navy/40 outline-none focus:border-electric focus:ring-2 focus:ring-electric/20"
          />
        </div>
      </Modal>

      <EntryDetailModal
        entryId={peekEntryId}
        back="/accountant/client-questions"
        onMutated={() => void load()}
        onClose={() => setPeekEntryId(null)}
      />
    </main>
  );
}
