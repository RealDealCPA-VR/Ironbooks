'use client';
/**
 * QuickBooks' windows, mounted once by components/AppShell.tsx. Ironbooks shows one page at a
 * time; the pages opened this session are its "open windows" (lib/windowList.ts):
 *
 *   Ctrl+Tab / Ctrl+F6                 the next open window (Ctrl+F6 on a list with a highlighted
 *                                      name or account: its QuickReport, as Intuit lists it)
 *   Ctrl+Shift+Tab / Ctrl+Shift+F6     the previous one
 *   Ctrl+F4                            close the open form (asking about changes, as Esc does);
 *                                      with none open, close this window and show the one before it
 *   Esc (nothing selected, no form)    close this window, as in QuickBooks
 *   Window > Open Window List          the list; Enter switches to a window, Delete closes it
 *
 * Every switch goes through the leave-this-form check (navigateGuarded).
 */
import * as React from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { ExternalLink } from 'lucide-react';
import { Button, CLOSE_DIALOG_EVENT, Modal, toast } from '@/components/ui';
import { paletteDestinations, SEARCH_ONLY_DESTINATIONS } from '@/lib/nav';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { reportTitleForPath, returnTargetFromSearch } from '@/lib/returnNav';
import { installLocationChangePatch, LOCATION_CHANGE_EVENT } from '@/lib/useReturnTarget';
import { globalShortcutFor, isEditableTarget, navigateGuarded } from '@/lib/shortcuts';
import { openDialog, selectedRow } from '@/lib/keyboardTargets';
import {
  type OpenWindow,
  WINDOW_TITLE_EVENT,
  closeWindow,
  cycleWindow,
  parseWindowList,
  setWindowTitle,
  tearOffWindow,
  visitWindow,
} from '@/lib/windowList';
import { useTypeAhead } from '@/lib/menuKeys';

export { WINDOW_TITLE_EVENT, setWindowTitle };

const STORAGE_KEY = 'ironbooks.openWindows';

/** Window > Open Window List (desktop menu) and the Window keys' list. */
export const OPEN_WINDOW_LIST_EVENT = 'ironbooks:open-window-list';
/** Dispatched whenever the open-windows list in sessionStorage changes (for the sidebar). */
export const OPEN_WINDOWS_CHANGED_EVENT = 'ironbooks:open-windows-changed';
/** Window > Close Window / Next Window / Previous Window from the desktop menu: detail { action }. */
export const WINDOW_COMMAND_EVENT = 'ironbooks:window-command';
export type WindowCommand = 'close' | 'next' | 'prev';

const REPORT_CARD_LABELS: ReadonlyMap<string, string> = new Map(
  REPORT_CENTER_SECTIONS.flatMap((s) => s.cards).map((c) => [c.href.split(/[?#]/)[0], c.name]),
);

const ALL_DESTINATIONS: ReadonlyArray<{ label: string; href: string }> = [
  ...paletteDestinations,
  ...SEARCH_ONLY_DESTINATIONS.map((d) => ({ label: d.label, href: d.path })),
];

/** Best-matching human label for a path + optional query string (reports, catalog, cards, menus). */
export function windowLabelFor(pathname: string, search = ''): string | null {
  if (pathname === '/reports' || pathname.startsWith('/reports/')) {
    const exactReport = reportTitleForPath(pathname, search);
    if (exactReport) return exactReport;
    const card = REPORT_CARD_LABELS.get(pathname);
    if (card) return card;
  }
  let best: { label: string; href: string } | null = null;
  for (const d of ALL_DESTINATIONS) {
    const href = d.href.split('?')[0];
    if (pathname === href || pathname.startsWith(href + '/')) {
      if (!best || href.length > best.href.length) best = { label: d.label, href };
    }
  }
  return best?.label ?? null;
}

export function readOpenWindows(): OpenWindow[] {
  try {
    return parseWindowList(window.sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return [];
  }
}
export function writeOpenWindows(list: OpenWindow[]) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(list));
    window.dispatchEvent(new Event(OPEN_WINDOWS_CHANGED_EVENT));
  } catch {
    /* storage unavailable: the list lives for this page only */
  }
}
function readList(): OpenWindow[] {
  return readOpenWindows();
}
function writeList(list: OpenWindow[]) {
  writeOpenWindows(list);
}

/**
 * Something on the page has a list or menu open (it takes Esc for itself): an expanded combobox
 * or menu button. The "All menus" sidebar's expanded groups are disclosures, not popups.
 */
function popupOpen(): boolean {
  return !!document.querySelector('[role="combobox"][aria-expanded="true"], [aria-haspopup]:not([aria-haspopup="false"])[aria-expanded="true"]');
}

export default function WindowList() {
  const router = useRouter();
  const pathname = usePathname() || '/';
  const [list, setList] = React.useState<OpenWindow[]>([]);
  const [showList, setShowList] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const listRef = React.useRef<OpenWindow[]>([]);
  listRef.current = list;
  const customTitleRef = React.useRef<{ path: string; label: string } | null>(null);
  const typeAhead = useTypeAhead();

  const recordCurrentWindow = React.useCallback((overrideLabel?: string) => {
    const locPath = window.location.pathname;
    const locSearch = window.location.search;
    const href = `${locPath}${locSearch}`;
    if (overrideLabel) {
      customTitleRef.current = { path: locPath, label: overrideLabel };
    } else if (customTitleRef.current && customTitleRef.current.path !== locPath) {
      customTitleRef.current = null;
    }
    const custom = customTitleRef.current?.path === locPath ? customTitleRef.current.label : null;
    const docTitle = document.title.replace(/^Ironbooks( — )?/, '').split(' — ')[0];
    const label = custom ?? windowLabelFor(locPath, locSearch) ?? (docTitle || locPath);
    const next = visitWindow(readList(), href, label);
    writeList(next);
    setList(next);
  }, []);

  // Note each page as it opens and keep its href/label synced when search params or custom titles change.
  React.useEffect(() => {
    installLocationChangePatch();
    const t = window.setTimeout(() => recordCurrentWindow(), 50);
    const onLocation = () => recordCurrentWindow();
    const onTitle = (e: Event) => {
      const label = (e as CustomEvent<{ label?: string }>).detail?.label?.trim();
      if (label) recordCurrentWindow(label);
    };
    window.addEventListener('popstate', onLocation);
    window.addEventListener(LOCATION_CHANGE_EVENT, onLocation);
    window.addEventListener(WINDOW_TITLE_EVENT, onTitle);
    return () => {
      window.clearTimeout(t);
      window.removeEventListener('popstate', onLocation);
      window.removeEventListener(LOCATION_CHANGE_EVENT, onLocation);
      window.removeEventListener(WINDOW_TITLE_EVENT, onTitle);
    };
  }, [pathname, recordCurrentWindow]);

  const go = React.useCallback((href: string) => navigateGuarded(href, (h) => router.push(h)), [router]);

  const run = React.useCallback(
    (cmd: WindowCommand) => {
      const current = window.location.pathname;
      if (cmd === 'close') {
        // An open form closes first, the way Esc closes it (asking about changes).
        if (openDialog()) {
          window.dispatchEvent(new Event(CLOSE_DIALOG_EVENT, { cancelable: true }));
          return;
        }
        const { list: rest, show } = closeWindow(readList(), current);
        writeList(rest);
        setList(rest);
        if (show !== `${current}${window.location.search}`) go(show);
        return;
      }
      const target = cycleWindow(readList(), current, cmd === 'next' ? 1 : -1);
      if (target) go(target.href);
    },
    [go],
  );

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      const sc = globalShortcutFor(e, isEditableTarget(target));
      const cmd: WindowCommand | null =
        sc?.command === 'close-window' ? 'close' : sc?.command === 'next-window' ? 'next' : sc?.command === 'prev-window' ? 'prev' : null;
      if (cmd) {
        e.preventDefault();
        // Intuit's list: Ctrl+F6 on a list runs the highlighted name's or account's QuickReport.
        const quickReport =
          cmd === 'next' && e.key === 'F6' ? selectedRow(target, openDialog())?.getAttribute('data-quick-report') : null;
        if (quickReport) go(quickReport);
        else run(cmd);
        return;
      }
      // QuickBooks: Esc exits QuickZoom (`?back=`) or closes the active window from any non-editable
      // element once dialogs, popups and page-level Esc handlers have passed on it.
      if (
        e.key === 'Escape' &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        !openDialog() &&
        !popupOpen() &&
        !isEditableTarget(target) &&
        !target?.closest?.('[data-esc-ignore], [data-window-titlebar]')
      ) {
        const ret = returnTargetFromSearch(window.location.search, window.location.pathname);
        if (ret) {
          e.preventDefault();
          go(ret.href);
          return;
        }
        if (window.location.pathname !== '/dashboard') {
          e.preventDefault();
          run('close');
        }
      }
    }
    function onCommand(e: Event) {
      const action = (e as CustomEvent<{ action?: WindowCommand }>).detail?.action;
      if (action) run(action);
    }
    function onOpenList() {
      const l = readList();
      setList(l);
      setActive(Math.max(0, l.findIndex((w) => w.path === window.location.pathname)));
      setShowList(true);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener(WINDOW_COMMAND_EVENT, onCommand);
    window.addEventListener(OPEN_WINDOW_LIST_EVENT, onOpenList);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(WINDOW_COMMAND_EVENT, onCommand);
      window.removeEventListener(OPEN_WINDOW_LIST_EVENT, onOpenList);
    };
  }, [run, go]);

  function closeFromList(w: OpenWindow) {
    const { list: rest, show } = closeWindow(readList(), w.path);
    writeList(rest);
    setList(rest);
    setActive((a) => Math.min(a, Math.max(0, rest.length - 1)));
    if (w.path === window.location.pathname) {
      setShowList(false);
      go(show);
    }
  }

  async function popOutFromList(w: OpenWindow) {
    const ok = await tearOffWindow(w.href, w.label);
    if (ok) {
      setShowList(false);
    } else {
      toast('Could not open a new window for that page.', 'danger');
    }
  }

  return (
    <Modal open={showList} onClose={() => setShowList(false)} title="Open Window List" confirmChanges={false}>
      <p className="mb-3 text-xs text-navy/55" data-no-leave-guard="">
        The windows you opened this session. Enter switches to one, Delete closes it. Ctrl+Tab and Ctrl+F6 move to the next one
        from anywhere.
      </p>
      {list.length === 0 ? (
        <p className="py-4 text-sm text-navy/50">No windows are open.</p>
      ) : (
        <ul
          role="listbox"
          aria-label="Open windows"
          tabIndex={0}
          aria-activedescendant={`open-window-${active}`}
          className="max-h-80 overflow-y-auto rounded-lg border border-slate-200 outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => (e.key === 'ArrowDown' ? Math.min(list.length - 1, a + 1) : Math.max(0, a - 1)));
            } else if (e.key === 'Home' || e.key === 'End') {
              e.preventDefault();
              setActive(e.key === 'Home' ? 0 : list.length - 1);
            } else if (e.key === 'Enter' && list[active]) {
              e.preventDefault();
              setShowList(false);
              go(list[active].href);
            } else if (e.key === 'Delete' && list[active]) {
              e.preventDefault();
              closeFromList(list[active]);
            } else {
              // A window's first letter jumps to it (Windows lists).
              const to = typeAhead(e, active, list.map((w) => w.label));
              if (to !== null) {
                e.preventDefault();
                setActive(to);
              }
            }
          }}
          ref={(el) => {
            if (el && showList) el.focus();
          }}
        >
          {list.map((w, i) => (
            <li
              key={w.path}
              id={`open-window-${i}`}
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              className={`flex items-center justify-between gap-2 px-3 py-2 text-sm ${i === active ? 'bg-electric/10' : ''}`}
            >
              <button
                type="button"
                tabIndex={-1}
                className="min-w-0 flex-1 truncate text-left text-navy"
                onClick={() => {
                  setShowList(false);
                  go(w.href);
                }}
              >
                {w.label}
                {w.path === pathname && <span className="ml-2 text-xs text-navy/45">(this window)</span>}
              </button>
              <div className="flex shrink-0 items-center gap-1">
                <Button
                  size="sm"
                  variant="ghost"
                  tabIndex={-1}
                  onClick={() => void popOutFromList(w)}
                  aria-label={`Pop out ${w.label} to new window`}
                  title="Pop out to new window"
                  className="px-2 text-navy/60 hover:text-electric"
                >
                  <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                </Button>
                <Button size="sm" variant="ghost" tabIndex={-1} onClick={() => closeFromList(w)} aria-label={`Close ${w.label}`}>
                  Close
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
