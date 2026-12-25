'use client';

/**
 * Bank rules (team bankrules) — QB "Bank Feeds Rules", plus rules the app learns by itself.
 *
 *  - Learned offers at the top: "Always categorize SHELL OIL as Fuel?" (one click to create).
 *  - The rules list in the order they are checked: move up / down, switch on / off, edit, test,
 *    delete. The first matching rule wins.
 *  - Editor: conditions (up to five text conditions joined by all / any, each contains / doesn't
 *    contain / starts with / ends with / is exactly / pattern; money in / out, amount equals or
 *    between, bank account) → actions (account or a split by %, class, payee, memo) → mode
 *    (suggest for review, or add automatically). "Test" shows which recent bank lines the rule
 *    would catch before saving. The editor itself is components/BankRuleEditor.tsx, which the
 *    bank review screen opens too ("Create rule" on a bank line).
 *  - Export / Import: every rule as a spreadsheet (CSV or Excel) to read and tidy in Excel or to
 *    move to another company; Import shows what each row would do before anything is saved.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { ArrowDown, ArrowUp, Download, FlaskConical, Plus, SlidersHorizontal, Sparkles, Trash2, Upload } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfirmDialog,
  EmptyState,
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
  toast,
} from '@/components/ui';
import LoadFailed from '@/components/LoadFailed';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { formatDate } from '@/lib/dates';
import {
  BankRuleDialog,
  FIELD_LABEL,
  OPERATOR_LABEL,
  conditionsOf,
  draftFromRule,
  emptyDraft,
  type Account,
  type BankAccount,
  type ClassRow,
  type Draft,
  type Rule,
} from '@/components/BankRuleEditor';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Offer {
  pattern: string;
  direction: 'in' | 'out';
  accountId: string;
  accountName: string;
  className: string | null;
  payee: string | null;
  count: number;
  question: string;
}


// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

export default function BankRulesPage() {
  const [rules, setRules] = useState<Rule[]>([]);
  const [offers, setOffers] = useState<Offer[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [classList, setClassList] = useState<ClassRow[]>([]);
  const [bankAccounts, setBankAccounts] = useState<BankAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [ruleFilter, setRuleFilter] = useState<'all' | 'active' | 'off' | 'auto' | 'suggest'>('all');

  /** The rule open in the editor; `test` runs "Test on recent lines" as it opens. */
  const [editing, setEditing] = useState<{ draft: Draft; test: boolean } | null>(null);
  const [toDelete, setToDelete] = useState<Rule | null>(null);
  const [transfer, setTransfer] = useState<'export' | 'import' | null>(null);

  const acctName = useMemo(() => new Map(accounts.map((a) => [a.id, `${a.code} — ${a.name}`])), [accounts]);
  const className = useMemo(() => new Map(classList.map((c) => [c.id, c.name])), [classList]);
  const bankName = useMemo(
    () => new Map(bankAccounts.map((b) => [b.id, `${b.bankName}${b.accountNumber ? ` (…${b.accountNumber.slice(-4)})` : ''}`])),
    [bankAccounts],
  );

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const [r, o] = await Promise.all([
        api.get<{ rules: Rule[] }>('/api/bank-rules'),
        api.get<{ offers: Offer[] }>('/api/bank-rules/offers').catch(() => ({ offers: [] as Offer[] })),
      ]);
      setRules(r.rules);
      setOffers(o.offers);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Could not load rules.';
      setLoadError(msg);
      toast(msg, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    api.get<Account[]>('/api/accounts').then(setAccounts).catch(() => toast('Could not load accounts.', 'danger'));
    api.get<ClassRow[]>('/api/classes').then(setClassList).catch(() => setClassList([]));
    api.get<BankAccount[]>('/api/bank-accounts').then(setBankAccounts).catch(() => setBankAccounts([]));
  }, [load]);

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    try {
      await fn();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Something went wrong.', 'danger');
    } finally {
      setBusy(null);
    }
  }

  const move = (index: number, delta: -1 | 1) =>
    run(`move-${index}`, async () => {
      const ids = rules.map((r) => r.id);
      const j = index + delta;
      if (j < 0 || j >= ids.length) return;
      [ids[index], ids[j]] = [ids[j], ids[index]];
      const res = await api.post<{ rules: Rule[] }>('/api/bank-rules/reorder', { orderedIds: ids });
      setRules(res.rules);
    });

  const toggle = (r: Rule) =>
    run(`toggle-${r.id}`, async () => {
      const updated = await api.put<Rule>(`/api/bank-rules/${r.id}`, { enabled: !r.enabled, expectedUpdatedAt: r.updatedAt });
      setRules((prev) => prev.map((x) => (x.id === r.id ? updated : x)));
      toast(updated.enabled ? `"${r.name}" is on.` : `"${r.name}" is off — it will not be used.`, 'success');
    });

  const acceptOffer = (o: Offer, mode: 'suggest' | 'auto') =>
    run(`offer-${o.pattern}-${o.direction}-${o.accountId}`, async () => {
      await api.post('/api/bank-rules/offers', { action: 'accept', pattern: o.pattern, accountId: o.accountId, direction: o.direction, mode });
      toast(`Rule created: ${o.pattern} → ${o.accountName}.`, 'success');
      await load();
    });

  const dismissOffer = (o: Offer) =>
    run(`offer-${o.pattern}-${o.direction}-${o.accountId}`, async () => {
      await api.post('/api/bank-rules/offers', { action: 'dismiss', pattern: o.pattern, accountId: o.accountId, direction: o.direction });
      setOffers((prev) => prev.filter((x) => !(x.pattern === o.pattern && x.direction === o.direction && x.accountId === o.accountId)));
    });

  async function confirmDelete() {
    if (!toDelete) return;
    const r = toDelete;
    await run(`delete-${r.id}`, async () => {
      await api.del(`/api/bank-rules/${r.id}`);
      toast(`Rule "${r.name}" deleted.`, 'success');
      setToDelete(null);
      await load();
    });
  }

  // ------------------------------------------------------------------
  // Summaries
  // ------------------------------------------------------------------

  function conditionSummary(r: Rule): string {
    const parts: string[] = [];
    const conds = conditionsOf(r).map((c) =>
      c.field === 'amount' ? `Amount is ${c.value}` : `${FIELD_LABEL[c.field]} ${OPERATOR_LABEL[c.operator] ?? c.operator} “${c.value}”`,
    );
    if (conds.length > 0) parts.push(conds.join(r.conditionJoin === 'any' ? ' or ' : ' and '));
    if (r.direction === 'in') parts.push('Money in');
    if (r.direction === 'out') parts.push('Money out');
    if (r.amountMin && r.amountMax && r.amountMin === r.amountMax) parts.push(`Amount ${formatCurrency(r.amountMin)}`);
    else if (r.amountMin && r.amountMax) parts.push(`${formatCurrency(r.amountMin)}–${formatCurrency(r.amountMax)}`);
    else if (r.amountMin) parts.push(`At least ${formatCurrency(r.amountMin)}`);
    else if (r.amountMax) parts.push(`Up to ${formatCurrency(r.amountMax)}`);
    if (r.bankAccountId) parts.push(`Only ${bankName.get(r.bankAccountId) ?? 'one bank account'}`);
    return parts.join(' · ') || 'Every line';
  }

  function actionSummary(r: Rule): string {
    const parts: string[] = [];
    if (r.splits && r.splits.length > 0) {
      parts.push(
        'Split: ' + r.splits.map((s) => `${s.percent}% ${acctName.get(s.accountId) ?? '?'}`).join(' / '),
      );
    } else if (r.setAccountId) {
      parts.push(acctName.get(r.setAccountId) ?? 'Account');
    }
    if (r.setClassId) parts.push(`Class ${className.get(r.setClassId) ?? '?'}`);
    if (r.setPayee) parts.push(`Payee ${r.setPayee}`);
    if (r.setMemo) parts.push(`Memo “${r.setMemo}”`);
    return parts.join(' · ');
  }

  const isFiltered = Boolean(search.trim()) || ruleFilter !== 'all';
  const ruleIndexById = useMemo(() => new Map(rules.map((r, i) => [r.id, i])), [rules]);
  const filteredRules = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rules.filter((r) => {
      if (ruleFilter === 'active' && !r.enabled) return false;
      if (ruleFilter === 'off' && r.enabled) return false;
      if (ruleFilter === 'auto' && r.mode !== 'auto') return false;
      if (ruleFilter === 'suggest' && r.mode !== 'suggest') return false;
      if (!q) return true;
      const haystack = [
        r.name,
        conditionSummary(r),
        actionSummary(r),
        r.setPayee ?? '',
        r.setMemo ?? '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [rules, ruleFilter, search, acctName, className, bankName]); // eslint-disable-line react-hooks/exhaustive-deps

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader
        title="Bank rules"
        icon={SlidersHorizontal}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="secondary" onClick={() => setTransfer('import')}>
              <Upload className="h-4 w-4" /> Import
            </Button>
            <Button variant="secondary" disabled={rules.length === 0} onClick={() => setTransfer('export')}>
              <Download className="h-4 w-4" /> Export
            </Button>
            <Button onClick={() => setEditing({ draft: emptyDraft(), test: false })}>
              <Plus className="h-4 w-4" /> New rule
            </Button>
          </div>
        }
      />

      <p className="text-sm text-navy/60 mb-6 max-w-3xl">
        A rule says where a bank line goes, for example “anything that contains SHELL goes to Fuel”. Rules are
        checked from the top down and the first one that fits is used. A rule can just <strong>suggest</strong> the
        account on the{' '}
        <Link href="/bank-review" className="text-electric underline">
          review screen
        </Link>{' '}
        or <strong>add the line automatically</strong>. <strong>Export</strong> saves every rule as a spreadsheet you can
        tidy in Excel and bring back with <strong>Import</strong>.
      </p>

      {offers.length > 0 && (
        <Card className="p-6 mb-6">
          <h2 className="text-lg font-bold text-navy mb-1 flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-electric" aria-hidden="true" /> Rules we can make for you
          </h2>
          <p className="text-sm text-navy/50 mb-4">You put these bank lines in the same place more than once.</p>
          <ul className="divide-y divide-slate-100">
            {offers.map((o) => {
              const key = `offer-${o.pattern}-${o.direction}-${o.accountId}`;
              return (
                <li key={`${o.pattern}|${o.direction}|${o.accountId}`} className="py-3 flex flex-wrap items-center gap-3">
                  <div className="flex-1 min-w-[240px]">
                    <div className="text-sm font-semibold text-navy">{o.question}</div>
                    <div className="text-xs text-navy/50">
                      You chose this {o.count} times · money {o.direction === 'in' ? 'in' : 'out'}
                      {o.payee ? ` · payee ${o.payee}` : ''}
                    </div>
                  </div>
                  <Button size="sm" loading={busy === key} onClick={() => acceptOffer(o, 'suggest')}>
                    Yes, suggest it
                  </Button>
                  <Button size="sm" variant="secondary" disabled={busy === key} onClick={() => acceptOffer(o, 'auto')}>
                    Yes, add automatically
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy === key} onClick={() => dismissOffer(o)}>
                    No thanks
                  </Button>
                </li>
              );
            })}
          </ul>
        </Card>
      )}

      <Card className="p-6">
        <h2 className="text-lg font-bold text-navy mb-4">Your rules ({rules.length})</h2>
        {!loading && !loadError && rules.length > 0 && (
          <div className="mb-4 flex flex-wrap items-center gap-3" data-filter-form="">
            <SearchInput
              id="bank-rules-search"
              aria-label="Search bank rules"
              placeholder="Search rules by name, condition, account, or payee…"
              value={search}
              onChange={setSearch}
            />
            <div className="inline-flex flex-wrap items-center gap-1" role="group" aria-label="Filter rules by status or mode">
              {(
                [
                  ['all', 'All'],
                  ['active', 'Active'],
                  ['off', 'Off'],
                  ['auto', 'Auto-add'],
                  ['suggest', 'Suggest'],
                ] as const
              ).map(([val, label]) => (
                <Button
                  key={val}
                  type="button"
                  size="sm"
                  variant={ruleFilter === val ? 'primary' : 'secondary'}
                  onClick={() => setRuleFilter(val)}
                >
                  {label}
                </Button>
              ))}
            </div>
            {isFiltered && (
              <span className="text-xs text-navy/50">
                Showing {filteredRules.length} of {rules.length}
              </span>
            )}
          </div>
        )}
        {loading ? (
          <div className="py-10 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        ) : loadError && rules.length === 0 ? (
          <LoadFailed message={loadError} onRetry={load} retrying={loading} />
        ) : rules.length === 0 ? (
          <EmptyState
            icon={SlidersHorizontal}
            title="No rules yet"
            message="Create one, or keep categorizing on the review screen — when you repeat a choice we will offer to make the rule for you."
            action={
              <Button onClick={() => setEditing({ draft: emptyDraft(), test: false })}>
                <Plus className="h-4 w-4" /> New rule
              </Button>
            }
          />
        ) : filteredRules.length === 0 ? (
          <div className="py-10 text-center text-sm text-navy/50">
            No bank rules match your filter.{' '}
            <button
              type="button"
              className="font-medium text-electric hover:underline"
              onClick={() => {
                setSearch('');
                setRuleFilter('all');
              }}
            >
              Clear filters
            </button>
          </div>
        ) : (
          <Table>
            <thead>
              <Tr>
                <Th>Order</Th>
                <Th>When a bank line…</Th>
                <Th>Then put it in…</Th>
                <Th>How</Th>
                <Th numeric>Used</Th>
                <Th>On</Th>
                <Th>Actions</Th>
              </Tr>
            </thead>
            <tbody>
              {filteredRules.map((r) => {
                const i = ruleIndexById.get(r.id) ?? 0;
                return (
                <Tr key={r.id} className={r.enabled ? undefined : 'opacity-60'}>
                  <Td className="whitespace-nowrap">
                    <span className="text-sm font-semibold text-navy mr-2">{i + 1}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Move "${r.name}" up`}
                      title={isFiltered ? 'Clear search/filter to reorder rules' : undefined}
                      disabled={isFiltered || i === 0 || busy !== null}
                      onClick={() => move(i, -1)}
                    >
                      <ArrowUp className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Move "${r.name}" down`}
                      title={isFiltered ? 'Clear search/filter to reorder rules' : undefined}
                      disabled={isFiltered || i === rules.length - 1 || busy !== null}
                      onClick={() => move(i, 1)}
                    >
                      <ArrowDown className="h-4 w-4" />
                    </Button>
                  </Td>
                  <Td>
                    <div className="text-sm font-semibold text-navy">
                      {r.name} {r.learned && <Badge tone="info">Learned</Badge>}
                    </div>
                    <div className="text-xs text-navy/60">{conditionSummary(r)}</div>
                  </Td>
                  <Td className="text-sm">{actionSummary(r)}</Td>
                  <Td>
                    {r.mode === 'auto' ? <Badge tone="success">Adds automatically</Badge> : <Badge tone="neutral">Suggests</Badge>}
                  </Td>
                  <Td numeric className="text-sm">
                    <span title={r.lastAppliedAt ? `Last used ${formatDate(r.lastAppliedAt)}` : 'Not used yet'}>{r.appliedCount}</span>
                  </Td>
                  <Td>
                    <label className="inline-flex items-center gap-2 text-sm cursor-pointer">
                      <input
                        type="checkbox"
                        role="switch"
                        aria-checked={r.enabled}
                        aria-label={`Use rule "${r.name}"`}
                        checked={r.enabled}
                        disabled={busy === `toggle-${r.id}`}
                        onChange={() => toggle(r)}
                        className="h-4 w-4 accent-electric"
                      />
                      {r.enabled ? 'On' : 'Off'}
                    </label>
                  </Td>
                  <Td className="whitespace-nowrap">
                    <Button variant="secondary" size="sm" onClick={() => setEditing({ draft: draftFromRule(r), test: false })}>
                      Edit
                    </Button>{' '}
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label={`Test rule "${r.name}" on recent bank lines`}
                      onClick={() => setEditing({ draft: draftFromRule(r), test: true })}
                    >
                      <FlaskConical className="h-4 w-4" /> Test
                    </Button>
                    <Button variant="ghost" size="sm" aria-label={`Delete rule "${r.name}"`} onClick={() => setToDelete(r)}>
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </Td>
                </Tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      {editing && (
        <BankRuleDialog
          initial={editing.draft}
          testOnOpen={editing.test}
          accounts={accounts.filter((a) => a.isActive !== false)}
          classList={classList.filter((c) => c.isActive !== false)}
          bankAccounts={bankAccounts}
          onSaved={() => {
            setEditing(null);
            load();
          }}
          onClose={() => setEditing(null)}
        />
      )}

      {transfer === 'export' && <ExportRules count={rules.length} onClose={() => setTransfer(null)} />}
      {transfer === 'import' && (
        <ImportRules
          onClose={() => setTransfer(null)}
          onDone={() => {
            setTransfer(null);
            load();
          }}
        />
      )}

      <ConfirmDialog
        open={!!toDelete}
        title="Delete rule?"
        message={toDelete ? `"${toDelete.name}" will no longer be used. Transactions it already categorized stay as they are.` : undefined}
        confirmLabel="Delete rule"
        tone="danger"
        loading={!!toDelete && busy === `delete-${toDelete.id}`}
        onConfirm={confirmDelete}
        onClose={() => setToDelete(null)}
      />
    </main>
  );
}

// ---------------------------------------------------------------------------
// Export / import (rules as a spreadsheet)
// ---------------------------------------------------------------------------

type ImportAction = 'create' | 'update' | 'unchanged' | 'skip' | 'error';
type OnSameName = 'update' | 'skip' | 'add';

interface ImportRow {
  line: number;
  name: string;
  action: ImportAction;
  problems: string[];
  when: string;
  then: string;
  mode: 'suggest' | 'auto' | null;
}

interface ImportPreview {
  dryRun: boolean;
  rows: ImportRow[];
  counts: Record<ImportAction, number>;
  autoCount: number;
  reordered: boolean;
}

const ACTION_LABEL: Record<ImportAction, string> = {
  create: 'New rule',
  update: 'Changes a rule',
  unchanged: 'No change',
  skip: 'Left alone',
  error: 'Cannot import',
};
const ACTION_TONE: Record<ImportAction, 'success' | 'info' | 'neutral' | 'danger'> = {
  create: 'success',
  update: 'info',
  unchanged: 'neutral',
  skip: 'neutral',
  error: 'danger',
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The chosen file as the import route takes it: CSV text, or an Excel workbook in base64. */
async function readRuleFile(file: File): Promise<{ csv?: string; xlsxBase64?: string }> {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { xlsxBase64: btoa(binary) };
  }
  return { csv: await file.text() };
}

function ExportRules({ count, onClose }: { count: number; onClose: () => void }) {
  const download = (format: 'xlsx' | 'csv') => {
    window.open(`/api/bank-rules/export?format=${format}`, '_blank', 'noopener');
    onClose();
  };
  return (
    <Modal
      open
      onClose={onClose}
      title="Export bank rules"
      confirmChanges={false}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="secondary" onClick={() => download('csv')}>
            <Download className="h-4 w-4" /> CSV
          </Button>
          <Button onClick={() => download('xlsx')}>
            <Download className="h-4 w-4" /> Excel
          </Button>
        </>
      }
    >
      <div className="space-y-3 text-sm text-navy/70">
        <p>
          Saves {count === 1 ? 'your 1 rule' : `all ${count} of your rules`} as a spreadsheet, one row per rule, in the order they are
          checked. Each condition reads across three columns, for example{' '}
          <span className="font-mono text-navy">Description or payee | contains | AMAZON</span>.
        </p>
        <p>
          Sort and filter it to find rules that overlap, edit the rows, then bring the file back with <strong>Import</strong>. The same
          file also carries your rules to another company.
        </p>
        <p className="text-xs text-navy/50">
          Choose Excel if you will edit the file in Excel: a CSV file opened there can turn text such as “1/2” into a date.
        </p>
      </div>
    </Modal>
  );
}

function ImportRules({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [onSameName, setOnSameName] = useState<OnSameName>('update');
  const [useFileOrder, setUseFileOrder] = useState(true);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [saving, setSaving] = useState(false);

  // Every change of file or option asks the server again what would happen. Nothing is saved.
  useEffect(() => {
    if (!file) {
      setPreview(null);
      setError(null);
      return;
    }
    let stale = false;
    setReading(true);
    setError(null);
    (async () => {
      try {
        const body = await readRuleFile(file);
        const res = await api.post<ImportPreview>('/api/bank-rules/import', { ...body, dryRun: true, onSameName, useFileOrder });
        if (!stale) setPreview(res);
      } catch (err) {
        if (stale) return;
        setPreview(null);
        setError(err instanceof ApiError ? err.message : 'Could not read the file.');
      } finally {
        if (!stale) setReading(false);
      }
    })();
    return () => {
      stale = true;
    };
  }, [file, onSameName, useFileOrder]);

  const toSave = preview ? preview.counts.create + preview.counts.update : 0;
  const canSave = !!preview && !reading && (toSave > 0 || preview.reordered);

  async function save() {
    if (!file || !preview) return;
    setSaving(true);
    try {
      const body = await readRuleFile(file);
      const res = await api.post<ImportPreview>('/api/bank-rules/import', { ...body, onSameName, useFileOrder });
      const parts = [
        res.counts.create > 0 ? `${plural(res.counts.create, 'rule')} added` : '',
        res.counts.update > 0 ? `${plural(res.counts.update, 'rule')} changed` : '',
        res.counts.create + res.counts.update === 0 && res.reordered ? 'Rule order changed' : '',
        res.counts.error > 0 ? `${plural(res.counts.error, 'row')} left out` : '',
      ].filter(Boolean);
      toast(`${parts.join(', ')}.`, res.counts.error > 0 ? 'info' : 'success');
      onDone();
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Could not import the rules.', 'danger');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      title="Import bank rules"
      size="xl"
      confirmChanges={false}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!canSave} loading={saving} onClick={save}>
            {toSave > 0 ? `Import ${plural(toSave, 'rule')}` : preview?.reordered ? 'Use the file’s order' : 'Import'}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <p className="text-sm text-navy/70">
          Choose a bank rules spreadsheet (.xlsx or .csv) with the columns <strong>Export</strong> writes. You see what every row will do
          before anything is saved.
        </p>
        <div>
          <Label htmlFor="rules-file">Rules file</Label>
          <input
            id="rules-file"
            type="file"
            accept=".csv,.xlsx"
            className="block w-full text-sm text-navy file:mr-3 file:rounded-lg file:border file:border-slate-200 file:bg-white file:px-3 file:py-1.5 file:text-sm file:font-medium file:text-navy"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <Label htmlFor="rules-same-name">When a rule with the same name is already here</Label>
            <Select id="rules-same-name" value={onSameName} onChange={(e) => setOnSameName(e.target.value as OnSameName)}>
              <option value="update">Change that rule to match the file</option>
              <option value="skip">Leave that rule alone</option>
              <option value="add">Add as new rules</option>
            </Select>
          </div>
          <label className="flex items-start gap-2 text-sm sm:pt-6">
            <input
              type="checkbox"
              className="mt-0.5 h-4 w-4 accent-electric"
              checked={useFileOrder}
              onChange={(e) => setUseFileOrder(e.target.checked)}
            />
            <span>
              Check the rules in the file’s order
              <span className="block text-xs text-navy/50">They go ahead of rules that are not in the file. The first rule that fits wins.</span>
            </span>
          </label>
        </div>

        {reading && (
          <div className="py-6 flex justify-center">
            <Spinner className="text-electric" />
          </div>
        )}
        {error && (
          <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </p>
        )}

        {preview && !reading && (
          <section aria-live="polite" className="space-y-3">
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <Badge tone="success">{preview.counts.create} new</Badge>
              <Badge tone="info">{preview.counts.update} changed</Badge>
              <Badge tone="neutral">{preview.counts.unchanged + preview.counts.skip} not changed</Badge>
              {preview.counts.error > 0 && <Badge tone="danger">{preview.counts.error} cannot be imported</Badge>}
            </div>
            {preview.autoCount > 0 && (
              <p className="rounded-lg border border-yellow-200 bg-yellow-50 px-3 py-2 text-sm text-yellow-900">
                {plural(preview.autoCount, 'rule')} in this file {preview.autoCount === 1 ? 'adds' : 'add'} matching bank lines to your books
                automatically, without asking. Check {preview.autoCount === 1 ? 'it' : 'them'} below (marked “Adds automatically”).
              </p>
            )}
            {preview.reordered && (
              <p className="text-sm text-navy/60">The order your rules are checked in will change to the file’s order.</p>
            )}
            {preview.counts.error > 0 && (
              <p className="text-sm text-navy/60">
                Rows that cannot be imported are left out; the rest are imported. Fix them in the file and import it again any time.
              </p>
            )}
            <div className="max-h-[45vh] overflow-auto rounded-lg border border-slate-200">
              <Table>
                <thead>
                  <Tr>
                    <Th>Line</Th>
                    <Th>Rule</Th>
                    <Th>When a bank line…</Th>
                    <Th>Then put it in…</Th>
                    <Th>What happens</Th>
                  </Tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <Tr key={r.line}>
                      <Td className="text-sm text-navy/60">{r.line}</Td>
                      <Td className="text-sm font-semibold text-navy">{r.name || '(no name)'}</Td>
                      <Td className="text-sm">{r.when}</Td>
                      <Td className="text-sm">
                        {r.then}
                        {r.mode === 'auto' && (
                          <div>
                            <Badge tone="success">Adds automatically</Badge>
                          </div>
                        )}
                      </Td>
                      <Td className="text-sm">
                        <Badge tone={ACTION_TONE[r.action]}>{ACTION_LABEL[r.action]}</Badge>
                        {r.problems.map((p, i) => (
                          <div key={i} className={r.action === 'error' ? 'mt-1 text-xs text-red-700' : 'mt-1 text-xs text-navy/50'}>
                            {p}
                          </div>
                        ))}
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            </div>
          </section>
        )}
      </div>
    </Modal>
  );
}
