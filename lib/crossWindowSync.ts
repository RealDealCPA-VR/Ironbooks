/**
 * Cross-window live data sync for Ironbooks (multi-monitor Electron windows & browser tabs).
 *
 * Uses `BroadcastChannel('ironbooks-sync')` for instant same-origin notifications across windows
 * and tabs, paired with a `localStorage` (`bka:dataChangedAt`) write/listener fallback so:
 *  - browsers/environments without `BroadcastChannel` still sync across windows, and
 *  - existing listeners watching `bka:dataChangedAt` (e.g. Find Transactions, UndoToast) stay in
 *    step automatically.
 *
 * Deduplicates events that arrive over both channels by event ID, and guards SSR / restricted
 * storage cleanly.
 */

export const SYNC_CHANNEL_NAME = 'ironbooks-sync';
export const SYNC_STORAGE_KEY = 'bka:dataChangedAt';

export interface CrossWindowSyncEvent {
  id: string;
  at: number;
  source?: string;
}

export interface SubscribeSyncOptions {
  /**
   * Also fire the callback when `emitCrossWindowDataChange()` is called in the SAME window.
   * Defaults to `false` (matching native `BroadcastChannel` and `StorageEvent` semantics so
   * pages that already pass an `onMutated` callback do not double-fetch).
   */
  includeSameWindow?: boolean;
}

type Listener = (event: CrossWindowSyncEvent) => void;

let seq = 0;
const instanceId = `win-${Math.random().toString(36).slice(2, 10)}`;

/** Singleton BroadcastChannel bound to the current global BroadcastChannel constructor. */
let sharedChannel: BroadcastChannel | null = null;
let sharedChannelCtor: typeof BroadcastChannel | null = null;
let sharedChannelBound = false;

const crossWindowListeners = new Set<Listener>();
const sameWindowListeners = new Set<Listener>();
let storageBound = false;

/** Bounded ring of recently delivered event IDs so dual-transport delivery fires once. */
const SEEN_LIMIT = 64;
const seenIds: string[] = [];
const seenSet = new Set<string>();

function markSeen(id: string): boolean {
  if (seenSet.has(id)) return false;
  seenSet.add(id);
  seenIds.push(id);
  if (seenIds.length > SEEN_LIMIT) {
    const oldest = seenIds.shift();
    if (oldest) seenSet.delete(oldest);
  }
  return true;
}

function parsePayload(raw: unknown): CrossWindowSyncEvent | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    // Plain timestamp written by legacy/UndoToast `localStorage.setItem('bka:dataChangedAt', String(Date.now()))`
    if (/^\d+$/.test(trimmed)) {
      const at = Number(trimmed);
      return { id: `legacy:${trimmed}`, at: Number.isFinite(at) ? at : Date.now(), source: 'storage' };
    }
    try {
      return parsePayload(JSON.parse(trimmed));
    } catch {
      return null;
    }
  }
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.type === 'string' && obj.type !== 'data-changed') return null;
    const at = typeof obj.at === 'number' && Number.isFinite(obj.at) ? obj.at : Date.now();
    const id = typeof obj.id === 'string' && obj.id ? obj.id : `evt:${at}:${++seq}`;
    const source = typeof obj.source === 'string' && obj.source ? obj.source : undefined;
    return { id, at, ...(source ? { source } : {}) };
  }
  return null;
}

function deliverTo(targets: ReadonlySet<Listener>, event: CrossWindowSyncEvent): void {
  for (const cb of [...targets]) {
    try {
      cb(event);
    } catch {
      /* a failing subscriber must not break other listeners */
    }
  }
}

function handleIncomingCrossWindow(raw: unknown): void {
  if (raw && typeof raw === 'object' && (raw as Record<string, unknown>).instanceId === instanceId) {
    return;
  }
  const event = parsePayload(raw);
  if (!event) return;
  if (!markSeen(event.id)) return;
  deliverTo(crossWindowListeners, event);
}

function getChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined') return null;
  const Ctor = typeof BroadcastChannel === 'function' ? BroadcastChannel : null;
  if (!Ctor) return null;
  if (sharedChannel && sharedChannelCtor === Ctor) return sharedChannel;
  if (sharedChannel) {
    try {
      sharedChannel.close();
    } catch {
      /* ignore */
    }
    sharedChannel = null;
    sharedChannelBound = false;
  }
  try {
    sharedChannel = new Ctor(SYNC_CHANNEL_NAME);
    sharedChannelCtor = Ctor;
    return sharedChannel;
  } catch {
    sharedChannel = null;
    sharedChannelCtor = null;
    return null;
  }
}

function onChannelMessage(e: MessageEvent): void {
  handleIncomingCrossWindow(e.data);
}

function onStorageEvent(e: StorageEvent): void {
  if (e.key !== SYNC_STORAGE_KEY || e.newValue == null) return;
  handleIncomingCrossWindow(e.newValue);
}

function ensureListening(): void {
  if (typeof window === 'undefined') return;
  const ch = getChannel();
  if (ch && !sharedChannelBound) {
    ch.addEventListener('message', onChannelMessage);
    sharedChannelBound = true;
  }
  if (!storageBound) {
    window.addEventListener('storage', onStorageEvent);
    storageBound = true;
  }
}

function teardownIfIdle(): void {
  if (crossWindowListeners.size > 0 || sameWindowListeners.size > 0) return;
  if (sharedChannel && sharedChannelBound) {
    try {
      sharedChannel.removeEventListener('message', onChannelMessage);
      sharedChannel.close();
    } catch {
      /* ignore */
    }
    sharedChannel = null;
    sharedChannelCtor = null;
    sharedChannelBound = false;
  }
  if (storageBound && typeof window !== 'undefined') {
    window.removeEventListener('storage', onStorageEvent);
    storageBound = false;
  }
}

/**
 * Notify other open Ironbooks windows / tabs that financial data changed so live reports,
 * registers, and lists can refresh in-place without losing scroll position.
 */
export function emitCrossWindowDataChange(source?: string): void {
  if (typeof window === 'undefined') return;
  const at = Date.now();
  const id = `${at}:${++seq}:${Math.random().toString(36).slice(2, 8)}`;
  const payload = { type: 'data-changed' as const, id, at, instanceId, ...(source ? { source } : {}) };

  const ch = getChannel();
  if (ch) {
    try {
      ch.postMessage(payload);
    } catch {
      /* channel closed or unavailable: localStorage fallback still runs below */
    }
  }

  try {
    window.localStorage?.setItem(SYNC_STORAGE_KEY, JSON.stringify({ id, at, ...(source ? { source } : {}) }));
  } catch {
    /* storage blocked (private mode / sandbox): BroadcastChannel alone suffices */
  }

  if (sameWindowListeners.size > 0) {
    deliverTo(sameWindowListeners, { id, at, ...(source ? { source } : {}) });
  }
}

/**
 * Subscribe to cross-window data change notifications. Returns an unsubscribe function.
 * Safe to call in SSR or browsers without `BroadcastChannel` / `localStorage`.
 */
export function subscribeCrossWindowDataChange(
  cb: Listener,
  opts?: SubscribeSyncOptions,
): () => void {
  if (typeof window === 'undefined') return () => {};
  crossWindowListeners.add(cb);
  if (opts?.includeSameWindow) sameWindowListeners.add(cb);
  ensureListening();

  return () => {
    crossWindowListeners.delete(cb);
    sameWindowListeners.delete(cb);
    teardownIfIdle();
  };
}

/** Reset internal channel/seen caches (intended for unit tests). */
export function _resetCrossWindowSyncForTest(): void {
  crossWindowListeners.clear();
  sameWindowListeners.clear();
  seenIds.length = 0;
  seenSet.clear();
  teardownIfIdle();
}
