/**
 * Pinned KPI / Net Income Watch Strip store & live-refresh helpers (Pillar 2C).
 *
 * Stores up to 4 pinned report totals (e.g. "Net Income", "Total Uncategorized Expense") in
 * localStorage, synced across tabs via `storage` events + `BroadcastChannel('ironbooks-sync')`,
 * and automatically re-fetches live values from `/api/reports/std/[report]` whenever
 * `bka:dataChangedAt` or `ironbooks-sync` broadcasts a ledger mutation.
 */
import { api } from '@/lib/client';
import { Money, toAmountString } from '@/lib/money';
import type { StdReport } from '@/lib/reports/types';

export const MAX_PINNED_WATCHERS = 4;
export const PINNED_WATCH_STORAGE_KEY = 'ironbooks:pinned-watchers:v1';
export const PINNED_WATCH_EVENT = 'ironbooks:pinned-watchers-changed';
export const IRONBOOKS_SYNC_CHANNEL = 'ironbooks-sync';
export const DATA_CHANGED_STORAGE_KEY = 'bka:dataChangedAt';

export interface PinnedWatchItem {
  id: string;
  companyId?: string | null;
  label: string;
  reportKey: string;
  reportTitle: string;
  rowId: string;
  rowLabel: string;
  columnKey: string;
  params: Record<string, string>;
  /** Value at the moment this watcher was pinned (used to display delta since pinned). */
  pinnedValue: string | null;
  /** Most recently fetched live value (2dp string or null). */
  lastValue: string | null;
  lastUpdatedAt: string;
  /** Report URL to jump back to when the chip is clicked. */
  href: string;
}

export interface PinReportWatcherInput {
  companyId?: string | null;
  label: string;
  reportKey: string;
  reportTitle: string;
  rowId: string;
  rowLabel: string;
  columnKey: string;
  params: Record<string, string>;
  lastValue: string | null;
  pinnedValue?: string | null;
  href: string;
}

export interface WatchDelta {
  delta: string;
  direction: 'up' | 'down' | 'flat';
}

function stableParamsString(params: Record<string, string>): string {
  const keys = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== '')
    .sort();
  return keys.map((k) => `${k}=${params[k]}`).join('&');
}

export function makePinnedWatchId(input: {
  companyId?: string | null;
  reportKey: string;
  rowId: string;
  columnKey: string;
  params: Record<string, string>;
}): string {
  const scope = input.companyId?.trim() || 'default';
  return `${scope}|${input.reportKey}|${input.rowId}|${input.columnKey}|${stableParamsString(input.params)}`;
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

function postSyncMessage(message: { type: string; at?: number }): void {
  try {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel(IRONBOOKS_SYNC_CHANNEL);
    ch.postMessage(message);
    ch.close();
  } catch {
    // Environments without BroadcastChannel fall back cleanly to storage/custom events.
  }
}

function sanitizeItem(raw: unknown): PinnedWatchItem | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    !r.id ||
    typeof r.label !== 'string' ||
    typeof r.reportKey !== 'string' ||
    typeof r.rowId !== 'string' ||
    typeof r.columnKey !== 'string'
  ) {
    return null;
  }
  const params: Record<string, string> = {};
  if (r.params && typeof r.params === 'object' && !Array.isArray(r.params)) {
    for (const [k, v] of Object.entries(r.params as Record<string, unknown>)) {
      if (typeof v === 'string' && v) params[k] = v;
    }
  }
  const lastValue = typeof r.lastValue === 'string' ? r.lastValue : null;
  const pinnedValue = typeof r.pinnedValue === 'string' ? r.pinnedValue : lastValue;
  return {
    id: r.id,
    companyId: typeof r.companyId === 'string' ? r.companyId : null,
    label: r.label,
    reportKey: r.reportKey,
    reportTitle: typeof r.reportTitle === 'string' ? r.reportTitle : r.reportKey,
    rowId: r.rowId,
    rowLabel: typeof r.rowLabel === 'string' ? r.rowLabel : r.label,
    columnKey: r.columnKey,
    params,
    pinnedValue,
    lastValue,
    lastUpdatedAt: typeof r.lastUpdatedAt === 'string' ? r.lastUpdatedAt : new Date().toISOString(),
    href: typeof r.href === 'string' && r.href.startsWith('/') ? r.href : `/reports/std/${r.reportKey}`,
  };
}

function readAllRaw(): PinnedWatchItem[] {
  const storage = getStorage();
  if (!storage) return [];
  try {
    const text = storage.getItem(PINNED_WATCH_STORAGE_KEY);
    if (!text) return [];
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(sanitizeItem).filter((x): x is PinnedWatchItem => x !== null);
  } catch {
    return [];
  }
}

function writeAllRaw(items: PinnedWatchItem[], notify = true): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.setItem(PINNED_WATCH_STORAGE_KEY, JSON.stringify(items));
    if (notify) {
      window.dispatchEvent(new CustomEvent(PINNED_WATCH_EVENT));
      postSyncMessage({ type: 'pinned-watch-changed', at: Date.now() });
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }
}

/** Load pinned watchers scoped to `companyId` (or all if companyId is omitted). */
export function loadPinnedWatchers(companyId?: string | null): PinnedWatchItem[] {
  const all = readAllRaw();
  if (!companyId) return all.slice(0, MAX_PINNED_WATCHERS);
  return all.filter((item) => !item.companyId || item.companyId === companyId).slice(0, MAX_PINNED_WATCHERS);
}

/** Replace watchers for the given company scope (preserving watchers of other companies). */
export function savePinnedWatchers(items: PinnedWatchItem[], companyId?: string | null): void {
  const capped = items.slice(0, MAX_PINNED_WATCHERS);
  if (!companyId) {
    writeAllRaw(capped, true);
    return;
  }
  const others = readAllRaw().filter((item) => item.companyId && item.companyId !== companyId);
  writeAllRaw([...others, ...capped], true);
}

/** Pin (or refresh) a report metric watcher, enforcing MAX_PINNED_WATCHERS per company. */
export function pinReportWatcher(input: PinReportWatcherInput): {
  items: PinnedWatchItem[];
  added: PinnedWatchItem;
  evicted?: PinnedWatchItem;
} {
  const id = makePinnedWatchId(input);
  const now = new Date().toISOString();
  const current = loadPinnedWatchers(input.companyId);
  const existingIdx = current.findIndex((i) => i.id === id);

  if (existingIdx >= 0) {
    const prev = current[existingIdx];
    const updated: PinnedWatchItem = {
      ...prev,
      label: input.label,
      reportTitle: input.reportTitle,
      rowLabel: input.rowLabel,
      href: input.href,
      lastValue: input.lastValue,
      lastUpdatedAt: now,
    };
    const next = [...current];
    next[existingIdx] = updated;
    savePinnedWatchers(next, input.companyId);
    return { items: next, added: updated };
  }

  const added: PinnedWatchItem = {
    id,
    companyId: input.companyId ?? null,
    label: input.label,
    reportKey: input.reportKey,
    reportTitle: input.reportTitle,
    rowId: input.rowId,
    rowLabel: input.rowLabel,
    columnKey: input.columnKey,
    params: { ...input.params },
    pinnedValue: input.pinnedValue !== undefined ? input.pinnedValue : input.lastValue,
    lastValue: input.lastValue,
    lastUpdatedAt: now,
    href: input.href,
  };

  let evicted: PinnedWatchItem | undefined;
  const next = [...current];
  if (next.length >= MAX_PINNED_WATCHERS) {
    evicted = next.shift();
  }
  next.push(added);
  savePinnedWatchers(next, input.companyId);
  return { items: next, added, evicted };
}

/** Unpin one watcher by id. */
export function unpinReportWatcher(id: string, companyId?: string | null): PinnedWatchItem[] {
  const all = readAllRaw().filter((i) => i.id !== id);
  writeAllRaw(all, true);
  return companyId
    ? all.filter((i) => !i.companyId || i.companyId === companyId).slice(0, MAX_PINNED_WATCHERS)
    : all.slice(0, MAX_PINNED_WATCHERS);
}

/** Update live value of one watcher without emitting a noisy list-changed loop. */
export function updatePinnedWatcherValue(
  id: string,
  value: string | null,
  updatedAt = new Date().toISOString(),
  companyId?: string | null,
): PinnedWatchItem[] {
  const all = readAllRaw();
  let changed = false;
  const nextAll = all.map((item) => {
    if (item.id !== id) return item;
    changed = true;
    return {
      ...item,
      pinnedValue: item.pinnedValue ?? value,
      lastValue: value,
      lastUpdatedAt: updatedAt,
    };
  });
  if (changed) writeAllRaw(nextAll, false);
  return companyId
    ? nextAll.filter((i) => !i.companyId || i.companyId === companyId).slice(0, MAX_PINNED_WATCHERS)
    : nextAll.slice(0, MAX_PINNED_WATCHERS);
}

export function isWatcherPinned(id: string, companyId?: string | null): boolean {
  return loadPinnedWatchers(companyId).some((i) => i.id === id);
}

/** Extract the exact live numeric string for a pinned row + column from a fresh StdReport payload. */
export function extractRowCellValue(
  report: StdReport,
  rowId: string,
  rowLabel: string,
  columnKey: string,
): string | null {
  const labelCol = report.columns[0]?.key ?? 'label';
  const row =
    report.rows.find((r) => r.id === rowId) ??
    report.rows.find(
      (r) =>
        (r.kind === 'grand' || r.kind === 'total' || r.kind === 'subtotal') &&
        String(r.cells[labelCol] ?? '').trim().toLowerCase() === rowLabel.trim().toLowerCase(),
    );
  if (!row) return null;

  const direct = row.cells[columnKey] ?? row.collapsedCells?.[columnKey];
  if (direct !== null && direct !== undefined && direct !== '') return toAmountString(String(direct));

  // Fallback to the primary money column if column key shifted (e.g. period label changed).
  const moneyCols = report.columns.filter((c) => c.type === 'money');
  for (let i = moneyCols.length - 1; i >= 0; i--) {
    const v = row.cells[moneyCols[i].key] ?? row.collapsedCells?.[moneyCols[i].key];
    if (v !== null && v !== undefined && v !== '') return toAmountString(String(v));
  }
  return null;
}

/** Exact decimal delta between the pinned baseline value and the latest live value. */
export function computeWatchDelta(pinnedValue: string | null, lastValue: string | null): WatchDelta | null {
  if (pinnedValue === null || lastValue === null) return null;
  try {
    const diff = Money.of(lastValue).minus(Money.of(pinnedValue));
    if (diff.isZero()) return { delta: '0.00', direction: 'flat' };
    return {
      delta: toAmountString(diff),
      direction: diff.isPositive() ? 'up' : 'down',
    };
  } catch {
    return null;
  }
}

/** Fetch live value for one watcher softly (returns null on permission/network error). */
export async function fetchLiveWatcherValue(item: PinnedWatchItem): Promise<string | null> {
  const qs = new URLSearchParams(item.params).toString();
  const url = `/api/reports/std/${encodeURIComponent(item.reportKey)}${qs ? `?${qs}` : ''}`;
  const report = await api.get<StdReport>(url).catch(() => null);
  if (!report) return null;
  return extractRowCellValue(report, item.rowId, item.rowLabel, item.columnKey);
}

/** Notify open tabs and watch strips that ledger data changed. */
export function broadcastDataChanged(): void {
  const storage = getStorage();
  const stamp = String(Date.now());
  try {
    storage?.setItem(DATA_CHANGED_STORAGE_KEY, stamp);
  } catch {
    // Ignore storage errors.
  }
  postSyncMessage({ type: 'data-changed', at: Number(stamp) });
}

/**
 * Subscribe to cross-tab / same-tab ledger updates (`bka:dataChangedAt`, `ironbooks-sync`)
 * and watcher list updates. Returns an unsubscribe cleanup callback.
 */
export function subscribeWatchSync(
  onDataChanged: () => void,
  onWatchListChanged: () => void,
): () => void {
  if (typeof window === 'undefined') return () => undefined;

  const onStorage = (e: StorageEvent) => {
    if (e.key === DATA_CHANGED_STORAGE_KEY) onDataChanged();
    else if (e.key === PINNED_WATCH_STORAGE_KEY) onWatchListChanged();
  };
  const onLocalWatchEvent = () => onWatchListChanged();

  window.addEventListener('storage', onStorage);
  window.addEventListener(PINNED_WATCH_EVENT, onLocalWatchEvent);

  let channel: BroadcastChannel | null = null;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(IRONBOOKS_SYNC_CHANNEL);
      channel.onmessage = (ev: MessageEvent) => {
        const msg = ev.data as { type?: string } | string | null;
        const t = typeof msg === 'string' ? msg : msg?.type;
        if (t === 'pinned-watch-changed') onWatchListChanged();
        else if (t) onDataChanged();
      };
    }
  } catch {
    channel = null;
  }

  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(PINNED_WATCH_EVENT, onLocalWatchEvent);
    try {
      channel?.close();
    } catch {
      // Ignore close errors.
    }
  };
}
