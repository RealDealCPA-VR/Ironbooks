/**
 * Pillar 1: Side-by-Side Split-Screen Workspaces & Multi-Monitor Tear-Off Windows.
 *
 * Verifies:
 *  - lib/crossWindowSync.ts (BroadcastChannel + localStorage fallback, deduplication, SSR safety)
 *  - lib/windowList.ts tear-off path sanitization + Electron/browser fallback
 *  - components/SplitDocumentViewer.tsx, components/SideDrawer.tsx, components/TransactionDrawer.tsx
 *    exports, pure helpers, and contracts
 *  - electron/security.js, electron/preload.js, electron/main.js tear-off security & lifecycle invariants
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  SYNC_CHANNEL_NAME,
  SYNC_STORAGE_KEY,
  _resetCrossWindowSyncForTest,
  emitCrossWindowDataChange,
  subscribeCrossWindowDataChange,
  type CrossWindowSyncEvent,
} from '@/lib/crossWindowSync';
import { sanitizeTearOffHref, tearOffWindow } from '@/lib/windowList';
import SplitDocumentViewer, {
  ZOOM_DEFAULT,
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  detectDocumentKind,
  isSafeViewerUrl,
  nextRotation,
} from '@/components/SplitDocumentViewer';
import SideDrawer, { DRAWER_WIDTHS, resolveDrawerWidth } from '@/components/SideDrawer';
import TransactionDrawer, {
  INSPECT_MODE_COOKIE,
  isControlAccount,
  parseInspectMode,
  readInspectMode,
  useInspectMode,
  writeInspectMode,
} from '@/components/TransactionDrawer';

const require = createRequire(import.meta.url);
/* eslint-disable @typescript-eslint/no-require-imports */
const security = require('../electron/security.js');
/* eslint-enable @typescript-eslint/no-require-imports */

const ROOT = path.resolve(__dirname, '..');

/** Lightweight in-memory BroadcastChannel hub mimicking browser cross-window delivery. */
function makeMockBroadcastChannelClass() {
  const channelsByName = new Map<string, Set<MockChannel>>();

  class MockChannel {
    readonly name: string;
    closed = false;
    private listeners = new Set<(e: MessageEvent) => void>();

    constructor(name: string) {
      this.name = name;
      let set = channelsByName.get(name);
      if (!set) {
        set = new Set();
        channelsByName.set(name, set);
      }
      set.add(this);
    }

    addEventListener(type: string, fn: (e: MessageEvent) => void) {
      if (type === 'message') this.listeners.add(fn);
    }

    removeEventListener(type: string, fn: (e: MessageEvent) => void) {
      if (type === 'message') this.listeners.delete(fn);
    }

    postMessage(data: unknown) {
      if (this.closed) throw new Error('Channel closed');
      const peers = channelsByName.get(this.name);
      if (!peers) return;
      for (const peer of peers) {
        if (peer === this || peer.closed) continue;
        const ev = { data } as MessageEvent;
        for (const fn of peer.listeners) fn(ev);
      }
    }

    close() {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }

  return { MockChannel, channelsByName };
}

/** Minimal window/storage stub for Node Vitest environment. */
function installMockWindow(opts: {
  broadcastChannel?: typeof BroadcastChannel | undefined;
  origin?: string;
  ironbooksDesktop?: Record<string, unknown>;
  open?: ReturnType<typeof vi.fn>;
} = {}) {
  const listeners = new Map<string, Set<(ev: Event) => void>>();
  const store = new Map<string, string>();
  const mockWin = {
    location: { origin: opts.origin ?? 'http://localhost:51234' },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, String(v));
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
    addEventListener: (type: string, fn: (ev: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (ev: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent: (ev: Event) => {
      for (const fn of [...(listeners.get(ev.type) ?? [])]) fn(ev);
      return true;
    },
    open: opts.open ?? vi.fn(),
    ...(opts.ironbooksDesktop ? { ironbooksDesktop: opts.ironbooksDesktop } : {}),
  };

  vi.stubGlobal('window', mockWin);
  if ('broadcastChannel' in opts) {
    vi.stubGlobal('BroadcastChannel', opts.broadcastChannel);
  }
  return { mockWin, store, listeners };
}

afterEach(() => {
  _resetCrossWindowSyncForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// 1. Cross-window sync (lib/crossWindowSync.ts)
// ---------------------------------------------------------------------------

describe('lib/crossWindowSync.ts', () => {
  it('guards SSR cleanly when window is undefined', () => {
    vi.stubGlobal('window', undefined);
    const cb = vi.fn();
    const unsub = subscribeCrossWindowDataChange(cb);
    expect(() => emitCrossWindowDataChange('ssr-test')).not.toThrow();
    expect(() => unsub()).not.toThrow();
    expect(cb).not.toHaveBeenCalled();
  });

  it('delivers messages across windows via BroadcastChannel("ironbooks-sync") and deduplicates storage echo', () => {
    const { MockChannel, channelsByName } = makeMockBroadcastChannelClass();
    const { mockWin, store } = installMockWindow({
      broadcastChannel: MockChannel as unknown as typeof BroadcastChannel,
    });

    const received: CrossWindowSyncEvent[] = [];
    const unsub = subscribeCrossWindowDataChange((ev) => received.push(ev));

    // Simulate a second window emitting over the shared BroadcastChannel + storage event.
    const otherWindowChannel = new MockChannel(SYNC_CHANNEL_NAME);
    const eventPayload = {
      type: 'data-changed',
      id: 'evt-remote-1',
      at: 1700000100000,
      instanceId: 'other-window',
      source: 'reclassify',
    };
    otherWindowChannel.postMessage(eventPayload);
    // Same event arriving via storage fallback must be deduplicated.
    mockWin.dispatchEvent({
      type: 'storage',
      key: SYNC_STORAGE_KEY,
      newValue: JSON.stringify({ id: 'evt-remote-1', at: 1700000100000, source: 'reclassify' }),
    } as unknown as StorageEvent);

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ id: 'evt-remote-1', at: 1700000100000, source: 'reclassify' });

    // Local emit writes localStorage fallback and posts to remote peers (not self by default).
    const peerEvents: unknown[] = [];
    otherWindowChannel.addEventListener('message', (e) => peerEvents.push(e.data));
    emitCrossWindowDataChange('transaction-drawer:reclassify');

    expect(peerEvents).toHaveLength(1);
    expect((peerEvents[0] as { source?: string }).source).toBe('transaction-drawer:reclassify');
    expect(store.has(SYNC_STORAGE_KEY)).toBe(true);
    expect(received).toHaveLength(1);

    unsub();
    otherWindowChannel.close();
    expect(channelsByName.get(SYNC_CHANNEL_NAME)?.size ?? 0).toBe(0);
  });

  it('falls back cleanly to localStorage ("bka:dataChangedAt") when BroadcastChannel is unavailable', () => {
    const { mockWin, store } = installMockWindow({ broadcastChannel: undefined });
    const received: CrossWindowSyncEvent[] = [];
    const unsub = subscribeCrossWindowDataChange((ev) => received.push(ev));

    emitCrossWindowDataChange('bills');
    const stored = store.get(SYNC_STORAGE_KEY);
    expect(stored).toBeTruthy();
    expect(JSON.parse(stored!).source).toBe('bills');

    // Legacy plain numeric timestamp written by UndoToast.tsx is accepted too.
    mockWin.dispatchEvent({
      type: 'storage',
      key: SYNC_STORAGE_KEY,
      newValue: '1700000200000',
    } as unknown as StorageEvent);

    expect(received).toHaveLength(1);
    expect(received[0].at).toBe(1700000200000);

    // Unrelated storage keys are ignored.
    mockWin.dispatchEvent({
      type: 'storage',
      key: 'some-other-key',
      newValue: '123',
    } as unknown as StorageEvent);
    expect(received).toHaveLength(1);

    unsub();
  });

  it('notifies same-window subscribers when includeSameWindow is true', () => {
    installMockWindow({ broadcastChannel: undefined });
    const received: CrossWindowSyncEvent[] = [];
    const unsub = subscribeCrossWindowDataChange((ev) => received.push(ev), { includeSameWindow: true });

    emitCrossWindowDataChange('inline-reclassify');
    expect(received).toHaveLength(1);
    expect(received[0].source).toBe('inline-reclassify');

    unsub();
  });
});

// ---------------------------------------------------------------------------
// 2. Tear-off window safety & fallback (lib/windowList.ts)
// ---------------------------------------------------------------------------

describe('lib/windowList.ts tear-off path safety', () => {
  it('accepts valid same-origin in-app paths with query strings and hashes', () => {
    expect(sanitizeTearOffHref('/reports/profit-loss?dates=this_month#top')).toBe(
      '/reports/profit-loss?dates=this_month#top',
    );
    expect(sanitizeTearOffHref(' /registers/acc-1?entry=je-9 ')).toBe('/registers/acc-1?entry=je-9');
    expect(sanitizeTearOffHref('/bills')).toBe('/bills');
  });

  it('rejects external origins, protocol-relative URLs, backslash escapes, javascript:, data:, and control chars', () => {
    for (const bad of [
      '',
      '   ',
      null,
      undefined,
      'https://evil.example/steal',
      'http://localhost:51234/bills',
      '//evil.example/bills',
      '/\\evil.example/bills',
      'javascript:alert(1)',
      'JAVASCRIPT:void(0)',
      'data:text/html,<script>alert(1)</script>',
      'file:///C:/Windows/System32/calc.exe',
      'bills/123',
      '/../etc/passwd',
      '/bills/../../admin',
      '/%2e%2e/secret',
      '/bills\r\nLocation: https://evil.example',
      '/bills\u0000evil',
      '/' + 'a'.repeat(3000),
    ]) {
      expect(sanitizeTearOffHref(bad as string), String(bad)).toBeNull();
    }
  });

  it('delegates to window.ironbooksDesktop.tearOffWindow when available in Electron', async () => {
    const tearOffSpy = vi.fn().mockResolvedValue({ ok: true });
    const openSpy = vi.fn();
    installMockWindow({ ironbooksDesktop: { tearOffWindow: tearOffSpy }, open: openSpy });

    const ok = await tearOffWindow('/reports/balance-sheet?dates=ytd', 'Balance Sheet');
    expect(ok).toBe(true);
    expect(tearOffSpy).toHaveBeenCalledWith('/reports/balance-sheet?dates=ytd', 'Balance Sheet');
    expect(openSpy).not.toHaveBeenCalled();

    // Unsafe href never reaches Electron IPC.
    expect(await tearOffWindow('javascript:alert(1)', 'Bad')).toBe(false);
    expect(await tearOffWindow('//evil.example/x', 'Bad')).toBe(false);
    expect(tearOffSpy).toHaveBeenCalledTimes(1);
  });

  it('falls back to same-origin window.open(..., "noopener,...") in regular browsers', async () => {
    const openSpy = vi.fn();
    installMockWindow({ origin: 'http://localhost:3000', open: openSpy });

    const ok = await tearOffWindow('/reconcile?account=ba-1', 'Reconcile');
    expect(ok).toBe(true);
    expect(openSpy).toHaveBeenCalledWith(
      'http://localhost:3000/reconcile?account=ba-1',
      '_blank',
      expect.stringContaining('noopener'),
    );

    // Unsafe href never calls window.open.
    expect(await tearOffWindow('https://evil.example/phish')).toBe(false);
    expect(openSpy).toHaveBeenCalledTimes(1);
  });

  it('guards SSR cleanly when window is undefined', async () => {
    vi.stubGlobal('window', undefined);
    expect(await tearOffWindow('/bills', 'Bills')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 3. SplitDocumentViewer, SideDrawer, TransactionDrawer exports & contracts
// ---------------------------------------------------------------------------

describe('SplitDocumentViewer, SideDrawer, and TransactionDrawer contracts', () => {
  it('SplitDocumentViewer exports zoom/rotation/mime/url helpers within safe bounds', () => {
    expect(typeof SplitDocumentViewer).toBe('function');
    expect(ZOOM_MIN).toBe(50);
    expect(ZOOM_MAX).toBe(250);
    expect(ZOOM_DEFAULT).toBe(100);
    expect(clampZoom(10)).toBe(50);
    expect(clampZoom(175)).toBe(175);
    expect(clampZoom(400)).toBe(250);
    expect(clampZoom(Number.NaN)).toBe(100);

    expect(nextRotation(0)).toBe(90);
    expect(nextRotation(90)).toBe(180);
    expect(nextRotation(180)).toBe(270);
    expect(nextRotation(270)).toBe(0);

    expect(detectDocumentKind('application/pdf', 'stmt.pdf')).toBe('pdf');
    expect(detectDocumentKind(null, 'statement.PDF')).toBe('pdf');
    expect(detectDocumentKind('image/jpeg', 'receipt.jpg')).toBe('image');
    expect(detectDocumentKind('image/png', null)).toBe('image');
    expect(detectDocumentKind('image/webp', 'scan.webp')).toBe('image');
    // SVG / HTML / executables are never rendered inline.
    expect(detectDocumentKind('image/svg+xml', 'evil.svg')).toBe('unsupported');
    expect(detectDocumentKind('text/html', 'evil.html')).toBe('unsupported');
    expect(detectDocumentKind('application/octet-stream', 'setup.exe')).toBe('unsupported');

    expect(isSafeViewerUrl('/api/attachments/abc?inline=1')).toBe(true);
    expect(isSafeViewerUrl('blob:http://localhost:3000/1234')).toBe(true);
    expect(isSafeViewerUrl('blob:javascript:alert(1)')).toBe(false);
    expect(isSafeViewerUrl('blob:null/1234')).toBe(false);
    expect(isSafeViewerUrl('blob:file:///C:/secret')).toBe(false);
    expect(isSafeViewerUrl('javascript:alert(1)')).toBe(false);
    expect(isSafeViewerUrl('https://evil.example/doc.pdf')).toBe(false);
    expect(isSafeViewerUrl('//evil.example/doc.pdf')).toBe(false);
    expect(isSafeViewerUrl('/\\evil.example/doc.pdf')).toBe(false);

    // When window.location.origin is present, blob: URLs must match the same origin.
    installMockWindow({ origin: 'http://localhost:51234' });
    expect(isSafeViewerUrl('blob:http://localhost:51234/abc-123')).toBe(true);
    expect(isSafeViewerUrl('blob:https://evil.example/abc-123')).toBe(false);
    expect(isSafeViewerUrl('blob:http://localhost:3000/abc-123')).toBe(false);
  });

  it('SideDrawer exports width clamping, cleans up resize listeners, and guards Escape + TypeaheadSelect blur', () => {
    expect(typeof SideDrawer).toBe('function');
    expect(DRAWER_WIDTHS.lg).toBeGreaterThanOrEqual(480);
    expect(resolveDrawerWidth(100)).toBe(380);
    expect(resolveDrawerWidth(600)).toBe(600);
    expect(resolveDrawerWidth(5000)).toBe(920);

    const src = fs.readFileSync(path.join(ROOT, 'components', 'SideDrawer.tsx'), 'utf8');
    expect(src).toContain('e.defaultPrevented');
    expect(src).toContain('createPortal');
    expect(src).toContain('resizeCleanupRef');
    expect(src).toContain('data-shortcut="cancel"');
    expect(src).toContain('data-modal-backdrop=""');
  });

  it('TransactionDrawer persists ib-inspect-mode cleanly and wires permission-gated reclassify + cross-window sync', () => {
    expect(typeof TransactionDrawer).toBe('function');
    expect(typeof useInspectMode).toBe('function');
    expect(INSPECT_MODE_COOKIE).toBe('ib-inspect-mode');
    expect(parseInspectMode('modal')).toBe('modal');
    expect(parseInspectMode('drawer')).toBe('drawer');
    expect(parseInspectMode('anything-else')).toBe('drawer');

    const { store } = installMockWindow();
    let cookieJar = '';
    vi.stubGlobal('document', {
      get cookie() {
        return cookieJar;
      },
      set cookie(v: string) {
        cookieJar = v.split(';')[0];
      },
    });

    expect(readInspectMode()).toBe('drawer');
    writeInspectMode('modal');
    expect(readInspectMode()).toBe('modal');
    expect(cookieJar).toContain('ib-inspect-mode=modal');
    expect(store.get(INSPECT_MODE_COOKIE)).toBe('modal');

    writeInspectMode('drawer');
    expect(readInspectMode()).toBe('drawer');

    const src = fs.readFileSync(path.join(ROOT, 'components', 'TransactionDrawer.tsx'), 'utf8');
    expect(src).toContain('/api/journal-entries/');
    expect(src).toContain('/api/accountant/reclassify');
    expect(src).toContain('emitCrossWindowDataChange');
    expect(src).toContain('sourceRefLink');
    expect(src).toContain("canDo(me, 'accounting', 'modify')");
    expect(src).toContain("t?.closest('[data-side-drawer]')");
    expect(src).toContain('isControlAccount({');
    expect(src).toContain('!isLineControl && (showClassPicker || Boolean(l.classId))');

    // Control accounts (including 1000 Checking, bank, credit card, AR/AP, inventory, UF) are always locked.
    expect(isControlAccount({ code: '1000', name: 'Checking' })).toBe(true);
    expect(isControlAccount({ code: '1000', type: 'asset', subtype: 'checking', name: 'Business Checking' })).toBe(true);
    expect(isControlAccount({ code: '1010', type: 'asset', subtype: 'savings', name: 'Business Savings' })).toBe(true);
    expect(isControlAccount({ code: '1099', type: 'bank', name: 'Operating Bank' })).toBe(true);
    expect(isControlAccount({ code: '2150', type: 'credit_card', name: 'Corporate Card' })).toBe(true);
    expect(isControlAccount({ code: '2150', type: 'liability', subtype: 'credit_card', name: 'Visa' })).toBe(true);
    expect(isControlAccount({ code: '1200', type: 'asset', subtype: 'accounts_receivable' })).toBe(true);
    expect(isControlAccount({ code: '2000', type: 'liability', subtype: 'accounts_payable' })).toBe(true);
    expect(isControlAccount({ code: '1300', type: 'asset', subtype: 'inventory' })).toBe(true);
    expect(isControlAccount({ code: '1050', type: 'asset', subtype: 'undeposited_funds' })).toBe(true);
    expect(isControlAccount({ code: '6300', type: 'expense', subtype: 'operating_expenses', name: 'Office Supplies' })).toBe(false);
    expect(isControlAccount(undefined)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 4. Electron security & tear-off lifecycle invariants
// ---------------------------------------------------------------------------

describe('Electron tear-off window security & lifecycle invariants', () => {
  const APP = 'http://localhost:51234';

  it('electron/security.js tearOffTargetUrl accepts only same-origin relative paths', () => {
    expect(security.isSafeTearOffPath('/reports/profit-loss?dates=ytd')).toBe(true);
    expect(security.tearOffTargetUrl('/reports/profit-loss?dates=ytd', APP)).toBe(
      `${APP}/reports/profit-loss?dates=ytd`,
    );
    expect(security.tearOffTargetUrl('/bills?open=123#lines', 'https://office.tail1234.ts.net:47800')).toBe(
      'https://office.tail1234.ts.net:47800/bills?open=123#lines',
    );

    for (const bad of [
      '',
      'https://evil.example/x',
      'http://localhost:3000/x',
      'http://localhost:51234/x',
      '//evil.example/x',
      '/\\evil.example/x',
      'javascript:alert(1)',
      'data:text/html,hi',
      'file:///etc/passwd',
      'mailto:a@b.test',
      '/../etc/passwd',
      '/bills/../../admin',
      '/%2e%2e/secret',
      '/x\nSet-Cookie: a=1',
      null,
      undefined,
      123,
    ]) {
      expect(security.tearOffTargetUrl(bad, APP), String(bad)).toBeNull();
    }
    expect(security.tearOffTargetUrl('/bills', null)).toBeNull();
    expect(security.tearOffTargetUrl('/bills', 'not-a-url')).toBeNull();
  });

  it('electron/preload.js exposes bookkeeper.tearOffWindow only on non-shell pages', () => {
    const preload = fs.readFileSync(path.join(ROOT, 'electron', 'preload.js'), 'utf8');
    expect(preload).toContain("if (!shellPage) contextBridge.exposeInMainWorld('bookkeeper'");
    expect(preload).toContain('tearOffWindow:');
    expect(preload).toContain("ipcRenderer.invoke('window:tearOff'");
  });

  it('electron/main.js and electron/tearOffWindow.js harden window:tearOff, validate same-origin paths, and track cleanup', () => {
    const main = fs.readFileSync(path.join(ROOT, 'electron', 'main.js'), 'utf8');
    const helper = fs.readFileSync(path.join(ROOT, 'electron', 'tearOffWindow.js'), 'utf8');
    const handlerStart = main.indexOf("ipcMain.handle('window:tearOff'");
    expect(handlerStart).toBeGreaterThan(-1);
    const handler = main.slice(handlerStart, main.indexOf('// The application menu is not shown as a bar', handlerStart));
    expect(handler).toContain('fromAppOrigin(e)');
    expect(handler).toContain('openingCompany || closingInProgress');
    expect(handler).toContain('security.tearOffTargetUrl(');
    expect(handler).toContain('createTearOffWindow(');
    expect(handler).toContain('tearOffWindows.add(child)');
    expect(main).toContain('closeAllTearOffWindows();');
    expect(helper).toContain('contextIsolation: true');
    expect(helper).toContain('nodeIntegration: false');
    expect(helper).toContain('sandbox: true');
    expect(helper).toContain('webSecurity: true');
    expect(helper).toContain('webviewTag: false');
    expect(helper).toContain('spellcheck: true');
    expect(helper).toContain('navigateOnDragDrop: false');
  });

  it('WindowList and target pages wire pop-out and SplitDocumentViewer cleanly', () => {
    const wl = fs.readFileSync(path.join(ROOT, 'components', 'WindowList.tsx'), 'utf8');
    expect(wl).toContain('tearOffWindow');
    expect(wl).toContain('Pop out to new window');

    for (const rel of ['app/reconcile/page.tsx', 'app/bills/page.tsx', 'app/receipts/page.tsx']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      expect(src, rel).toContain('SplitDocumentViewer');
    }

    // StdReportView silent in-place refresh keeps <StdReportTable> & docked <TransactionDrawer> mounted.
    const reportView = fs.readFileSync(path.join(ROOT, 'app', 'reports', '_components', 'StdReportView.tsx'), 'utf8');
    expect(reportView).toContain('await run(runParams, { silent: true })');
  });
});
