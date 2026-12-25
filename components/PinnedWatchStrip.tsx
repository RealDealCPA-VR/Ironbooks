'use client';

/**
 * Pinned KPI / Net Income Watch Strip (Pillar 2C).
 *
 * Compact `.print-hidden` bar displaying up to 4 pinned report totals (e.g. Net Income,
 * Total Uncategorized Expense). Automatically re-fetches live values whenever ledger data
 * changes (`bka:dataChangedAt` or `BroadcastChannel('ironbooks-sync')`), shows delta since
 * pinned, lets the user jump straight back to the source report, or unpin in one click.
 *
 * Renders nothing when no watchers are pinned so it adds zero chrome until used.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Pin, RefreshCw, TrendingDown, TrendingUp, X } from 'lucide-react';
import { formatCurrency } from '@/lib/money';
import { useMe } from '@/lib/usePermissions';
import {
  computeWatchDelta,
  fetchLiveWatcherValue,
  loadPinnedWatchers,
  subscribeWatchSync,
  unpinReportWatcher,
  updatePinnedWatcherValue,
  type PinnedWatchItem,
} from '@/lib/pinnedWatch';

export interface PinnedWatchStripProps {
  /** Optional explicit company scope (falls back to active company from useMe). */
  companyId?: string | null;
  /** Optional extra container classes. */
  className?: string;
}

export function PinnedWatchStrip({ companyId, className }: PinnedWatchStripProps) {
  const { me } = useMe();
  const activeCompanyId = companyId ?? me?.companyId ?? null;
  const [items, setItems] = useState<PinnedWatchItem[]>([]);
  const [refreshing, setRefreshing] = useState(false);
  const mountedRef = useRef(true);

  const reloadList = useCallback(() => {
    setItems(loadPinnedWatchers(activeCompanyId));
  }, [activeCompanyId]);

  const refreshLiveValues = useCallback(
    async (listOverride?: PinnedWatchItem[]) => {
      const target = listOverride ?? loadPinnedWatchers(activeCompanyId);
      if (target.length === 0) return;
      setRefreshing(true);
      try {
        const results = await Promise.all(
          target.map(async (item) => ({
            id: item.id,
            val: await fetchLiveWatcherValue(item),
          })),
        );
        if (!mountedRef.current) return;
        const now = new Date().toISOString();
        let latest = target;
        for (const r of results) {
          if (r.val !== null) {
            latest = updatePinnedWatcherValue(r.id, r.val, now, activeCompanyId);
          }
        }
        setItems(latest);
      } finally {
        if (mountedRef.current) setRefreshing(false);
      }
    },
    [activeCompanyId],
  );

  useEffect(() => {
    mountedRef.current = true;
    const initial = loadPinnedWatchers(activeCompanyId);
    setItems(initial);
    if (initial.length > 0) {
      void refreshLiveValues(initial);
    }
    const unsub = subscribeWatchSync(
      () => void refreshLiveValues(),
      () => reloadList(),
    );
    return () => {
      mountedRef.current = false;
      unsub();
    };
  }, [activeCompanyId, reloadList, refreshLiveValues]);

  if (items.length === 0) return null;

  return (
    <div
      role="region"
      aria-label="Pinned KPI Watch Strip"
      data-pinned-watch-strip=""
      className={`print-hidden ${
        className ??
        'border-b border-slate-200/80 bg-white/90 px-4 py-1.5 backdrop-blur-sm'
      }`}
    >
      <div className="mx-auto flex flex-wrap items-center gap-2 text-xs">
        <span className="inline-flex items-center gap-1 font-semibold uppercase tracking-wide text-navy/50 text-[10px]">
          <Pin className="h-3 w-3 text-electric" aria-hidden="true" />
          Watch
        </span>

        <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
          {items.map((item) => {
            const delta = computeWatchDelta(item.pinnedValue, item.lastValue);
            const showDelta = delta && delta.direction !== 'flat';
            return (
              <div
                key={item.id}
                className="group inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-slate-50/90 pl-2.5 pr-1 py-0.5 hover:border-electric/40 hover:bg-electric/5 transition-colors max-w-[260px]"
              >
                <Link
                  href={item.href}
                  title={`${item.reportTitle} · ${item.rowLabel} (click to open report)`}
                  className="inline-flex items-center gap-1.5 min-w-0 text-navy hover:text-electric"
                >
                  <span className="truncate font-medium text-navy/75 max-w-[115px]">{item.label}</span>
                  <span className="font-bold tabular-nums text-navy">
                    {item.lastValue !== null ? formatCurrency(item.lastValue) : '—'}
                  </span>
                  {showDelta && (
                    <span
                      className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.25 text-[10px] font-semibold tabular-nums ${
                        delta.direction === 'up'
                          ? 'bg-emerald-50 text-emerald-700'
                          : 'bg-rose-50 text-rose-700'
                      }`}
                      title={`Changed since pinned (${formatCurrency(item.pinnedValue ?? '0')})`}
                    >
                      {delta.direction === 'up' ? (
                        <TrendingUp className="h-2.5 w-2.5" aria-hidden="true" />
                      ) : (
                        <TrendingDown className="h-2.5 w-2.5" aria-hidden="true" />
                      )}
                      {delta.direction === 'up' ? '+' : ''}
                      {formatCurrency(delta.delta)}
                    </span>
                  )}
                </Link>
                <button
                  type="button"
                  onClick={() => setItems(unpinReportWatcher(item.id, activeCompanyId))}
                  aria-label={`Unpin ${item.label}`}
                  title={`Unpin ${item.label}`}
                  className="rounded-full p-0.5 text-navy/40 hover:bg-slate-200/80 hover:text-navy transition-colors"
                >
                  <X className="h-3 w-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <button
          type="button"
          onClick={() => void refreshLiveValues()}
          disabled={refreshing}
          title="Refresh pinned KPI values"
          aria-label="Refresh pinned KPI values"
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-navy/55 hover:bg-slate-100 hover:text-electric disabled:opacity-50"
        >
          <RefreshCw className={`h-3 w-3 ${refreshing ? 'animate-spin text-electric' : ''}`} aria-hidden="true" />
          <span className="hidden sm:inline">Refresh</span>
        </button>
      </div>
    </div>
  );
}

export default PinnedWatchStrip;
