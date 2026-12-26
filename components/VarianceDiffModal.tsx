'use client';

/**
 * Comparative P&L Variance Diff Drilldown Modal (Pillar 2B).
 *
 * Opened when clicking a `$ Change` or `% Change` cell on comparative P&L reports.
 * Fetches GET /api/reports/variance-diff and highlights:
 *  - Period A vs Period B totals, $ Change, and % Change
 *  - New Vendors (present in Period A, $0 in Period B)
 *  - Missing Recurring Vendors (present in Period B, $0 in Period A — e.g. missing Rent!)
 *  - Top Vendor / Transaction Deltas sorted by |dollarChange| with expandable transactions
 *    and clickable QuickZoom links + inline Quick-Peek.
 */
import { useEffect, useState } from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Eye,
  Sparkles,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import { Badge, Button, Modal, Spinner, Table, Td, Th, Tr } from '@/components/ui';
import EntryDetailModal from '@/components/EntryDetailModal';
import { api, ApiError } from '@/lib/client';
import { formatCurrency } from '@/lib/money';
import { sourceFormHref } from '@/lib/reports/drilldown';
import type { VarianceDiffResult, VarianceVendorDelta } from '@/lib/services/varianceDiff';

export interface VarianceDiffRequest {
  report: string;
  accountId?: string;
  rowId?: string;
  rowLabel: string;
  column?: string;
  columns?: string;
  compare?: string;
  dates?: string;
  from?: string;
  to?: string;
  compareFrom?: string;
  compareTo?: string;
  basis?: string;
  classId?: string;
}

export interface VarianceDiffModalProps {
  request: VarianceDiffRequest | null;
  backHref?: string | null;
  onClose: () => void;
}

function fmtSignedMoney(value: string): string {
  const n = Number(value);
  if (Number.isNaN(n) || n === 0) return formatCurrency('0');
  return n > 0 ? `+${formatCurrency(value)}` : formatCurrency(value);
}

function fmtPct(value: string | null): string {
  if (value === null) return '—';
  const n = Number(value);
  if (Number.isNaN(n)) return '—';
  return `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
}

export function VarianceDiffModal({ request, backHref, onClose }: VarianceDiffModalProps) {
  const [data, setData] = useState<VarianceDiffResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<'deltas' | 'new' | 'missing' | 'transactions'>('deltas');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [peekEntryId, setPeekEntryId] = useState<string | null>(null);

  useEffect(() => {
    if (!request) {
      setData(null);
      setError(null);
      return;
    }
    let alive = true;
    setLoading(true);
    setError(null);
    setTab('deltas');
    setExpanded(new Set());

    const qs = new URLSearchParams();
    qs.set('report', request.report);
    if (request.accountId) qs.set('accountId', request.accountId);
    if (request.rowId) qs.set('rowId', request.rowId);
    if (request.rowLabel) qs.set('rowLabel', request.rowLabel);
    if (request.column) qs.set('column', request.column);
    if (request.columns) qs.set('columns', request.columns);
    if (request.compare) qs.set('compare', request.compare);
    if (request.dates) qs.set('dates', request.dates);
    if (request.from) qs.set('from', request.from);
    if (request.to) qs.set('to', request.to);
    if (request.compareFrom) qs.set('compareFrom', request.compareFrom);
    if (request.compareTo) qs.set('compareTo', request.compareTo);
    if (request.basis) qs.set('basis', request.basis);
    if (request.classId) qs.set('classId', request.classId);

    api
      .get<VarianceDiffResult>(`/api/reports/variance-diff?${qs.toString()}`)
      .then((res) => {
        if (!alive) return;
        setData(res);
      })
      .catch((err) => {
        if (!alive) return;
        setError(err instanceof ApiError ? err.message : 'Could not load variance breakdown.');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });

    return () => {
      alive = false;
    };
  }, [request]);

  const toggleExpand = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const renderVendorTable = (rows: VarianceVendorDelta[], emptyText: string) => {
    if (rows.length === 0) {
      return <p className="py-8 text-center text-sm text-navy/50">{emptyText}</p>;
    }
    return (
      <div className="max-h-[45vh] overflow-auto rounded-lg border border-slate-200">
        <Table>
          <thead>
            <tr>
              <Th>Vendor / Payee</Th>
              <Th numeric>{data?.periodA.label ?? 'Current'}</Th>
              <Th numeric>{data?.periodB.label ?? 'Prior'}</Th>
              <Th numeric>$ Change</Th>
              <Th numeric>% Change</Th>
            </tr>
          </thead>
          <tbody>
            {rows.map((v) => {
              const isOpen = expanded.has(v.payeeKey);
              const chgNum = Number(v.dollarChange);
              return (
                <FragmentVendorRow
                  key={v.payeeKey}
                  vendor={v}
                  isOpen={isOpen}
                  chgNum={chgNum}
                  backHref={backHref}
                  onToggle={() => toggleExpand(v.payeeKey)}
                  onPeek={(entryId) => setPeekEntryId(entryId)}
                />
              );
            })}
          </tbody>
        </Table>
      </div>
    );
  };

  return (
    <>
      <Modal
        open={Boolean(request)}
        onClose={onClose}
        title={request ? `Variance Diff — ${data?.rowLabel ?? request.rowLabel}` : 'Variance Diff'}
        size="xl"
        confirmChanges={false}
        showReturnLink={false}
        footer={
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        }
      >
        {loading && (
          <div className="flex items-center justify-center gap-2 py-14 text-sm text-navy/60">
            <Spinner className="h-5 w-5 text-electric" />
            Comparing transactions across both periods…
          </div>
        )}

        {!loading && error && (
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            {error}
          </div>
        )}

        {!loading && !error && data && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-navy/60">
              <span>
                Comparing <strong className="text-navy">{data.periodA.label}</strong> vs{' '}
                <strong className="text-navy">{data.periodB.label}</strong>
              </span>
              <Badge tone="neutral">{data.basis === 'cash' ? 'Cash Basis' : 'Accrual Basis'}</Badge>
            </div>

            {/* 4 headline KPI cards */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Current Period</div>
                <div className="mt-1 text-lg font-bold text-navy tabular-nums">
                  {formatCurrency(data.periodA.total)}
                </div>
                <div className="text-[11px] text-navy/50">{data.periodA.transactionCount} txn(s)</div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">Prior Period</div>
                <div className="mt-1 text-lg font-bold text-navy tabular-nums">
                  {formatCurrency(data.periodB.total)}
                </div>
                <div className="text-[11px] text-navy/50">{data.periodB.transactionCount} txn(s)</div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">$ Change</div>
                <div
                  className={`mt-1 flex items-center gap-1 text-lg font-bold tabular-nums ${
                    Number(data.dollarChange) > 0
                      ? 'text-emerald'
                      : Number(data.dollarChange) < 0
                        ? 'text-red-600'
                        : 'text-navy'
                  }`}
                >
                  {Number(data.dollarChange) > 0 ? (
                    <TrendingUp className="h-4 w-4" aria-hidden="true" />
                  ) : Number(data.dollarChange) < 0 ? (
                    <TrendingDown className="h-4 w-4" aria-hidden="true" />
                  ) : null}
                  {fmtSignedMoney(data.dollarChange)}
                </div>
                <div className="text-[11px] text-navy/50">Period A minus Period B</div>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-3">
                <div className="text-[11px] font-semibold uppercase tracking-wide text-navy/50">% Change</div>
                <div className="mt-1 text-lg font-bold text-navy tabular-nums">
                  {fmtPct(data.percentChange)}
                </div>
                <div className="text-[11px] text-navy/50">
                  {data.newVendors.length} new · {data.missingRecurringVendors.length} missing
                </div>
              </div>
            </div>

            {/* Alert callout if recurring vendors disappeared in current period */}
            {data.missingRecurringVendors.length > 0 && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50/80 px-3.5 py-2.5 text-xs text-amber-950">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="h-4 w-4 text-amber-600 shrink-0" aria-hidden="true" />
                  <span>
                    <strong>
                      {data.missingRecurringVendors.length} vendor
                      {data.missingRecurringVendors.length === 1 ? '' : 's'}
                    </strong>{' '}
                    appeared in the prior period with $0 in the current period (e.g.{' '}
                    {data.missingRecurringVendors
                      .slice(0, 2)
                      .map((v) => `${v.payeeName} ${formatCurrency(v.periodBAmount)}`)
                      .join(', ')}
                    ).
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setTab('missing')}
                  className="font-semibold text-amber-900 underline hover:text-amber-700"
                >
                  Inspect missing
                </button>
              </div>
            )}

            {/* Tabs */}
            <div className="flex flex-wrap gap-1.5 border-b border-slate-200 pb-2">
              <TabBtn active={tab === 'deltas'} onClick={() => setTab('deltas')}>
                Top Vendor Deltas ({data.topDeltas.length})
              </TabBtn>
              <TabBtn active={tab === 'new'} onClick={() => setTab('new')}>
                <Sparkles className={`h-3.5 w-3.5 ${tab === 'new' ? 'text-current' : 'text-electric'}`} aria-hidden="true" />
                New Vendors ({data.newVendors.length})
              </TabBtn>
              <TabBtn active={tab === 'missing'} onClick={() => setTab('missing')}>
                <AlertTriangle className={`h-3.5 w-3.5 ${tab === 'missing' ? 'text-current' : 'text-amber-600'}`} aria-hidden="true" />
                Missing Recurring ({data.missingRecurringVendors.length})
              </TabBtn>
              <TabBtn active={tab === 'transactions'} onClick={() => setTab('transactions')}>
                Transactions ({data.topTransactionDeltas.length})
              </TabBtn>
            </div>

            {tab === 'deltas' &&
              renderVendorTable(
                data.topDeltas,
                'No vendor or payee changes between these two periods.',
              )}
            {tab === 'new' &&
              renderVendorTable(
                data.newVendors,
                'No new vendors or payees appeared in the current period.',
              )}
            {tab === 'missing' &&
              renderVendorTable(
                data.missingRecurringVendors,
                'Every prior-period vendor also had activity in the current period.',
              )}
            {tab === 'transactions' && (
              <div className="max-h-[45vh] overflow-auto rounded-lg border border-slate-200">
                {data.topTransactionDeltas.length === 0 ? (
                  <p className="py-8 text-center text-sm text-navy/50">No transactions found in either period.</p>
                ) : (
                  <Table>
                    <thead>
                      <tr>
                        <Th>Period</Th>
                        <Th>Date</Th>
                        <Th>Type / #</Th>
                        <Th>Payee</Th>
                        <Th>Memo</Th>
                        <Th numeric>Amount</Th>
                        <Th>
                          <span className="sr-only">Open</span>
                        </Th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.topTransactionDeltas.map((t) => (
                        <Tr key={t.key}>
                          <Td>
                            <Badge tone={t.period === 'current' ? 'info' : 'neutral'}>
                              {t.period === 'current' ? 'Current' : 'Prior'}
                            </Badge>
                          </Td>
                          <Td className="whitespace-nowrap text-xs">{t.date}</Td>
                          <Td className="whitespace-nowrap text-xs">
                            {t.type}
                            {t.num ? ` #${t.num.replace(/^#/, '')}` : ''}
                          </Td>
                          <Td className="text-xs font-medium">{t.name || '—'}</Td>
                          <Td className="text-xs text-navy/65 max-w-[200px] truncate">{t.memo}</Td>
                          <Td numeric className="text-xs font-semibold tabular-nums">
                            {formatCurrency(t.amount)}
                          </Td>
                          <Td className="whitespace-nowrap text-right">
                            {t.entryId && (
                              <span className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => setPeekEntryId(t.entryId)}
                                  className="rounded p-1 text-navy/45 hover:bg-electric/10 hover:text-electric"
                                  title="Quick peek entry"
                                >
                                  <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                                </button>
                                <Link
                                  href={sourceFormHref(t.entryId, backHref)}
                                  onClick={onClose}
                                  className="inline-flex items-center gap-0.5 text-xs font-semibold text-electric hover:underline"
                                >
                                  Open
                                  <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                                </Link>
                              </span>
                            )}
                          </Td>
                        </Tr>
                      ))}
                    </tbody>
                  </Table>
                )}
              </div>
            )}

            {data.truncated && (
              <p className="text-xs text-amber-700">
                Note: One of the periods exceeded 50,000 ledger lines; narrow the report date range for complete detail.
              </p>
            )}
          </div>
        )}
      </Modal>

      <EntryDetailModal
        entryId={peekEntryId}
        back={backHref}
        onClose={() => setPeekEntryId(null)}
      />
    </>
  );
}

function TabBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
        active
          ? 'bg-electric text-white shadow-sm'
          : 'bg-slate-100 text-navy/75 hover:bg-slate-200/80 hover:text-navy'
      }`}
    >
      {children}
    </button>
  );
}

function FragmentVendorRow({
  vendor,
  isOpen,
  chgNum,
  backHref,
  onToggle,
  onPeek,
}: {
  vendor: VarianceVendorDelta;
  isOpen: boolean;
  chgNum: number;
  backHref?: string | null;
  onToggle: () => void;
  onPeek: (entryId: string) => void;
}) {
  return (
    <>
      <Tr className="cursor-pointer hover:bg-electric/5" onClick={onToggle}>
        <Td>
          <div className="flex items-center gap-1.5">
            {isOpen ? (
              <ChevronDown className="h-3.5 w-3.5 text-navy/50 shrink-0" aria-hidden="true" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-navy/50 shrink-0" aria-hidden="true" />
            )}
            <span className="font-semibold text-navy text-xs">{vendor.payeeName}</span>
            {vendor.kind === 'new' && <Badge tone="info">New</Badge>}
            {vendor.kind === 'missing' && <Badge tone="warning">Missing</Badge>}
          </div>
        </Td>
        <Td numeric className="text-xs tabular-nums">
          {formatCurrency(vendor.periodAAmount)}
          <span className="ml-1 text-[10px] text-navy/40">({vendor.periodACount})</span>
        </Td>
        <Td numeric className="text-xs tabular-nums">
          {formatCurrency(vendor.periodBAmount)}
          <span className="ml-1 text-[10px] text-navy/40">({vendor.periodBCount})</span>
        </Td>
        <Td
          numeric
          className={`text-xs font-bold tabular-nums ${
            chgNum > 0 ? 'text-emerald' : chgNum < 0 ? 'text-red-600' : 'text-navy'
          }`}
        >
          {fmtSignedMoney(vendor.dollarChange)}
        </Td>
        <Td numeric className="text-xs tabular-nums text-navy/70">
          {fmtPct(vendor.percentChange)}
        </Td>
      </Tr>
      {isOpen && (
        <tr className="bg-slate-50/70">
          <td colSpan={5} className="px-6 py-2">
            <div className="space-y-1">
              {vendor.transactions.map((t) => (
                <div
                  key={t.key}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-slate-200/80 bg-white px-2.5 py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <Badge tone={t.period === 'current' ? 'info' : 'neutral'}>
                      {t.period === 'current' ? 'Current' : 'Prior'}
                    </Badge>
                    <span className="text-navy/70 tabular-nums">{t.date}</span>
                    <span className="font-medium text-navy">
                      {t.type}
                      {t.num ? ` #${t.num.replace(/^#/, '')}` : ''}
                    </span>
                    {t.memo && <span className="text-navy/55 truncate max-w-[260px]">{t.memo}</span>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="font-semibold tabular-nums text-navy">{formatCurrency(t.amount)}</span>
                    {t.entryId && (
                      <>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            onPeek(t.entryId!);
                          }}
                          className="rounded p-0.5 text-navy/45 hover:bg-electric/10 hover:text-electric"
                          title="Quick peek journal entry"
                        >
                          <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                        </button>
                        <Link
                          href={sourceFormHref(t.entryId, backHref)}
                          className="inline-flex items-center gap-0.5 font-semibold text-electric hover:underline"
                        >
                          Open
                          <ArrowUpRight className="h-3 w-3" aria-hidden="true" />
                        </Link>
                      </>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </td>
        </tr>
      )}
    </>
  );
}

export default VarianceDiffModal;
