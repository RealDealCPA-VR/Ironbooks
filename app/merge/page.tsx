'use client';

/**
 * Merge Duplicates & Smart Duplicate Finder page — /merge
 *
 * Tab 1 ("Manual Merge"): Classic QuickBooks-parity merge for customer, vendor, GL account,
 * item, class, employee, or other name.
 * Tab 2 ("Smart Duplicate Finder"): Automatically clusters near-duplicate vendors, customers,
 * and accounts (e.g. "AMZN Mktp US" + "Amazon.com, Inc.") with similarity scores and
 * transaction counts, supporting 1-click Merge and Batch Merge via Ironbooks' merge services.
 */
import { useEffect, useState, useCallback, useMemo } from 'react';
import { GitMerge, AlertTriangle, Sparkles, Check, RefreshCw } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  Label,
  Select,
  PageHeader,
  Modal,
  Spinner,
  toast,
} from '@/components/ui';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import type { DuplicateCluster, DuplicateEntityType, FindDuplicatesResult } from '@/lib/services/lists/duplicateFinder';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface Customer {
  id: string;
  displayName: string;
  companyName: string | null;
  isActive: boolean;
}

interface Vendor {
  id: string;
  displayName: string;
  companyName: string | null;
  isActive: boolean;
}

interface GLAccount {
  id: string;
  code: string;
  name: string;
  type: string;
  isActive: boolean;
}

type RecordType = 'customer' | 'vendor' | 'account' | 'item' | 'class' | 'employee' | 'other_name';

const TYPE_LABEL: Record<RecordType, string> = {
  customer: 'customer',
  vendor: 'vendor',
  account: 'account',
  item: 'item',
  class: 'class',
  employee: 'employee',
  other_name: 'other name',
};

const TYPE_PLURAL: Record<RecordType, string> = {
  customer: 'Customers',
  vendor: 'Vendors',
  account: 'Accounts',
  item: 'Items',
  class: 'Classes',
  employee: 'Employees',
  other_name: 'Other Names',
};

const EXTRA_SOURCES: Partial<Record<RecordType, { url: string; pick: (data: unknown) => RecordOption[] }>> = {
  item: {
    url: '/api/items',
    pick: (d) =>
      ((d as { items: Array<{ id: string; name: string; type: string }> }).items ?? []).map((i) => ({
        id: i.id,
        label: `${i.name} (${i.type.replace('_', ' ')})`,
        accountType: i.type,
      })),
  },
  class: {
    url: '/api/classes',
    pick: (d) => ((d as Array<{ id: string; name: string; isActive: boolean }>) ?? []).filter((c) => c.isActive).map((c) => ({ id: c.id, label: c.name })),
  },
  employee: {
    url: '/api/employees',
    pick: (d) =>
      ((d as Array<{ id: string; firstName: string; lastName: string; isActive: boolean }>) ?? [])
        .filter((e) => e.isActive)
        .map((e) => ({ id: e.id, label: `${e.firstName} ${e.lastName}` })),
  },
  other_name: {
    url: '/api/lists/other-names',
    pick: (d) => ((d as { entries: Array<{ id: string; name: string }> }).entries ?? []).map((o) => ({ id: o.id, label: o.name })),
  },
};

interface MergeResult {
  deactivatedId: string;
  reassigned: Record<string, number>;
  newBalance?: string;
}

interface RecordOption {
  id: string;
  label: string;
  accountType?: string;
}

// ---------------------------------------------------------------------------
// Confirm dialog
// ---------------------------------------------------------------------------

function ConfirmMergeModal({
  open,
  onClose,
  onConfirm,
  type,
  fromName,
  toName,
  merging,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: () => void;
  type: RecordType;
  fromName: string;
  toName: string;
  merging: boolean;
}) {
  const entity = TYPE_LABEL[type];
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Confirm Merge"
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={merging}>
            Cancel
          </Button>
          <Button variant="danger" onClick={onConfirm} loading={merging}>
            Yes, Merge
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="flex items-start gap-3 rounded-lg bg-red-50 border border-red-200 px-4 py-3">
          <AlertTriangle className="h-5 w-5 text-red-500 mt-0.5 shrink-0" />
          <div className="text-sm text-red-700">
            <p className="font-semibold mb-1">This action cannot be undone.</p>
            <p>
              All documents belonging to the <strong>From</strong> {entity} will be permanently
              reassigned to the <strong>To</strong> {entity}. The From {entity} will be
              deactivated.
            </p>
          </div>
        </div>

        <div className="rounded-lg border border-slate-200 overflow-hidden text-sm">
          <div className="grid grid-cols-2 divide-x divide-slate-200">
            <div className="p-4 bg-red-50/50">
              <p className="text-xs font-semibold text-red-600 uppercase tracking-wide mb-1">
                From (will be deactivated)
              </p>
              <p className="font-medium text-navy">{fromName}</p>
            </div>
            <div className="p-4 bg-emerald/10">
              <p className="text-xs font-semibold text-emerald uppercase tracking-wide mb-1">
                To (master record)
              </p>
              <p className="font-medium text-navy">{toName}</p>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------------------
// Result summary
// ---------------------------------------------------------------------------

function ResultSummary({ result, type }: { result: MergeResult; type: RecordType }) {
  const entries = Object.entries(result.reassigned).filter(([, count]) => count > 0);
  return (
    <div className="rounded-lg border border-emerald/30 bg-emerald/10 px-4 py-3 text-sm text-emerald space-y-1">
      <p className="font-semibold">Merge complete.</p>
      {entries.length > 0 ? (
        <ul className="list-disc list-inside space-y-0.5">
          {entries.map(([key, count]) => (
            <li key={key}>
              {count} {key.replace(/([A-Z])/g, ' $1').toLowerCase()} reassigned
            </li>
          ))}
        </ul>
      ) : (
        <p>No linked documents found — {type} deactivated with nothing to reassign.</p>
      )}
      {result.newBalance !== undefined && (
        <p>
          Surviving account balance recomputed: <strong>{formatCurrency(result.newBalance)}</strong>
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main page
// ---------------------------------------------------------------------------

export default function MergePage() {
  const [activeTab, setActiveTab] = useState<'manual' | 'smart'>('smart');

  // Manual merge state
  const [recordType, setRecordType] = useState<RecordType>('customer');
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [glAccounts, setGlAccounts] = useState<GLAccount[]>([]);
  const [loading, setLoading] = useState(false);

  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');

  const [showConfirm, setShowConfirm] = useState(false);
  const [merging, setMerging] = useState(false);
  const [lastResult, setLastResult] = useState<MergeResult | null>(null);
  const [extraRecords, setExtraRecords] = useState<RecordOption[]>([]);

  // Smart Duplicate Finder state
  const [dupTypeFilter, setDupTypeFilter] = useState<'all' | DuplicateEntityType>('all');
  const [dupLoading, setDupLoading] = useState(false);
  const [dupData, setDupData] = useState<FindDuplicatesResult | null>(null);
  const [masterOverrides, setMasterOverrides] = useState<Record<string, string>>({});
  const [selectedClusters, setSelectedClusters] = useState<Set<string>>(new Set());
  const [smartMergingId, setSmartMergingId] = useState<string | null>(null);
  const [batchMerging, setBatchMerging] = useState(false);

  const fetchExtra = useCallback(async (type: RecordType) => {
    const src = EXTRA_SOURCES[type];
    if (!src) return;
    setLoading(true);
    try {
      setExtraRecords(src.pick(await api.get<unknown>(src.url)));
    } catch {
      toast(`Failed to load ${TYPE_PLURAL[type].toLowerCase()}.`, 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchCustomers = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.get<Customer[]>('/api/customers');
      setCustomers(data);
    } catch {
      toast('Failed to load customers.', 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchVendors = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.get<Vendor[]>('/api/vendors');
      setVendors(data);
    } catch {
      toast('Failed to load vendors.', 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchGlAccounts = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api.get<GLAccount[]>('/api/accounts');
      setGlAccounts(data.filter((a) => a.isActive));
    } catch {
      toast('Failed to load accounts.', 'danger');
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchDuplicates = useCallback(async (filter: 'all' | DuplicateEntityType = dupTypeFilter) => {
    setDupLoading(true);
    try {
      const res = await api
        .get<FindDuplicatesResult>(`/api/lists/duplicates?type=${encodeURIComponent(filter)}`)
        .catch(() => null);
      setDupData(res);
      setSelectedClusters(new Set());
    } finally {
      setDupLoading(false);
    }
  }, [dupTypeFilter]);

  useEffect(() => {
    void fetchCustomers();
    void fetchVendors();
    void fetchGlAccounts();
  }, [fetchCustomers, fetchVendors, fetchGlAccounts]);

  useEffect(() => {
    void fetchDuplicates(dupTypeFilter);
  }, [dupTypeFilter, fetchDuplicates]);

  useEffect(() => {
    setFromId('');
    setToId('');
    setLastResult(null);
    setExtraRecords([]);
    void fetchExtra(recordType);
  }, [recordType, fetchExtra]);

  const records: RecordOption[] = EXTRA_SOURCES[recordType]
    ? extraRecords
    : recordType === 'account'
      ? glAccounts.map((a) => ({
          id: a.id,
          label: `${a.code} · ${a.name} (${a.type})`,
          accountType: a.type,
        }))
      : (recordType === 'customer' ? customers : vendors).map((r) => ({
          id: r.id,
          label:
            r.companyName && r.companyName !== r.displayName
              ? `${r.displayName} — ${r.companyName}`
              : r.displayName,
        }));

  function nameFor(id: string) {
    return records.find((r) => r.id === id)?.label ?? id;
  }

  function accountTypeFor(id: string) {
    return records.find((r) => r.id === id)?.accountType;
  }

  const typeMismatch =
    (recordType === 'account' || recordType === 'item') &&
    !!fromId &&
    !!toId &&
    fromId !== toId &&
    accountTypeFor(fromId) !== accountTypeFor(toId);

  function canMerge() {
    return fromId && toId && fromId !== toId && !typeMismatch;
  }

  async function handleMerge() {
    setMerging(true);
    try {
      const result = await api.post<MergeResult>('/api/merge', {
        type: recordType,
        fromId,
        toId,
      });
      setLastResult(result);
      toast(`Merge complete. "${nameFor(fromId)}" has been deactivated.`, 'success');
      setShowConfirm(false);
      setFromId('');
      setToId('');
      if (recordType === 'customer') void fetchCustomers();
      else if (recordType === 'vendor') void fetchVendors();
      else if (EXTRA_SOURCES[recordType]) void fetchExtra(recordType);
      else void fetchGlAccounts();
      void fetchDuplicates(dupTypeFilter);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Merge failed.', 'danger');
    } finally {
      setMerging(false);
    }
  }

  function masterFor(cluster: DuplicateCluster): string {
    return masterOverrides[cluster.clusterId] || cluster.suggestedMasterId;
  }

  async function mergeCluster(cluster: DuplicateCluster) {
    const masterId = masterFor(cluster);
    const pairs = cluster.items
      .filter((item) => item.id !== masterId)
      .map((item) => ({ fromId: item.id, toId: masterId }));
    if (pairs.length === 0) return;

    setSmartMergingId(cluster.clusterId);
    try {
      const res = await api.post<{ merged: unknown[]; failed: Array<{ error: string }> }>(
        '/api/lists/duplicates/merge',
        { type: cluster.type, merges: pairs },
      );
      if (res.failed.length > 0) {
        toast(
          `Merged ${res.merged.length} duplicate(s); ${res.failed.length} failed: ${res.failed[0].error}`,
          'danger',
        );
      } else {
        toast(`Merged ${res.merged.length} duplicate ${cluster.type}(s) cleanly.`, 'success');
      }
      await Promise.all([fetchCustomers(), fetchVendors(), fetchGlAccounts(), fetchDuplicates(dupTypeFilter)]);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Smart merge failed.', 'danger');
    } finally {
      setSmartMergingId(null);
    }
  }

  const visibleClusters = useMemo(() => dupData?.clusters ?? [], [dupData]);

  async function batchMergeSelected() {
    const chosen = visibleClusters.filter((c) => selectedClusters.has(c.clusterId));
    if (chosen.length === 0) return;

    setBatchMerging(true);
    let totalMerged = 0;
    let totalFailed = 0;
    let firstError = '';
    try {
      // Group pairs by record type so each type goes through one validated batch API call.
      const byType = new Map<DuplicateEntityType, Array<{ fromId: string; toId: string }>>();
      for (const c of chosen) {
        const masterId = masterFor(c);
        const list = byType.get(c.type) ?? [];
        for (const item of c.items) {
          if (item.id !== masterId) list.push({ fromId: item.id, toId: masterId });
        }
        byType.set(c.type, list);
      }

      for (const [type, merges] of byType) {
        if (merges.length === 0) continue;
        const res = await api.post<{ merged: unknown[]; failed: Array<{ error: string }> }>(
          '/api/lists/duplicates/merge',
          { type, merges },
        );
        totalMerged += res.merged.length;
        totalFailed += res.failed.length;
        if (res.failed.length > 0 && !firstError) firstError = res.failed[0].error;
      }

      if (totalFailed > 0) {
        toast(`Batch merge finished: ${totalMerged} merged, ${totalFailed} failed (${firstError}).`, 'danger');
      } else {
        toast(`Batch merged ${totalMerged} duplicate record(s) across ${chosen.length} cluster(s).`, 'success');
      }
      await Promise.all([fetchCustomers(), fetchVendors(), fetchGlAccounts(), fetchDuplicates(dupTypeFilter)]);
    } catch (err) {
      toast(err instanceof ApiError ? err.message : 'Batch merge failed.', 'danger');
    } finally {
      setBatchMerging(false);
    }
  }

  return (
    <main className="min-h-screen bg-offwhite p-8 font-sans">
      <PageHeader title="Merge Duplicates" icon={GitMerge} />

      {/* Tab switcher */}
      <div className="mb-6 flex flex-wrap items-center gap-2 border-b border-slate-200 pb-3">
        <button
          type="button"
          onClick={() => setActiveTab('smart')}
          aria-pressed={activeTab === 'smart'}
          className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
            activeTab === 'smart'
              ? 'bg-electric text-white shadow-sm'
              : 'bg-white text-navy/70 border border-slate-200 hover:text-navy'
          }`}
        >
          <Sparkles className="h-4 w-4" aria-hidden="true" />
          Smart Duplicate Finder
          {dupData && dupData.clusters.length > 0 && (
            <span
              className={`rounded-full px-1.5 py-0.5 text-[11px] tabular-nums ${
                activeTab === 'smart' ? 'bg-white/20 text-white' : 'bg-amber-100 text-amber-800'
              }`}
            >
              {dupData.clusters.length}
            </span>
          )}
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('manual')}
          aria-pressed={activeTab === 'manual'}
          className={`inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold transition-colors ${
            activeTab === 'manual'
              ? 'bg-electric text-white shadow-sm'
              : 'bg-white text-navy/70 border border-slate-200 hover:text-navy'
          }`}
        >
          <GitMerge className="h-4 w-4" aria-hidden="true" />
          Manual Merge
        </button>
      </div>

      {activeTab === 'smart' && (
        <div className="space-y-4 max-w-4xl">
          <Card className="p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-base font-bold text-navy flex items-center gap-2">
                  <Sparkles className="h-4 w-4 text-electric" aria-hidden="true" />
                  Suggested Duplicate Clusters
                </h2>
                <p className="mt-0.5 text-xs text-navy/60">
                  Detects near-duplicate vendors, customers, and accounts (corporate suffixes like LLC/Inc,
                  abbreviations like AMZN/Amazon, and bank-feed prefixes). Choose the master record in any
                  cluster and merge in 1 click.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  aria-label="Filter duplicate record types"
                  value={dupTypeFilter}
                  onChange={(e) => setDupTypeFilter(e.target.value as 'all' | DuplicateEntityType)}
                  className="w-40 py-1.5 text-xs"
                >
                  <option value="all">All types</option>
                  <option value="vendor">Vendors</option>
                  <option value="customer">Customers</option>
                  <option value="account">Accounts</option>
                </Select>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  loading={dupLoading}
                  onClick={() => void fetchDuplicates(dupTypeFilter)}
                >
                  <RefreshCw className="h-3.5 w-3.5" /> Rescan
                </Button>
                {visibleClusters.length > 0 && (
                  <Button
                    type="button"
                    variant="danger"
                    size="sm"
                    disabled={selectedClusters.size === 0}
                    loading={batchMerging}
                    onClick={() => void batchMergeSelected()}
                  >
                    <GitMerge className="h-3.5 w-3.5" />
                    Batch Merge ({selectedClusters.size})
                  </Button>
                )}
              </div>
            </div>

            {dupLoading && !dupData ? (
              <div className="flex items-center justify-center gap-2 py-12 text-sm text-navy/50">
                <Spinner className="h-4 w-4 text-electric" /> Scanning names for duplicates…
              </div>
            ) : visibleClusters.length === 0 ? (
              <div className="mt-4 rounded-xl border border-emerald/25 bg-emerald/5 px-6 py-8 text-center">
                <Check className="mx-auto mb-2 h-8 w-8 text-emerald" aria-hidden="true" />
                <p className="text-sm font-semibold text-navy">No duplicate clusters detected</p>
                <p className="mt-1 text-xs text-navy/60">
                  Your active vendors, customers, and accounts look clean. You can still use Manual Merge to combine any two records.
                </p>
              </div>
            ) : (
              <div className="mt-4 space-y-3">
                <div className="flex items-center justify-between text-xs text-navy/60">
                  <label className="inline-flex items-center gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={selectedClusters.size === visibleClusters.length && visibleClusters.length > 0}
                      onChange={(e) => {
                        if (e.target.checked) setSelectedClusters(new Set(visibleClusters.map((c) => c.clusterId)));
                        else setSelectedClusters(new Set());
                      }}
                    />
                    Select all {visibleClusters.length} cluster(s) ({dupData?.summary.totalDuplicateRecords ?? 0} duplicate records)
                  </label>
                </div>

                {visibleClusters.map((cluster) => {
                  const chosenMasterId = masterFor(cluster);
                  const isChecked = selectedClusters.has(cluster.clusterId);
                  const pct = Math.round(cluster.similarityScore * 100);
                  return (
                    <div
                      key={cluster.clusterId}
                      className={`rounded-xl border p-4 transition-colors ${
                        isChecked ? 'border-electric/50 bg-electric/[0.03]' : 'border-slate-200 bg-white'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                        <div className="flex items-center gap-2.5">
                          <input
                            type="checkbox"
                            aria-label={`Select cluster ${cluster.normalizedKey}`}
                            checked={isChecked}
                            onChange={(e) => {
                              setSelectedClusters((prev) => {
                                const next = new Set(prev);
                                if (e.target.checked) next.add(cluster.clusterId);
                                else next.delete(cluster.clusterId);
                                return next;
                              });
                            }}
                          />
                          <Badge tone="info" className="capitalize">
                            {cluster.type}
                          </Badge>
                          <span className="text-sm font-semibold text-navy">{cluster.items.length} matching records</span>
                          <Badge tone={pct >= 90 ? 'warning' : 'neutral'}>{pct}% match</Badge>
                        </div>
                        <Button
                          type="button"
                          variant="danger"
                          size="sm"
                          loading={smartMergingId === cluster.clusterId}
                          disabled={batchMerging}
                          onClick={() => void mergeCluster(cluster)}
                        >
                          <GitMerge className="h-3.5 w-3.5" />
                          Merge into master
                        </Button>
                      </div>

                      <div className="mt-2.5 divide-y divide-slate-100">
                        {cluster.items.map((item) => {
                          const isMaster = item.id === chosenMasterId;
                          const forcedSystem = cluster.type === 'account' && Boolean(item.isSystemAccount);
                          return (
                            <label
                              key={item.id}
                              className="flex items-center justify-between gap-3 py-2 text-sm cursor-pointer"
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <input
                                  type="radio"
                                  name={`master-${cluster.clusterId}`}
                                  checked={isMaster}
                                  onChange={() =>
                                    setMasterOverrides((prev) => ({ ...prev, [cluster.clusterId]: item.id }))
                                  }
                                />
                                <div className="min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="font-medium text-navy truncate">{item.name}</span>
                                    {isMaster ? (
                                      <Badge tone="success">Keep as master</Badge>
                                    ) : (
                                      <Badge tone="neutral">Will merge away</Badge>
                                    )}
                                    {forcedSystem && <Badge tone="warning">System account</Badge>}
                                  </div>
                                  {item.secondaryName && (
                                    <div className="text-xs text-navy/50">{item.secondaryName}</div>
                                  )}
                                </div>
                              </div>
                              <div className="shrink-0 text-right text-xs text-navy/60 tabular-nums">
                                <div>
                                  {item.transactionCount} txn{item.transactionCount === 1 ? '' : 's'}
                                </div>
                                {item.balance !== undefined && (
                                  <div className="font-medium text-navy">{formatCurrency(item.balance)}</div>
                                )}
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Card>
        </div>
      )}

      {activeTab === 'manual' && (
        <Card className="p-6 max-w-xl">
          <p className="text-sm text-navy/60 mb-6">
            Merge a duplicate customer, vendor, GL account, item, class, employee or other name into
            its master record. Everything that used the duplicate (invoices, bills, payments, price
            lists, notes...) moves to the master. Account merges also move the journal history and
            require both accounts to be the same type; items must be the same type and keep their
            value in the same inventory account. The duplicate will be made inactive. This cannot be
            undone.
          </p>

          <div className="mb-5">
            <Label htmlFor="merge-type">Record Type</Label>
            <Select
              id="merge-type"
              value={recordType}
              onChange={(e) => setRecordType(e.target.value as RecordType)}
            >
              <option value="customer">Customer</option>
              <option value="vendor">Vendor</option>
              <option value="account">Account</option>
              <option value="item">Item</option>
              <option value="class">Class</option>
              <option value="employee">Employee</option>
              <option value="other_name">Other name</option>
            </Select>
          </div>

          {loading ? (
            <div className="flex items-center justify-center gap-2 text-sm text-navy/40 py-6">
              <Spinner className="h-4 w-4" /> Loading…
            </div>
          ) : (
            <>
              <div className="mb-5">
                <Label htmlFor="merge-from">
                  From{' '}
                  <span className="text-red-500 font-normal">(duplicate — will be deactivated)</span>
                </Label>
                <Select
                  id="merge-from"
                  value={fromId}
                  onChange={(e) => {
                    setFromId(e.target.value);
                    setLastResult(null);
                  }}
                >
                  <option value="">Select {recordType}…</option>
                  {records
                    .filter((r) => r.id !== toId)
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                </Select>
              </div>

              <div className="mb-6">
                <Label htmlFor="merge-to">
                  To{' '}
                  <span className="text-emerald font-normal">(master — will be kept)</span>
                </Label>
                <Select
                  id="merge-to"
                  value={toId}
                  onChange={(e) => {
                    setToId(e.target.value);
                    setLastResult(null);
                  }}
                >
                  <option value="">Select {recordType}…</option>
                  {records
                    .filter((r) => r.id !== fromId)
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label}
                      </option>
                    ))}
                </Select>
              </div>

              {typeMismatch && (
                <p className="text-sm text-red-500 mb-5">
                  {recordType === 'item' ? 'Items' : 'Accounts'} must be the same type to merge ({accountTypeFor(fromId)} vs{' '}
                  {accountTypeFor(toId)}).
                </p>
              )}

              {fromId && toId && fromId !== toId && !typeMismatch && (
                <div className="flex items-start gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-sm text-amber-800 mb-5">
                  <AlertTriangle className="h-4 w-4 text-amber-500 mt-0.5 shrink-0" />
                  <span>
                    <strong>{nameFor(fromId)}</strong> will be merged into{' '}
                    <strong>{nameFor(toId)}</strong> and then deactivated. All linked documents will
                    move to <strong>{nameFor(toId)}</strong>.
                  </span>
                </div>
              )}

              {fromId === toId && fromId !== '' && (
                <p className="text-sm text-red-500 mb-5">
                  From and To must be different {recordType}s.
                </p>
              )}

              <Button
                variant="danger"
                disabled={!canMerge()}
                onClick={() => setShowConfirm(true)}
              >
                <GitMerge className="h-4 w-4" />
                Merge {TYPE_PLURAL[recordType]}
              </Button>

              {lastResult && (
                <div className="mt-5">
                  <ResultSummary result={lastResult} type={recordType} />
                </div>
              )}
            </>
          )}
        </Card>
      )}

      <ConfirmMergeModal
        open={showConfirm}
        onClose={() => setShowConfirm(false)}
        onConfirm={handleMerge}
        type={recordType}
        fromName={nameFor(fromId)}
        toName={nameFor(toId)}
        merging={merging}
      />
    </main>
  );
}
