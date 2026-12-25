'use client';
/**
 * The desktop window's title bar. The window has no system frame (electron/windowTheme.js), so
 * this bar is what you drag, double-click to maximize, and where the menus live: File, Edit,
 * View, then the QuickBooks menus. Each opens the real application menu as a native popup, so
 * every item, accelerator and check mark stays defined once, in electron/main.js.
 *
 * The bar is reserved by CSS from the first paint (html[data-desktop], set by THEME_BOOT_SCRIPT)
 * and fills in after hydration. In a browser it never shows.
 *
 * Keyboard, as in QuickBooks (Windows menus):
 *   Alt+letter         opens that menu (MENU_MNEMONICS: QuickBooks' underlined letters; the
 *                      physical key counts, so a Cyrillic or Greek layout opens them too)
 *   Alt alone          the menu bar takes the keyboard, its letters underlined: Left / Right move,
 *                      Down / Enter / Space or the letter open a menu, Esc or Alt go back to the page
 *
 * On the right, while a person is signed in (agent full access, plan 7.1 and 7.2): the agent
 * requests waiting for them (components/AgentRequestsBadge.tsx) and Pause all agents
 * (components/PauseAllAgents.tsx), each shown only when it has something to say.
 */
import * as React from 'react';
import { usePathname } from 'next/navigation';
import { Briefcase } from 'lucide-react';
import { chromeBridge } from '@/lib/useTheme';
import { cn } from '@/lib/utils';
import { MENU_MNEMONICS, menuForKey, menuForLetter } from '@/lib/shortcuts';
import { formShortcutTarget } from './FormShortcuts';
import { CompanyFileStatus } from './CompanyFileStatus';
import { isBarePath } from './AppShell';
import { TitleBarAgentRequests } from './AgentRequestsBadge';
import PauseAllAgents from './PauseAllAgents';

/** A menu's label with its letter underlined while the menu bar shows its keys. */
function MenuLabel({ label, show }: { label: string; show: boolean }) {
  const letter = MENU_MNEMONICS[label];
  const at = letter ? label.toLowerCase().indexOf(letter) : -1;
  if (!show || at < 0) return <>{label}</>;
  return (
    <>
      {label.slice(0, at)}
      <span className="underline underline-offset-2">{label[at]}</span>
      {label.slice(at + 1)}
    </>
  );
}

function useDocumentTitle(): string {
  const [title, setTitle] = React.useState('');
  React.useEffect(() => {
    const read = () => setTitle(document.title);
    read();
    const obs = new MutationObserver(read);
    obs.observe(document.head, { subtree: true, childList: true, characterData: true });
    return () => obs.disconnect();
  }, []);
  return title;
}

/** Window event: the desktop menus changed (Favorites customized) — read their labels again. */
export const MENUS_CHANGED_EVENT = 'ironbooks:menus-changed';

export default function WindowTitleBar() {
  const [menus, setMenus] = React.useState<string[]>([]);
  const [platform, setPlatform] = React.useState<string | null>(null);
  const [openIndex, setOpenIndex] = React.useState<number | null>(null);
  /** The menu bar has the keyboard (Alt pressed alone): its letters show, arrows move. */
  const [keyboardMode, setKeyboardMode] = React.useState(false);
  /** Alt is held: the letters show, as in Windows. */
  const [altHeld, setAltHeld] = React.useState(false);
  /** Number of top-level menus that fit in the bar; any remaining go under the `»` overflow button. */
  const [visibleCount, setVisibleCount] = React.useState(0);
  const [overflowOpen, setOverflowOpen] = React.useState(false);
  const [overflowPos, setOverflowPos] = React.useState<{ left: number; top: number } | null>(null);
  const buttons = React.useRef<Array<HTMLButtonElement | null>>([]);
  const menuWidths = React.useRef<number[]>([]);
  const barRef = React.useRef<HTMLDivElement | null>(null);
  const logoRef = React.useRef<HTMLDivElement | null>(null);
  const rightRef = React.useRef<HTMLDivElement | null>(null);
  const overflowBtnRef = React.useRef<HTMLButtonElement | null>(null);
  const overflowMenuRef = React.useRef<HTMLDivElement | null>(null);
  /** Where the keyboard was before the menu bar took it. */
  const returnTo = React.useRef<HTMLElement | null>(null);
  const title = useDocumentTitle();
  // Sign-in and the other pages without the app's menus: nobody to ask, nothing to poll.
  const signedInPage = !isBarePath(usePathname() || '');

  React.useEffect(() => {
    const bridge = chromeBridge();
    if (!bridge?.frameless) return;
    setPlatform(bridge.platform);
    // macOS keeps its menu bar at the top of the screen.
    if (bridge.platform === 'darwin') return;
    const read = () => bridge.menus?.().then((m) => setMenus(Array.isArray(m) ? m : [])).catch(() => {});
    read();
    window.addEventListener(MENUS_CHANGED_EVENT, read);
    return () => window.removeEventListener(MENUS_CHANGED_EVENT, read);
  }, []);

  // Reset cached measurements when the menu list changes so every menu renders and is measured once.
  React.useEffect(() => {
    menuWidths.current = [];
    setVisibleCount(menus.length);
    setOverflowOpen(false);
  }, [menus]);

  // Measure menu bar space and move overflowing trailing menus into a `»` popover so Window & Help
  // never vanish off-screen on narrower desktop windows.
  React.useEffect(() => {
    if (!menus.length) return;
    const measure = () => {
      const bar = barRef.current;
      if (!bar) return;
      for (let i = 0; i < menus.length; i++) {
        const w = buttons.current[i]?.offsetWidth ?? 0;
        if (w > 0) menuWidths.current[i] = w;
      }
      const barWidth = bar.clientWidth;
      // Unmeasured / hidden / unstyled layout (browser mode or headless DOM test without Tailwind):
      // keep all menus rendered so every menu button remains directly accessible.
      if (barWidth <= 0 || getComputedStyle(bar).display !== 'flex') {
        setVisibleCount(menus.length);
        return;
      }
      const logoW = logoRef.current?.offsetWidth ?? 0;
      const rightW = rightRef.current?.offsetWidth ?? 0;
      const avail = Math.max(0, barWidth - logoW - rightW - 44);
      let total = 0;
      for (let i = 0; i < menus.length; i++) total += menuWidths.current[i] || 64;
      if (total <= avail) {
        setVisibleCount(menus.length);
        setOverflowOpen(false);
        return;
      }
      const budget = Math.max(0, avail - 36);
      let used = 0;
      let fit = 0;
      for (let i = 0; i < menus.length; i++) {
        const w = menuWidths.current[i] || 64;
        if (used + w <= budget) {
          used += w;
          fit++;
        } else {
          break;
        }
      }
      setVisibleCount(Math.max(1, fit));
    };
    measure();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    if (ro && barRef.current) ro.observe(barRef.current);
    if (ro && rightRef.current) ro.observe(rightRef.current);
    window.addEventListener('resize', measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [menus]);

  // Close the `»` overflow popover on outside click or Escape.
  React.useEffect(() => {
    if (!overflowOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (overflowMenuRef.current?.contains(target) || overflowBtnRef.current?.contains(target)) return;
      setOverflowOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      setOverflowOpen(false);
      overflowBtnRef.current?.focus();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [overflowOpen]);

  const leaveMenuBar = React.useCallback((restore: boolean) => {
    setKeyboardMode(false);
    setOverflowOpen(false);
    const back = returnTo.current;
    returnTo.current = null;
    if (restore && back?.isConnected) back.focus();
  }, []);

  const openMenu = React.useCallback(
    async (index: number) => {
      const bridge = chromeBridge();
      const el = buttons.current[index] ?? overflowBtnRef.current;
      if (!bridge?.popupMenu || !el) return;
      setOverflowOpen(false);
      const r = el.getBoundingClientRect();
      setOpenIndex(index);
      try {
        await bridge.popupMenu(index, r.left, r.bottom + 2);
      } finally {
        setOpenIndex(null);
        // Opened from the menu bar's keyboard mode: the page gets the keyboard back.
        if (returnTo.current) leaveMenuBar(true);
      }
    },
    [leaveMenuBar],
  );

  React.useEffect(() => {
    if (!menus.length) return;
    /** Alt went down and nothing else was pressed with it yet. */
    let altAlone = false;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Alt') {
        altAlone = !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat ? true : altAlone && e.repeat;
        setAltHeld(true);
        return;
      }
      altAlone = false;
      if (e.defaultPrevented) return;
      const index = menuForKey(e, menus);
      if (index < 0) return;
      const letter = MENU_MNEMONICS[menus[index]];
      // A button or field on the page owns Alt+<its letter> (batch entry: Alt+S save, ...).
      if (document.querySelector(`[accesskey="${letter}" i]`)) return;
      // So does an open form with that button (Alt+R Revert, Alt+N Next, Alt+A Save & Close, ...).
      if (formShortcutTarget(e)) return;
      e.preventDefault();
      void openMenu(index);
    }
    function onKeyUp(e: KeyboardEvent) {
      if (e.key !== 'Alt') return;
      setAltHeld(false);
      if (!altAlone || e.defaultPrevented) return;
      altAlone = false;
      // Alt pressed and released alone: the menu bar takes the keyboard (or gives it back).
      e.preventDefault();
      if (document.activeElement?.closest?.('[data-window-titlebar]')) {
        leaveMenuBar(true);
        return;
      }
      returnTo.current = document.activeElement as HTMLElement | null;
      setKeyboardMode(true);
      buttons.current[0]?.focus();
    }
    function onBlur() {
      altAlone = false;
      setAltHeld(false);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [menus, openMenu, leaveMenuBar]);

  const shownCount = visibleCount > 0 ? Math.min(visibleCount, menus.length) : menus.length;
  const overflowMenus = shownCount < menus.length ? menus.slice(shownCount) : [];

  /** Keys while a menu button has the focus (after Alt alone, or Tab to the bar). */
  function onMenuKeyDown(e: React.KeyboardEvent<HTMLButtonElement>, i: number) {
    const n = shownCount;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      if (overflowMenus.length > 0 && e.key === 'ArrowRight' && i === n - 1) {
        overflowBtnRef.current?.focus();
        return;
      }
      buttons.current[(i + (e.key === 'ArrowRight' ? 1 : -1) + n) % n]?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      if (e.key === 'End' && overflowMenus.length > 0) overflowBtnRef.current?.focus();
      else buttons.current[e.key === 'Home' ? 0 : n - 1]?.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      void openMenu(i);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      leaveMenuBar(true);
    } else if (keyboardMode) {
      const index = menuForLetter(e, menus);
      if (index >= 0) {
        e.preventDefault();
        void openMenu(index);
      }
    }
  }

  function toggleOverflow() {
    if (overflowOpen) {
      setOverflowOpen(false);
      return;
    }
    const r = overflowBtnRef.current?.getBoundingClientRect();
    if (r) setOverflowPos({ left: Math.max(8, r.left), top: r.bottom + 2 });
    setOverflowOpen(true);
  }

  const pageTitle = title.replace(/^Ironbooks( — )?/, '');

  return (
    <div
      data-window-titlebar
      className="ib-titlebar hidden [html[data-desktop]_&]:flex sticky top-0 z-[70] h-[var(--titlebar-h)] shrink-0 select-none items-center border-b border-slate-200/80 bg-chrome text-navy app-drag"
    >
      <div
        ref={barRef}
        className={cn('flex h-full min-w-0 items-center gap-1 pr-3', platform === 'darwin' ? 'pl-[80px]' : 'pl-3')}
        style={{ width: platform === 'darwin' ? '100%' : 'env(titlebar-area-width, 100%)' }}
      >
        <div ref={logoRef} className="mr-2 flex shrink-0 items-center gap-2" aria-hidden="true">
          <span className="flex h-5 w-5 items-center justify-center rounded-[6px] bg-gradient-to-b from-electric/90 to-electric text-white shadow-sm">
            <Briefcase className="h-3 w-3" />
          </span>
          {menus.length === 0 && <span className="text-[13px] font-semibold">Ironbooks</span>}
        </div>
        {menus.length > 0 && (
          <nav
            aria-label="Application menu"
            className="flex min-w-0 items-center overflow-hidden"
            data-menu-keyboard={keyboardMode ? '' : undefined}
            onBlur={(e) => {
              // The keyboard left the menu bar (a click on the page): it is a plain bar again.
              if (keyboardMode && openIndex === null && !overflowOpen && !e.currentTarget.contains(e.relatedTarget as Node)) leaveMenuBar(false);
            }}
          >
            {menus.slice(0, shownCount).map((label, i) => (
              <button
                key={label}
                ref={(el) => {
                  buttons.current[i] = el;
                }}
                type="button"
                aria-haspopup="menu"
                aria-expanded={openIndex === i}
                aria-keyshortcuts={MENU_MNEMONICS[label] ? `Alt+${MENU_MNEMONICS[label].toUpperCase()}` : undefined}
                onClick={() => void openMenu(i)}
                onKeyDown={(e) => onMenuKeyDown(e, i)}
                className={cn(
                  'app-no-drag h-7 shrink-0 rounded-md px-2.5 text-[13px] text-navy/80 outline-none transition-colors hover:bg-navy/[.07] hover:text-navy focus-visible:ring-2 focus-visible:ring-electric/50',
                  openIndex === i && 'bg-navy/10 text-navy',
                )}
              >
                <MenuLabel label={label} show={keyboardMode || altHeld} />
              </button>
            ))}
            {overflowMenus.length > 0 && (
              <button
                ref={overflowBtnRef}
                type="button"
                aria-label="More menus"
                aria-haspopup="true"
                aria-expanded={overflowOpen}
                title="More menus"
                onClick={toggleOverflow}
                onKeyDown={(e) => {
                  if (e.key === 'ArrowLeft') {
                    e.preventDefault();
                    buttons.current[shownCount - 1]?.focus();
                  } else if (e.key === 'ArrowRight' || e.key === 'Home') {
                    e.preventDefault();
                    buttons.current[0]?.focus();
                  } else if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    toggleOverflow();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    leaveMenuBar(true);
                  } else if (keyboardMode) {
                    const index = menuForLetter(e, menus);
                    if (index >= 0) {
                      e.preventDefault();
                      void openMenu(index);
                    }
                  }
                }}
                className={cn(
                  'app-no-drag h-7 shrink-0 rounded-md px-2 text-[13px] font-medium text-navy/80 outline-none transition-colors hover:bg-navy/[.07] hover:text-navy focus-visible:ring-2 focus-visible:ring-electric/50',
                  overflowOpen && 'bg-navy/10 text-navy',
                )}
              >
                »
              </button>
            )}
          </nav>
        )}
        {overflowOpen && overflowPos && overflowMenus.length > 0 && (
          <div
            ref={overflowMenuRef}
            role="menu"
            aria-label="More menus"
            style={{ left: overflowPos.left, top: overflowPos.top }}
            className="app-no-drag fixed z-[80] min-w-[10rem] rounded-lg border border-slate-200 bg-white py-1 shadow-xl"
          >
            {overflowMenus.map((label, offset) => {
              const idx = shownCount + offset;
              return (
                <button
                  key={label}
                  type="button"
                  role="menuitem"
                  onClick={() => void openMenu(idx)}
                  className="flex w-full items-center justify-between px-3 py-1.5 text-left text-[13px] text-navy/85 hover:bg-navy/[.07] hover:text-navy outline-none focus-visible:bg-electric/10"
                >
                  <span>
                    <MenuLabel label={label} show={keyboardMode || altHeld} />
                  </span>
                  {MENU_MNEMONICS[label] && (
                    <span className="ml-4 text-[11px] text-navy/40">Alt+{MENU_MNEMONICS[label].toUpperCase()}</span>
                  )}
                </button>
              );
            })}
          </div>
        )}
        {/* The page title gives way first (shrink-[9999]): a long one must not squeeze the menus, Help went first. */}
        <div className="ml-auto hidden min-w-0 shrink-[9999] truncate pl-4 text-xs text-navy/45 xl:block" title={title}>
          {pageTitle}
        </div>
        <div ref={rightRef} className="ml-auto flex shrink-0 items-center gap-1 xl:ml-2">
          {/* Agent requests waiting for this person, then Pause all agents (each hidden while it has nothing to say). */}
          <TitleBarAgentRequests enabled={signedInPage} />
          <PauseAllAgents enabled={signedInPage} />
          {/* Saved / Saving… / Not saved for a single company file (nothing for older folders). */}
          <CompanyFileStatus className="shrink-0" />
        </div>
      </div>
    </div>
  );
}
