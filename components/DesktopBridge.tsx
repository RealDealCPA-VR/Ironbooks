'use client';
/**
 * Renderer-side bridge for the Electron shell. Mounted once in app/layout.tsx.
 *
 * Subscribes to the main-process IPC channels exposed by electron/preload.js
 * (window.bookkeeper.onMenu / onNavigate) so the native application menu actually works:
 *  - Reports submenu        -> client-side navigation to the report page
 *  - File > Import Bank File -> /banking (import flow lives there)
 *  - File > Backup Company   -> /backup
 *  - File > New/Open Company -> /companies (company management/switcher)
 *  - File > Create Portable Company File / Export Shareable Ledger -> fetch + native Save
 *  - File > View Transaction Log -> /transaction-log
 *  - File / Help > Try It on a Copy -> make the sandbox copy (lib/sandboxClient.ts)
 *  - app updates (electron/main.js) -> small bottom-left update pill that expands into a popover
 *    with Download & install, progress, and Restart & install now
 *
 * Renders nothing in the browser (window.bookkeeper is absent outside Electron) and
 * nothing in the desktop shell until a newer version has been published.
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Download, RefreshCw, X } from 'lucide-react';
import { Button, toast, toastError } from '@/components/ui';
import { startSandbox } from '@/lib/sandboxClient';
import { saveShareableLedger } from '@/lib/companyFileClient';
import { historyGuarded, navigateGuarded } from '@/lib/shortcuts';
import { requestRefresh } from '@/components/LeaveGuard';
import { openHelpWindow } from '@/components/ShortcutsHelp';
import { OPEN_PRODUCT_INFO_EVENT } from '@/components/ProductInfo';
import { OPEN_WINDOW_LIST_EVENT, WINDOW_COMMAND_EVENT, type WindowCommand } from '@/components/WindowList';
import { CUSTOMIZE_FAVORITES_EVENT } from '@/components/FavoritesMenu';
import { SetClosingDateHost, openSetClosingDate } from '@/components/SetClosingDateDialog';

/**
 * Desktop menu items that act in the page (electron/main.js sends them as 'menu' actions). Back /
 * Forward and View > Refresh go through the leave-this-form check, never straight to the window.
 */
const PAGE_MENU_ACTIONS: Record<string, () => void> = {
  refresh: () => requestRefresh(),
  'history-back': () => void historyGuarded('back'),
  'history-forward': () => void historyGuarded('forward'),
  'keyboard-shortcuts': () => openHelpWindow('shortcuts'),
  help: () => openHelpWindow('page'),
  'product-info': () => window.dispatchEvent(new Event(OPEN_PRODUCT_INFO_EVENT)),
  'window-list': () => window.dispatchEvent(new Event(OPEN_WINDOW_LIST_EVENT)),
  'customize-favorites': () => window.dispatchEvent(new Event(CUSTOMIZE_FAVORITES_EVENT)),
  // Edit > New / Edit / Delete / Memorize / Insert Line …: press the QuickBooks key on the focused
  // field (or the page), so the menu does exactly what the key does there.
  'edit-new': () => replayKey('Ctrl+N'),
  'edit-edit': () => replayKey('Ctrl+E'),
  'edit-delete': () => replayKey('Ctrl+D'),
  'edit-memorize': () => replayKey('Ctrl+M'),
  'edit-insert-line': () => replayKey('Ctrl+Insert'),
  'edit-delete-line': () => replayKey('Ctrl+Delete'),
  'edit-go-to-transfer': () => replayKey('Ctrl+G'),
  'edit-history': () => replayKey('Ctrl+H'),
  'edit-journal': () => replayKey('Ctrl+Y'),
  ...Object.fromEntries(
    (['close', 'next', 'prev'] as WindowCommand[]).map((action) => [
      `window-${action}`,
      () => window.dispatchEvent(new CustomEvent(WINDOW_COMMAND_EVENT, { detail: { action } })),
    ]),
  ),
};

/** Press a key combination like "Ctrl+Insert" on the focused element (Edit menu items). */
function replayKey(combo: string) {
  const parts = combo.split('+');
  const name = parts.pop() ?? '';
  const key = name.length === 1 ? name.toLowerCase() : name;
  const target = (document.activeElement as HTMLElement | null) ?? document.body;
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code: name.length === 1 ? `Key${name.toUpperCase()}` : name,
      ctrlKey: parts.includes('Ctrl'),
      shiftKey: parts.includes('Shift'),
      altKey: parts.includes('Alt'),
      bubbles: true,
      cancelable: true,
    }),
  );
}

type Unsubscribe = (() => void) | void;
/** Mirrors updateState in electron/main.js. */
export interface UpdateState {
  state: 'idle' | 'checking' | 'none' | 'available' | 'downloading' | 'ready' | 'error';
  version?: string;
  percent?: number;
  message?: string;
  /** Set when the user asked again (Help > Check for Updates). */
  reshow?: boolean;
}

export type UpdatePillTone = 'info' | 'ready' | 'error';

export interface UpdatePillMeta {
  visible: boolean;
  label: string;
  title: string;
  body: string;
  tone: UpdatePillTone;
}

function clampPercent(percent?: number): number {
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return 0;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

/**
 * Pure display metadata for the bottom-left update pill and its expandable popover.
 */
export function updatePillMeta(
  update: UpdateState,
  currentVersion: string | undefined = process.env.NEXT_PUBLIC_APP_VERSION,
): UpdatePillMeta {
  const visible = ['available', 'downloading', 'ready', 'error'].includes(update.state);
  if (!visible) {
    return { visible: false, label: '', title: '', body: '', tone: 'info' };
  }
  const version = update.version?.trim();
  const newVersion = version ? `Ironbooks ${version}` : 'A new version of Ironbooks';
  const current = currentVersion?.trim();
  if (update.state === 'available') {
    return {
      visible: true,
      label: version ? `Update v${version}` : 'Update available',
      title: 'Update available',
      body: `${newVersion} is available${current ? ` (you have ${current})` : ''}. Download and install it now?`,
      tone: 'info',
    };
  }
  if (update.state === 'downloading') {
    const pct = clampPercent(update.percent);
    return {
      visible: true,
      label: `Updating… ${pct}%`,
      title: 'Downloading update…',
      body: `${newVersion} is downloading. You can keep working.`,
      tone: 'info',
    };
  }
  if (update.state === 'ready') {
    return {
      visible: true,
      label: 'Restart to update',
      title: 'Update ready',
      body: `${newVersion} has been downloaded. Restart now, or it installs the next time you close the app.`,
      tone: 'ready',
    };
  }
  return {
    visible: true,
    label: 'Update failed',
    title: 'Update failed',
    body: `${newVersion} could not be downloaded${update.message ? `: ${update.message}` : '.'}`,
    tone: 'error',
  };
}
interface DesktopBridgeApi {
  isDesktop?: boolean;
  onMenu?: (cb: (action: string) => void) => Unsubscribe;
  onNavigate?: (cb: (route: string) => void) => Unsubscribe;
  /** 'cancelled': the person chose to keep a form they were typing (nothing happens). */
  quitAndInstall?: () => Promise<boolean | 'cancelled'>;
  updates?: {
    status?: () => Promise<UpdateState>;
    onChange?: (cb: (state: UpdateState) => void) => Unsubscribe;
    download?: () => Promise<boolean>;
  };
  company?: { newFile?: () => Promise<unknown>; open?: () => Promise<unknown> };
  spellcheck?: { setEnabled?: (enabled: boolean) => Promise<unknown> };
  dialogs?: { confirm?: (message: string) => boolean; alert?: (message: string) => void };
}

/**
 * In the desktop app, window.confirm / window.alert go through the main process (preload
 * `dialogs`): after Chromium's own dialog closed, Electron on Windows left the window refusing
 * clicks and keystrokes (a register stopped responding after a "date is more than 90 days in the
 * past" warning). Same synchronous true / false for every caller.
 */
function installDesktopDialogs(): void {
  if (typeof window === 'undefined') return;
  const b = (window as unknown as { bookkeeper?: DesktopBridgeApi }).bookkeeper;
  const d = b?.dialogs;
  if (!b?.isDesktop || !d?.confirm || !d.alert) return;
  const w = window as unknown as { __ibDialogs?: boolean };
  if (w.__ibDialogs) return;
  w.__ibDialogs = true;
  const confirmFn = d.confirm;
  const alertFn = d.alert;
  window.confirm = (message?: string) => Boolean(confirmFn(String(message ?? '')));
  window.alert = (message?: unknown) => alertFn(String(message ?? ''));
}
installDesktopDialogs();

function bridge(): DesktopBridgeApi | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { bookkeeper?: DesktopBridgeApi }).bookkeeper;
}

const MENU_ROUTES: Record<string, string> = {
  import: '/banking',
  // filecrypto: the portable file is offered with a password (on by default) on the Company File page.
  'portable-create': '/company-file?share=portable',
  backup: '/backup',
  'transaction-log': '/transaction-log',
};

/** File-menu exports that fetch from the local server (with the session) and save natively. */
const MENU_EXPORTS: Record<string, { run: () => Promise<string | null>; done: string }> = {
  'shareable-xlsx': { run: () => saveShareableLedger('xlsx'), done: 'Shareable ledger (Excel) saved' },
  'shareable-pdf': { run: () => saveShareableLedger('pdf'), done: 'Shareable ledger (PDF) saved' },
};

/** While the bottom-left update pill is visible, push the sidebar footer above it on screen. */
const SIDEBAR_CLEARANCE_CSS =
  '@media screen { aside[data-shell-chrome] { padding-bottom: 3.25rem !important; } }';

export default function DesktopBridge() {
  const router = useRouter();
  const [update, setUpdate] = useState<UpdateState>({ state: 'idle' });
  const [expanded, setExpanded] = useState(false);
  const [startingDownload, setStartingDownload] = useState(false);
  const [installing, setInstalling] = useState(false);
  const pathname = usePathname();
  const myPrefsApplied = useRef(false);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const pillRef = useRef<HTMLButtonElement | null>(null);
  const popoverId = useId();

  // My Preferences in the desktop shell: spell checking on/off, and "Show the Reminders list
  // when I open the company" (once per app session). Raw fetch on purpose: before sign-in it
  // just fails quietly (no redirect), and we retry on the next navigation.
  useEffect(() => {
    const b = bridge();
    if (!b?.isDesktop || myPrefsApplied.current) return;
    if (pathname?.startsWith('/portal') || ['/login', '/signup', '/unlock', '/reset-password'].includes(pathname ?? '')) return;
    let cancelled = false;
    fetch('/api/preferences/my', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((my: { spellCheckEnabled?: boolean; showRemindersAtStartup?: boolean } | null) => {
        if (!my || cancelled) return;
        myPrefsApplied.current = true;
        void b.spellcheck?.setEnabled?.(my.spellCheckEnabled !== false);
        try {
          if (my.showRemindersAtStartup && !sessionStorage.getItem('bka:reminders-shown')) {
            sessionStorage.setItem('bka:reminders-shown', '1');
            if (pathname !== '/reminders') router.push('/reminders');
          }
        } catch {
          /* storage unavailable: skip the startup reminder */
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [pathname, router]);

  useEffect(() => {
    const b = bridge();
    if (!b?.isDesktop) return;

    let alive = true;
    let receivedChange = false;
    const offUpdate = b.updates?.onChange?.((s) => {
      receivedChange = true;
      setUpdate(s);
      // Help > Check for Updates re-sends the current state: expand the popover.
      if (s.reshow) setExpanded(true);
    });
    // Updates found before this page loaded (e.g. on the sign-in screen) are picked up here.
    b.updates?.status?.()
      .then((s) => {
        if (!alive || receivedChange || !s) return;
        setUpdate(s);
        if (s.reshow) setExpanded(true);
      })
      .catch(() => {});

    const offMenu = b.onMenu?.((action) => {
      // New/Open Company open native folder dialogs (the company-file model lives in the shell).
      if (action === 'new-company') {
        b.company?.newFile?.();
        return;
      }
      if (action === 'open-company') {
        b.company?.open?.();
        return;
      }
      // Accountant / Company / File > Utilities > Set Closing Date: the dialog opens over this window.
      if (action === 'set-closing-date') {
        openSetClosingDate();
        return;
      }
      // File > Save Company File Now finished.
      if (action === 'company-file-saved') {
        toast('Company file saved.', 'success');
        return;
      }
      // File / Help > Try It on a Copy: one click makes the copy and the shell relaunches into it.
      if (action === 'sandbox-start') {
        toast('Making a copy of your company file…', 'info');
        startSandbox().catch((err) => {
          toastError(err, 'The sandbox copy could not be made.');
          router.push('/sandbox');
        });
        return;
      }
      const pageAction = PAGE_MENU_ACTIONS[action];
      if (pageAction) {
        pageAction();
        return;
      }
      const exp = MENU_EXPORTS[action];
      if (exp) {
        toast('Preparing the file…', 'info');
        exp
          .run()
          .then((saved) => saved && toast(`${exp.done}: ${saved}`, 'success'))
          .catch((err) => toast(err instanceof Error ? err.message : 'Export failed.', 'danger'));
        return;
      }
      // Like the QuickBooks keys: an open form with typed work asks before it is left.
      const route = MENU_ROUTES[action];
      if (route) navigateGuarded(route, (href) => router.push(href));
    });
    const offNavigate = b.onNavigate?.((route) => {
      if (route) navigateGuarded(route, (href) => router.push(href));
    });

    return () => {
      alive = false;
      if (typeof offUpdate === 'function') offUpdate();
      if (typeof offMenu === 'function') offMenu();
      if (typeof offNavigate === 'function') offNavigate();
    };
  }, [router]);

  const meta = updatePillMeta(update);
  const percent = clampPercent(update.percent);

  useEffect(() => {
    if (!meta.visible || typeof document === 'undefined') return;
    const style = document.createElement('style');
    style.setAttribute('data-update-pill-clearance', '');
    style.textContent = SIDEBAR_CLEARANCE_CSS;
    document.head.appendChild(style);
    return () => {
      style.remove();
    };
  }, [meta.visible]);

  useEffect(() => {
    if (!meta.visible) {
      setExpanded(false);
      setInstalling(false);
      setStartingDownload(false);
      return;
    }
    if (update.state !== 'ready') setInstalling(false);
    if (update.state !== 'available' && update.state !== 'error') setStartingDownload(false);
  }, [meta.visible, update.state]);

  const collapse = useCallback(() => {
    if (installing) return;
    const focusInside = wrapperRef.current?.contains(document.activeElement);
    setExpanded(false);
    if (focusInside) {
      requestAnimationFrame(() => pillRef.current?.focus());
    }
  }, [installing]);

  useEffect(() => {
    if (!expanded || !meta.visible) return;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || installing) return;
      e.preventDefault();
      e.stopPropagation();
      const focusInside = wrapperRef.current?.contains(document.activeElement);
      setExpanded(false);
      if (focusInside) {
        requestAnimationFrame(() => pillRef.current?.focus());
      }
    }
    function onMouseDown(e: MouseEvent) {
      if (installing) return;
      const target = e.target as Node | null;
      if (target && wrapperRef.current?.contains(target)) return;
      setExpanded(false);
    }
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onMouseDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onMouseDown);
    };
  }, [expanded, meta.visible, installing]);

  // The Set Closing Date dialog host renders nothing until a menu (or the Accountant Center) opens it.
  if (!meta.visible) return <SetClosingDateHost />;

  async function download() {
    setStartingDownload(true);
    try {
      const started = await bridge()?.updates?.download?.();
      if (started === false) toast('Could not start the download. Try Help > Check for Updates.', 'danger');
    } catch {
      toast('Could not start the download. Try Help > Check for Updates.', 'danger');
    } finally {
      setStartingDownload(false);
    }
  }

  async function applyUpdate() {
    setInstalling(true);
    try {
      const staged = await bridge()?.quitAndInstall?.();
      if (staged === 'cancelled') {
        // Kept working on an unrecorded form: the update stays ready for later.
        setInstalling(false);
        return;
      }
      if (staged === false) {
        setInstalling(false);
        toast('No update is staged — please restart the app manually.', 'danger');
      }
      // On success the app quits to install; no further UI needed.
    } catch {
      setInstalling(false);
      toast('Could not start the update. Please restart the app manually.', 'danger');
    }
  }

  const pillToneClass =
    meta.tone === 'ready'
      ? 'border border-electric bg-electric text-white hover:brightness-110 active:brightness-95'
      : meta.tone === 'error'
        ? 'border border-red-300 bg-red-50 text-red-700 hover:bg-red-100'
        : 'border border-electric/35 bg-white text-navy hover:bg-slate-50 hover:border-electric/60';

  return (
    <>
      <SetClosingDateHost />
      <div
        ref={wrapperRef}
        data-no-leave-guard=""
        data-shell-chrome=""
        className="fixed bottom-3 left-3 z-[200] print-hidden print:hidden"
      >
        <span className="sr-only" role="status" aria-live="polite">
          {meta.title}
        </span>
        {expanded && (
          <div
            id={popoverId}
            role="dialog"
            aria-label={meta.title}
            className="mb-2 w-80 max-w-[calc(100vw-1.5rem)] rounded-2xl border border-slate-200 bg-white p-4 shadow-2xl"
          >
            <div className="flex items-start gap-3">
              <div
                className={`mt-0.5 shrink-0 rounded-lg p-2 ${
                  meta.tone === 'error' ? 'bg-red-100 text-red-700' : 'bg-electric/10 text-electric'
                }`}
              >
                {update.state === 'ready' ? (
                  <RefreshCw className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Download
                    className={`h-4 w-4${update.state === 'downloading' ? ' animate-pulse' : ''}`}
                    aria-hidden="true"
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-start justify-between gap-2">
                  <p className="text-sm font-semibold text-navy">{meta.title}</p>
                  <button
                    type="button"
                    aria-label="Close update details"
                    onClick={collapse}
                    disabled={installing}
                    className="-mr-1 -mt-1 rounded-md p-1 text-navy/40 transition-colors hover:bg-slate-100 hover:text-navy disabled:pointer-events-none disabled:opacity-50 outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-navy/65">{meta.body}</p>
                {update.state === 'downloading' && (
                  <div className="mt-3">
                    <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-navy/60">
                      <span>Downloading…</span>
                      <span className="tabular-nums">{percent}%</span>
                    </div>
                    <div
                      className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100"
                      role="progressbar"
                      aria-label="Update download progress"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={percent}
                    >
                      <div className="h-full bg-electric transition-all" style={{ width: `${percent}%` }} />
                    </div>
                  </div>
                )}
                {update.state !== 'downloading' && (
                  <div className="mt-3 flex items-center gap-2">
                    {update.state === 'ready' ? (
                      <Button type="button" size="sm" onClick={applyUpdate} loading={installing}>
                        Restart &amp; install now
                      </Button>
                    ) : (
                      <Button type="button" size="sm" onClick={download} loading={startingDownload}>
                        {update.state === 'error' ? 'Try again' : 'Download & install'}
                      </Button>
                    )}
                    <Button type="button" size="sm" variant="secondary" onClick={collapse} disabled={installing}>
                      Later
                    </Button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
        <button
          ref={pillRef}
          type="button"
          aria-expanded={expanded}
          aria-haspopup="dialog"
          aria-controls={expanded ? popoverId : undefined}
          onClick={() => {
            if (installing) return;
            setExpanded((v) => !v);
          }}
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium shadow-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50 ${pillToneClass}`}
        >
          {update.state === 'available' && (
            <>
              <span className="h-2 w-2 rounded-full bg-electric" aria-hidden="true" />
              <Download className="h-3.5 w-3.5 text-electric" aria-hidden="true" />
            </>
          )}
          {update.state === 'downloading' && (
            <Download className="h-3.5 w-3.5 animate-pulse text-electric" aria-hidden="true" />
          )}
          {update.state === 'ready' && <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />}
          {update.state === 'error' && <Download className="h-3.5 w-3.5" aria-hidden="true" />}
          <span className={update.state === 'downloading' ? 'tabular-nums' : undefined}>{meta.label}</span>
        </button>
      </div>
    </>
  );
}
