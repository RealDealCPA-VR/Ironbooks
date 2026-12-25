'use client';
import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import CommandPalette, { CommandBarButton, openCommandBar } from './CommandPalette';
import { AppearanceButton } from './AppearancePicker';
import AssistantPanel from './AssistantPanel';
import {
  linkHref,
  menuLabel,
  paletteDestinations,
  visibleNavGroups,
  type NavGroup,
  type NavMode,
  type PageSearchResult,
} from '@/lib/nav';
import { searchScreens } from '@/lib/screenSearch'; // the sidebar search box: pages and reports
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { canDo, useMe } from '@/lib/usePermissions';
import { refreshPreferences, usePreferences } from '@/lib/usePreferences';
import { api } from '@/lib/client';
import { Help } from '@/components/Help';
import { pageHelpFor } from '@/lib/pageHelp';
import type { Area } from '@/lib/permissions/model';
import { blockingFeatureGate, featureHiddenPaths, multiCurrencyHiddenPaths, type CompanyPreferences, type FeatureKey } from '@/lib/preferences';
import FeatureOff from './FeatureOff';
import { NoAccess, pageBlocked, useActivityButtons } from './ActivityGuard';
import AccountantCopyBanner from './AccountantCopyBanner';
import PreferenceBehaviors from './PreferenceBehaviors';
import AttentionBadge from './AttentionBadge'; // team home: count on the "Needs attention" link
// agent full access: count on the "Agent requests" link, shown while the company has an agent
import AgentRequestsBadge, { AGENT_REQUESTS_HREF, useAgentRequestCount } from './AgentRequestsBadge';
import UndoToast from './UndoToast';
import PinnedWatchStrip from './PinnedWatchStrip';
import RuleSuggestionToast from './RuleSuggestionToast';
import ReceiptDropZone from './ReceiptDropZone'; // receipt capture: drop a receipt anywhere
import { BackupIndicator, BackupWarningBanner } from './BackupStatus'; // team backups
import FormShortcuts from './FormShortcuts';
import SelectSearch from './SelectSearch'; // type to search any long drop-down list
import KeyboardCommands from './KeyboardCommands';
import PageRefresh from './PageRefresh';
import ProductInfo from './ProductInfo';
import WindowList, {
  OPEN_WINDOW_LIST_EVENT,
  OPEN_WINDOWS_CHANGED_EVENT,
  WINDOW_TITLE_EVENT,
  readOpenWindows,
  windowLabelFor,
  writeOpenWindows,
} from './WindowList';
import FavoritesMenu, { CUSTOMIZE_FAVORITES_EVENT } from './FavoritesMenu';
import CompanySwitcherModal from './CompanySwitcherModal';
import { openHelpWindow } from './ShortcutsHelp';
import { globalShortcutFor, historyGuarded, isEditableTarget, navigateGuarded } from '@/lib/shortcuts';
import { openDialog, selectedRow } from '@/lib/keyboardTargets';
import { COMPANY_RENAMED_EVENT, type CompanyRenamed } from '@/lib/companyRename';
import { toast } from '@/components/ui';
import { usePickerKeys } from '@/lib/menuKeys';
import {
  ArrowLeft,
  ArrowRight,
  Briefcase,
  Building2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  Keyboard,
  Layers,
  LogOut,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  SlidersHorizontal,
  Sparkles,
  Star,
  X,
} from 'lucide-react';
import { railClasses, railKey } from '@/lib/navRail';
import { useReturnTarget } from '@/lib/useReturnTarget';
import { closeWindow, tearOffWindow, type OpenWindow } from '@/lib/windowList';
import { isFavoritePath, MAX_FAVORITES } from '@/lib/preferences';

// Routes that render without the app chrome (full-screen).
const BARE = ['/login', '/signup', '/onboarding', '/reset-password', '/portal', '/unlock', '/m', '/change-password'];

/** A page shown without the app's menus (sign-in and the like): the title bar leaves out the agent items too. */
export function isBarePath(pathname: string): boolean {
  return BARE.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

interface CompanyRow {
  id: string;
  name: string;
  accentColor?: string | null;
}

/** Custom event dispatched when the user changes a company's accent color in the Firm Hub. */
export const COMPANY_ACCENT_EVENT = 'ironbooks:company-accent';

/** Desktop bridge for the open company FILE (electron/preload.js `company`). */
interface CompanyFileBridge {
  current?: () => Promise<{ dir: string; name: string } | null>;
  reveal?: () => Promise<unknown>;
  close?: () => Promise<unknown>;
  setDisplayName?: (name: string) => Promise<unknown>;
}
function companyFileBridge(): CompanyFileBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { bookkeeper?: { company?: CompanyFileBridge } }).bookkeeper?.company;
}

/** Desktop bridge for the application menus (electron/preload.js `chrome`). */
interface ChromeMenuBridge {
  setHiddenMenuPaths?: (paths: string[]) => Promise<unknown>;
}
function chromeMenuBridge(): ChromeMenuBridge | undefined {
  if (typeof window === 'undefined') return undefined;
  return (window as unknown as { bookkeeper?: { chrome?: ChromeMenuBridge } }).bookkeeper?.chrome;
}

/** Best-matching label for the current path + query (reports, catalog, cards, menus). */
function pageLabelFor(pathname: string, search = ''): string | null {
  const fromWindow = windowLabelFor(pathname, search);
  if (fromWindow) return fromWindow;
  let best: { label: string; href: string } | null = null;
  for (const d of paletteDestinations) {
    if (pathname === d.href || pathname.startsWith(d.href + '/')) {
      if (!best || d.href.length > best.href.length) best = d;
    }
  }
  return best?.label ?? null;
}

/**
 * Keeps document.title in sync with the active page + company:
 * "Ironbooks — <page label> — <company>". Listens to WINDOW_TITLE_EVENT so pages with dynamic
 * titles (registers, specific reports, drilldowns) show their exact name in the Electron titlebar.
 */
function TitleSync({ company }: { company: string | null }) {
  const pathname = usePathname() || '';
  React.useEffect(() => {
    const search = typeof window !== 'undefined' ? window.location.search : '';
    const label = pageLabelFor(pathname, search);
    document.title = ['Ironbooks', label, company].filter(Boolean).join(' — ');
    const onCustom = (e: Event) => {
      const custom = (e as CustomEvent<{ label?: string }>).detail?.label?.trim();
      if (custom) document.title = ['Ironbooks', custom, company].filter(Boolean).join(' — ');
    };
    window.addEventListener(WINDOW_TITLE_EVENT, onCustom);
    return () => window.removeEventListener(WINDOW_TITLE_EVENT, onCustom);
  }, [pathname, company]);
  return null;
}

/** Pages that render their own unified breadcrumb trail instead of the shell ReturnBackBar. */
const SUPPRESS_RETURN_BAR = ['/reports/drilldown', '/reports/open'];

/**
 * Return bar shown whenever the user QuickZoomed here from another screen
 * (e.g. Account Register, Reconcile, Bank Review, or a Report) via `?back=`.
 * Suppressed on `/reports/drilldown` and `/reports/open`, which render unified breadcrumbs.
 */
function ReturnBackBar() {
  const router = useRouter();
  const pathname = usePathname() || '';
  const target = useReturnTarget();
  if (!target || SUPPRESS_RETURN_BAR.some((p) => pathname === p || pathname.startsWith(p + '/'))) return null;
  return (
    <div
      data-shell-chrome
      data-return-bar
      className="px-6 pt-1 pb-0 flex items-center"
    >
      <button
        type="button"
        data-return-link
        onClick={() => navigateGuarded(target.href, (h) => router.push(h))}
        className="inline-flex items-center gap-1.5 rounded-lg border border-electric/25 bg-electric/[0.06] px-3 py-1.5 text-xs font-semibold text-electric hover:bg-electric/10 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/40"
      >
        <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
        {target.label}
      </button>
    </div>
  );
}

/**
 * Active-company chip with a quick switcher. Read-only fetch of the active company
 * (GET /api/company) and the caller's company list (GET /api/companies); switching
 * POSTs /api/companies/select then reloads so every page refetches under the new company.
 */
function CompanyChip({
  company,
  onCompany,
  onOpenSwitcher,
}: {
  company: CompanyRow | null;
  onCompany: (c: CompanyRow | null) => void;
  onOpenSwitcher: () => void;
}) {
  const [open, setOpen] = React.useState(false);
  const [list, setList] = React.useState<CompanyRow[] | null>(null);
  const [switching, setSwitching] = React.useState<string | null>(null);
  // Desktop: where the open company file lives on disk (File > Company File Details shows more).
  const [fileDir, setFileDir] = React.useState<string | null>(null);
  const [canClose, setCanClose] = React.useState(false);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const chipRef = React.useRef<HTMLButtonElement>(null);
  const listRef = React.useRef<HTMLDivElement>(null);
  // Up / Down / Home / End and a company's first letter move through the list (QB pickers).
  const picker = usePickerKeys<HTMLDivElement>();

  React.useEffect(() => {
    let cancelled = false;
    fetch('/api/company')
      .then((r) => (r.ok ? r.json() : null))
      .then((c) => {
        if (!cancelled && c?.id) {
          onCompany({ id: c.id, name: c.name, accentColor: typeof c.accentColor === 'string' ? c.accentColor : null });
          // Desktop: the file's recent-list entry shows the company's name, not its folder's.
          void companyFileBridge()?.setDisplayName?.(c.name)?.catch?.(() => {});
        }
      })
      .catch(() => {
        /* not signed in / first run: chip stays hidden */
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Renamed in Company Information or Manage companies: the chip (and the window title, which
  // follows it) shows the new name at once.
  const companyRef = React.useRef(company);
  companyRef.current = company;
  React.useEffect(() => {
    function onRenamed(e: Event) {
      const r = (e as CustomEvent<CompanyRenamed>).detail;
      const cur = companyRef.current;
      if (!r || !cur || (r.id !== null && r.id !== cur.id)) {
        // Another company in the list: the switcher re-reads the list next time it opens.
        setList(null);
        return;
      }
      onCompany({ id: cur.id, name: r.name, accentColor: cur.accentColor ?? null });
      setList(null);
      void companyFileBridge()?.setDisplayName?.(r.name)?.catch?.(() => {});
    }
    function onAccent(e: Event) {
      const detail = (e as CustomEvent<{ id?: string; accentColor?: string | null }>).detail;
      const cur = companyRef.current;
      if (!detail || !cur || (detail.id && detail.id !== cur.id)) {
        setList(null);
        return;
      }
      onCompany({ ...cur, accentColor: detail.accentColor ?? null });
      setList(null);
    }
    window.addEventListener(COMPANY_RENAMED_EVENT, onRenamed);
    window.addEventListener(COMPANY_ACCENT_EVENT, onAccent);
    return () => {
      window.removeEventListener(COMPANY_RENAMED_EVENT, onRenamed);
      window.removeEventListener(COMPANY_ACCENT_EVENT, onAccent);
    };
  }, [onCompany]);

  // Close the dropdown on outside click / Escape.
  React.useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      // Esc closes the list only (not the window): the keyboard goes back to the chip.
      e.preventDefault();
      e.stopPropagation();
      const inList = rootRef.current?.contains(document.activeElement);
      setOpen(false);
      if (inList) chipRef.current?.focus();
    }
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function toggle() {
    const next = !open;
    setOpen(next);
    const fileBridge = companyFileBridge();
    if (next && fileBridge) {
      setCanClose(Boolean(fileBridge.close));
      fileBridge
        .current?.()
        .then((f) => setFileDir(f?.dir ?? null))
        .catch(() => setFileDir(null));
    }
    if (next && list === null) {
      try {
        const r = await fetch('/api/companies');
        if (r.ok) {
          const rows = (await r.json()) as CompanyRow[];
          setList(rows.map((c) => ({ id: c.id, name: c.name })));
        } else {
          setList([]);
        }
      } catch {
        setList([]);
      }
    }
  }

  async function switchTo(c: CompanyRow) {
    if (c.id === company?.id) {
      setOpen(false);
      return;
    }
    setSwitching(c.id);
    try {
      const r = await fetch('/api/companies/select', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ companyId: c.id }),
      });
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        throw new Error(body?.error || `HTTP ${r.status}`);
      }
      // Full reload: every page/cache refetches under the new company cookie.
      window.location.reload();
    } catch (err) {
      setSwitching(null);
      toast(err instanceof Error ? err.message : 'Could not switch company', 'danger');
    }
  }

  if (!company) return null;
  return (
    <div ref={rootRef} className="relative">
      <button
        ref={chipRef}
        onClick={toggle}
        onKeyDown={(e) => {
          // Down opens the list and puts the keyboard in it.
          if (e.key === 'ArrowDown' && !e.altKey && !e.ctrlKey) {
            e.preventDefault();
            if (!open) void toggle();
            window.setTimeout(() => {
              const items = listRef.current?.querySelectorAll<HTMLElement>('[role="option"]');
              (Array.from(items ?? []).find((el) => el.getAttribute('aria-selected') === 'true') ?? items?.[0])?.focus();
            }, 60);
          }
        }}
        aria-haspopup="listbox"
        aria-expanded={open}
        title="Active company — click to switch"
        className="flex h-8 items-center gap-2 rounded-full bg-white border border-slate-200 pl-2.5 pr-2 text-[13px] font-medium text-navy shadow-sm hover:bg-slate-50 transition-colors outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
      >
        <Building2 className="h-4 w-4 text-electric shrink-0" />
        {company.accentColor && (
          <span
            className="h-2.5 w-2.5 rounded-full shrink-0 border border-black/10"
            style={{ backgroundColor: company.accentColor }}
            aria-hidden="true"
          />
        )}
        <span className="max-w-[220px] truncate">{company.name}</span>
        <ChevronDown className="h-3.5 w-3.5 text-navy/40 shrink-0" />
      </button>
      {open && (
        <div
          ref={listRef}
          role="listbox"
          aria-label="Switch company"
          onKeyDown={picker.onKeyDown}
          className="absolute right-0 mt-2 w-72 rounded-xl bg-white/95 backdrop-blur-xl shadow-2xl border border-slate-200/70 p-1 z-50"
        >
          <div className="px-3 pt-2 pb-1 text-[11px] font-semibold text-navy/40">
            Switch company
          </div>
          {list === null && (
            <div className="px-3 py-2 text-sm text-navy/40">Loading…</div>
          )}
          {list?.length === 0 && (
            <div className="px-3 py-2 text-sm text-navy/40">No other companies</div>
          )}
          {list?.map((c) => (
            <button
              key={c.id}
              role="option"
              aria-selected={c.id === company.id}
              disabled={switching !== null}
              onClick={() => switchTo(c)}
              className={`w-full text-left px-3 py-1.5 rounded-md text-sm flex items-center justify-between gap-2 hover:bg-electric hover:text-white disabled:opacity-50 group ${
                c.id === company.id ? 'text-electric font-semibold' : 'text-navy'
              }`}
            >
              <span className="truncate">{c.name}</span>
              {c.id === company.id && <span className="text-xs text-navy/40 group-hover:text-white/70">active</span>}
              {switching === c.id && <span className="text-xs text-navy/40 group-hover:text-white/70">switching…</span>}
            </button>
          ))}
          <div className="border-t border-slate-200/70 mt-1 pt-1">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onOpenSwitcher();
              }}
              className="flex w-full items-center justify-between rounded-md px-3 py-1.5 text-left text-sm text-navy/80 hover:bg-electric hover:text-white group"
            >
              <span>Switch company (Ctrl+Shift+C)</span>
            </button>
            <Link
              href="/companies"
              onClick={() => setOpen(false)}
              className="block rounded-md px-3 py-1.5 text-sm text-navy/70 hover:bg-electric hover:text-white"
            >
              Manage companies…
            </Link>
          </div>
          {(fileDir || canClose) && (
            <div className="border-t border-slate-200/70 mt-1 pt-1" data-company-file>
              {fileDir && (
                <div className="px-3 pt-1.5 pb-1">
                  <div className="text-[11px] font-semibold text-navy/40">Company file location</div>
                  <div
                    className="mt-0.5 break-all font-mono text-[11px] leading-snug text-navy/70 select-text"
                    title={fileDir}
                    data-company-file-path
                  >
                    {fileDir}
                  </div>
                </div>
              )}
              {fileDir && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    void companyFileBridge()?.reveal?.();
                  }}
                  className="block w-full rounded-md px-3 py-1.5 text-left text-sm text-navy/70 hover:bg-electric hover:text-white"
                >
                  Show in folder
                </button>
              )}
              {canClose && (
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    void companyFileBridge()?.close?.();
                  }}
                  className="block w-full rounded-md px-3 py-1.5 text-left text-sm text-navy/70 hover:bg-electric hover:text-white"
                >
                  Close company file…
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The QuickBooks keys that open a window (GLOBAL_SHORTCUTS in lib/shortcuts.ts): Ctrl+W Write
 * Checks, Ctrl+I Create Invoices, Ctrl+J Customer Center, Ctrl+A Chart of Accounts, Ctrl+R Use
 * Register (the highlighted account's register, as on QuickBooks' Chart of Accounts, else the
 * list of registers), Ctrl+T Memorized Transactions, Ctrl+F Find — from inside fields too, as in
 * QB (except Ctrl+A, which selects a field's text).
 *
 * The app shows one page at a time where QB would open a second window, so every one goes
 * through the leave-this-form check (navigateGuarded → components/LeaveGuard.tsx). The other keys:
 * components/KeyboardCommands.tsx (Ctrl+E / D / P / Y / H / Q / L / U / G / O / V),
 * ShortcutsHelp (F1, ?), ProductInfo (F2, Ctrl+1), CommandPalette (Ctrl+K, F3, Ctrl+2),
 * WindowList (Ctrl+Tab, Ctrl+F6, Ctrl+F4), LeaveGuard (F5), MemorizeButton (Ctrl+M).
 */
function GlobalShortcuts() {
  const router = useRouter();

  React.useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target as HTMLElement | null;
      const sc = globalShortcutFor(e, isEditableTarget(target));
      if (!sc?.href) return;
      e.preventDefault();
      // Ctrl+R on a highlighted account: its register (QB's Chart of Accounts).
      const href = (sc.command === 'register' && selectedRow(target, openDialog())?.getAttribute('data-register')) || sc.href;
      // Already there (Ctrl+F on Find): QB just brings that window forward.
      if (href === window.location.pathname) return;
      navigateGuarded(href, (h) => router.push(h));
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [router]);

  return null;
}

// ---------------------------------------------------------------------------
// p1 ux: Simple / Advanced menus, collapsible groups, page search
// ---------------------------------------------------------------------------

const NAV_MODE_KEY = 'bka.navMode';
const collapsedKey = (userId: string | undefined) => `bka.nav.collapsed.${userId ?? 'anon'}`;

function readLocal(key: string): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const v = window.localStorage.getItem(key);
    if (v !== null) return v;
    const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
  } catch {
    return null;
  }
}
function writeLocal(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
    // Mirror small shell preferences to a host-scoped cookie so Electron restarts on fallback ports keep them.
    if (value.length <= 1500) {
      document.cookie = `${key}=${encodeURIComponent(value)}; path=/; max-age=31536000; SameSite=Lax`;
    }
  } catch {
    /* private mode: not remembered */
  }
}

/** Simple / All menus switch at the top of the sidebar (saved to My Preferences). */
function MenuModeToggle({
  mode,
  onChange,
  className = 'hidden lg:flex mx-1 mb-3',
}: {
  mode: NavMode;
  onChange: (m: NavMode) => void;
  className?: string;
}) {
  const btn = (m: NavMode, label: string, title: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={mode === m}
      title={title}
      onClick={() => mode !== m && onChange(m)}
      className={`flex-1 rounded-md px-2 py-1 text-xs font-medium transition outline-none focus-visible:ring-2 focus-visible:ring-electric/50 ${
        mode === m ? 'bg-white text-navy shadow-sm' : 'text-navy/55 hover:text-navy'
      }`}
    >
      {label}
    </button>
  );
  return (
    <div role="radiogroup" aria-label="Menu style" className={`${className} gap-0.5 rounded-lg bg-navy/[.06] p-0.5 shrink-0`}>
      {btn('simple', 'Simple', 'Everyday tasks only')}
      {btn('advanced', 'All menus', 'Every screen, grouped like the QuickBooks menus')}
    </div>
  );
}

/** The Report Center's cards, searched by name with the report catalog (as in the command bar). */
const REPORT_CARDS = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);

/**
 * Search box: finds any page by its name, its QuickBooks name or plain words ("pay a bill",
 * "record a sale"), and any report by its name (lib/screenSearch.ts), limited to what this person
 * can open. Enter opens the top match.
 */
function SidebarSearch({
  permissions,
  hiddenPaths,
  company,
  idPrefix = 'ss',
  className = 'relative mx-1 mb-3 hidden lg:block',
  everything = false,
}: {
  permissions: Partial<Record<Area, readonly string[]>> | null | undefined;
  hiddenPaths: ReadonlySet<string>;
  /** The company's feature switches: a catalog report of a feature that is off is not offered. */
  company: Partial<Pick<CompanyPreferences, FeatureKey>>;
  /** Keeps element ids unique when a second (narrow-window) copy is on the page. */
  idPrefix?: string;
  className?: string;
  /**
   * prefsperms A2 (My Preferences > Search "Pressing Enter searches my company file"): Enter
   * searches names, transactions and pages in the command bar instead of opening the top page.
   */
  everything?: boolean;
}) {
  const router = useRouter();
  const [q, setQ] = React.useState('');
  const [open, setOpen] = React.useState(false);
  const [active, setActive] = React.useState(0);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const results: PageSearchResult[] = React.useMemo(
    () => searchScreens(q, { permissions, hiddenPaths, company, cards: REPORT_CARDS, limit: 8 }),
    [q, permissions, hiddenPaths, company],
  );

  React.useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent) {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  function go(href: string) {
    setOpen(false);
    setQ('');
    // Like the QuickBooks keys: a form being typed on the page asks before it is left.
    navigateGuarded(href, (h) => router.push(h));
  }

  return (
    <div ref={rootRef} className={`${className} shrink-0`}>
      <Search className="pointer-events-none absolute left-2.5 top-2 h-4 w-4 text-navy/40" aria-hidden="true" />
      <input
        type="search"
        role="combobox"
        aria-label="Find a page"
        aria-autocomplete="list"
        aria-expanded={open && results.length > 0}
        aria-controls={`${idPrefix}-search-results`}
        aria-activedescendant={open && results[active] ? `${idPrefix}-opt-${active}` : undefined}
        placeholder="Find a page (e.g. pay bills)"
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setActive(0);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActive((a) => Math.min(a + 1, results.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActive((a) => Math.max(a - 1, 0));
          } else if (e.key === 'Enter' && everything && q.trim()) {
            e.preventDefault();
            const text = q.trim();
            setOpen(false);
            setQ('');
            openCommandBar(text);
          } else if (e.key === 'Enter' && results[active]) {
            e.preventDefault();
            go(results[active].href);
          } else if (e.key === 'Escape') {
            if (open || q) {
              e.preventDefault();
              e.stopPropagation();
              if (open) setOpen(false);
              else setQ('');
            }
          }
        }}
        className="w-full rounded-lg border border-transparent bg-navy/[.06] py-1.5 pl-8 pr-2 text-sm text-navy placeholder:text-navy/40 outline-none transition focus:border-electric/60 focus:bg-white focus:ring-4 focus:ring-electric/20"
      />
      {open && q.trim() && (
        <div
          id={`${idPrefix}-search-results`}
          role="listbox"
          className="absolute left-0 z-50 mt-2 w-80 max-w-[80vw] rounded-xl border border-slate-200/70 bg-white/95 p-1 shadow-2xl backdrop-blur-xl"
        >
          {everything && (
            <div className="px-3 pt-2 pb-1 text-xs text-navy/50">Press Enter to search customers, vendors, items and transactions too.</div>
          )}
          {results.length === 0 ? (
            <div className="px-3 py-3 text-sm text-navy/50">
              No page found. Try other words, like &ldquo;pay a bill&rdquo; or &ldquo;record a sale&rdquo;.
            </div>
          ) : (
            results.map((r, i) => (
              <button
                key={r.href}
                id={`${idPrefix}-opt-${i}`}
                role="option"
                aria-selected={i === active}
                type="button"
                onMouseEnter={() => setActive(i)}
                onClick={() => go(r.href)}
                className={`block w-full rounded-md px-3 py-2 text-left ${i === active ? 'bg-electric/[.12]' : ''}`}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-navy">{r.label}</span>
                  <span className="text-[10px] font-bold uppercase tracking-wide text-navy/30">{r.group}</span>
                </span>
                {r.description && <span className="block text-xs text-navy/50">{r.description}</span>}
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function NavItems({
  groups,
  pathname,
  collapsible,
  collapsed,
  onToggle,
  qbNames,
  rail = false,
}: {
  groups: NavGroup[];
  pathname: string;
  collapsible: boolean;
  collapsed: ReadonlySet<string>;
  onToggle: (heading: string) => void;
  /** My Preferences "Use QuickBooks names in the menu". */
  qbNames: boolean;
  /** The menu is collapsed to its icons (lib/navRail.ts). */
  rail?: boolean;
}) {
  const rc = (classes: string) => railClasses(classes, rail);
  const router = useRouter();
  // A plain click (or Enter) on a menu link asks before leaving a form being typed on the page;
  // Ctrl / Shift / middle clicks keep the browser's own behavior.
  const onLinkClick = (href: string) => (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    navigateGuarded(href, (h) => router.push(h));
  };
  return (
    <>
      {groups.map((group) => {
        const hasActive = group.links.some((l) => pathname === l.path || pathname.startsWith(l.path + '/'));
        // The group holding the current page always shows (without changing what is remembered).
        const isCollapsed = collapsible && !!group.heading && collapsed.has(group.heading) && !hasActive;
        const listId = `nav-group-${(group.heading || 'home').toLowerCase().replace(/[^a-z]+/g, '-')}`;
        return (
          <div key={group.heading || 'home'} className="mb-2">
            {group.heading && (
              <>
                {collapsible ? (
                  <button
                    type="button"
                    aria-expanded={!isCollapsed}
                    aria-controls={listId}
                    onClick={() => onToggle(group.heading)}
                    className={rc('hidden lg:flex w-full items-center justify-between rounded px-3 pt-3 pb-1 text-[11px] font-semibold text-navy/40 hover:text-navy outline-none focus-visible:ring-2 focus-visible:ring-electric/50')}
                  >
                    {group.heading}
                    {isCollapsed ? <ChevronRight className="h-3 w-3" aria-hidden="true" /> : <ChevronDown className="h-3 w-3" aria-hidden="true" />}
                  </button>
                ) : (
                  <div className={rc('hidden lg:block px-3 pt-3 pb-1 text-[11px] font-semibold text-navy/40')}>
                    {group.heading}
                  </div>
                )}
                {/* Collapsed mode: divider stands in for the group heading. */}
                <div className={rc('lg:hidden mx-2 my-2 border-t border-slate-200/70')} aria-hidden="true" />
              </>
            )}
            <div id={listId} className={rc(isCollapsed ? 'lg:hidden' : '')}>
              {group.links.map((nav) => {
                const Icon = nav.icon;
                const active = pathname === nav.path || pathname.startsWith(nav.path + '/');
                return (
                  <Link
                    key={nav.label}
                    href={linkHref(nav)}
                    onClick={onLinkClick(linkHref(nav))}
                    prefetch={false}
                    title={
                      menuLabel(nav, qbNames) !== nav.label
                        ? `${menuLabel(nav, qbNames)} (also called ${nav.label})`
                        : nav.qb && nav.qb !== nav.label
                          ? `${nav.label} (QuickBooks: ${nav.qb})`
                          : nav.label
                    }
                    aria-current={active ? 'page' : undefined}
                    className={rc(`relative flex items-center justify-center lg:justify-start gap-2.5 px-2 lg:px-2.5 py-1.5 rounded-lg transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-electric/50 ${
                      active
                        ? 'bg-electric/[.13] text-electric font-medium'
                        : 'text-navy/80 hover:text-navy hover:bg-navy/[.05]'
                    }`)}
                  >
                    <Icon className={`h-[17px] w-[17px] shrink-0 ${active ? '' : 'text-electric/80'}`} />
                    <span className={rc('hidden lg:inline-block text-sm')}>{menuLabel(nav, qbNames)}</span>
                    {nav.path === '/attention' && <AttentionBadge />}
                    {nav.path === AGENT_REQUESTS_HREF && <AgentRequestsBadge />}
                  </Link>
                );
              })}
            </div>
          </div>
        );
      })}
    </>
  );
}

/**
 * QuickBooks Desktop-style Left Icon Bar sections for Favorites and Open Windows.
 * Shown at the top of the expanded sidebar so veterans can jump between pinned tasks and
 * recently opened windows in one click without reaching for the top menu bar.
 */
function SidebarQuickBar({
  pathname,
  favorites,
  hiddenPaths,
}: {
  pathname: string;
  favorites: readonly string[];
  hiddenPaths: ReadonlySet<string>;
}) {
  const router = useRouter();
  const [windows, setWindows] = React.useState<OpenWindow[]>([]);
  const [favOpen, setFavOpen] = React.useState(true);
  const [winOpen, setWinOpen] = React.useState(true);

  React.useEffect(() => {
    const sync = () => setWindows(readOpenWindows());
    sync();
    window.addEventListener(OPEN_WINDOWS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(OPEN_WINDOWS_CHANGED_EVENT, sync);
  }, [pathname]);

  const visibleFavs = favorites.filter((p) => !hiddenPaths.has(p));
  const go = (href: string) => navigateGuarded(href, (h) => router.push(h));

  function closeWin(w: OpenWindow) {
    const { list: rest, show } = closeWindow(readOpenWindows(), w.path);
    writeOpenWindows(rest);
    setWindows(rest);
    if (w.path === pathname) {
      go(show);
    }
  }

  return (
    <div className="hidden lg:block mb-2 pb-2 border-b border-slate-200/70 space-y-1">
      {/* Favorites */}
      <div>
        <div className="flex items-center justify-between px-2 py-1">
          <button
            type="button"
            onClick={() => setFavOpen((v) => !v)}
            aria-expanded={favOpen}
            className="flex items-center gap-1.5 rounded text-[11px] font-semibold text-navy/50 hover:text-navy outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
          >
            {favOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
            <Star className="h-3 w-3 text-gold" aria-hidden="true" />
            Favorites{visibleFavs.length > 0 ? ` (${visibleFavs.length})` : ''}
          </button>
          <button
            type="button"
            onClick={() => window.dispatchEvent(new Event(CUSTOMIZE_FAVORITES_EVENT))}
            title="Customize Favorites"
            aria-label="Customize Favorites"
            className="rounded p-0.5 text-navy/40 hover:text-electric hover:bg-navy/[.05]"
          >
            <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          </button>
        </div>
        {favOpen && (
          <div className="pl-2 space-y-0.5">
            {visibleFavs.length === 0 ? (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event(CUSTOMIZE_FAVORITES_EVENT))}
                className="w-full text-left px-2 py-1 text-xs text-navy/45 hover:text-electric rounded"
              >
                + Pin favorite pages…
              </button>
            ) : (
              visibleFavs.map((path) => {
                const active = pathname === path || pathname.startsWith(path + '/');
                return (
                  <button
                    key={path}
                    type="button"
                    onClick={() => go(path)}
                    className={`w-full text-left truncate px-2 py-1 rounded-md text-xs transition-colors ${
                      active ? 'bg-electric/[.13] text-electric font-medium' : 'text-navy/75 hover:bg-navy/[.05] hover:text-navy'
                    }`}
                  >
                    {windowLabelFor(path) ?? path}
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>

      {/* Open Windows (QuickBooks Desktop Left Icon Bar) */}
      {windows.length > 1 && (
        <div>
          <div className="flex items-center justify-between px-2 py-1">
            <button
              type="button"
              onClick={() => setWinOpen((v) => !v)}
              aria-expanded={winOpen}
              className="flex items-center gap-1.5 rounded text-[11px] font-semibold text-navy/50 hover:text-navy outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
            >
              {winOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              <Layers className="h-3 w-3 text-electric/75" aria-hidden="true" />
              Open Windows ({windows.length})
            </button>
            <button
              type="button"
              onClick={() => window.dispatchEvent(new Event(OPEN_WINDOW_LIST_EVENT))}
              title="Open Window List (Ctrl+Tab)"
              className="rounded px-1 text-[10px] font-semibold text-navy/40 hover:text-electric hover:bg-navy/[.05]"
            >
              All…
            </button>
          </div>
          {winOpen && (
            <div className="pl-2 space-y-0.5 max-h-36 overflow-y-auto">
              {windows.map((w) => {
                const active = w.path === pathname;
                return (
                  <div
                    key={w.path}
                    className={`group flex items-center gap-1 rounded-md px-2 py-1 text-xs ${
                      active ? 'bg-electric/[.13] text-electric font-medium' : 'text-navy/75 hover:bg-navy/[.05]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => go(w.href)}
                      className="flex-1 truncate text-left"
                      title={w.label}
                    >
                      {w.label}
                    </button>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        closeWin(w);
                      }}
                      aria-label={`Close ${w.label}`}
                      title={`Close ${w.label}`}
                      className="opacity-0 group-hover:opacity-100 focus:opacity-100 rounded p-0.5 text-navy/40 hover:text-red-500"
                    >
                      <X className="h-3 w-3" aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export default function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname() || '';
  const bare = isBarePath(pathname);
  const [company, setCompany] = React.useState<CompanyRow | null>(null);
  const [switcherOpen, setSwitcherOpen] = React.useState(false);
  // Instant firm switcher shortcut: Ctrl+Shift+C (Cmd+Shift+C on macOS).
  React.useEffect(() => {
    if (bare) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'c') {
        e.preventDefault();
        setSwitcherOpen((v) => !v);
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bare]);
  // Users & Roles: hide sidebar entries the user's roles can't use (cosmetic; server enforces).
  const { me } = useMe(!bare);
  // Preferences: features turned off (estimates, sales orders, POs, inventory, time, sales tax,
  // units of measure) drop out of the sidebar like QB's menus, their pages show a plain
  // 'turned off' message, and the server refuses their saves (lib/featureGate.ts).
  const prefs = usePreferences(!bare);
  // Agent full access: "Agent requests" is on the menu (and found by search) only while the
  // company has an agent; the same poll as its count bubble and the title bar. The command bar
  // is told too, so "go to agent requests" says where an agent is connected instead of opening it.
  const hasAgents = (useAgentRequestCount(!bare)?.agents ?? 0) > 0;
  const hiddenPaths = React.useMemo(
    () =>
      new Set([
        ...featureHiddenPaths(prefs.company),
        // gapsb A2: Currencies is hidden while Multiple Currencies is off.
        ...(prefs.loaded ? multiCurrencyHiddenPaths(prefs.company) : []),
        ...(hasAgents ? [] : [AGENT_REQUESTS_HREF]),
      ]),
    [prefs.company, prefs.loaded, hasAgents],
  );
  // The desktop app's own menus (Company … Lists, electron/menuRoutes.js) leave the same pages
  // off, so a feature that is off is hidden from every menu, not only the sidebar.
  const hiddenKey = [...hiddenPaths].sort().join('|');
  React.useEffect(() => {
    if (bare || !prefs.loaded) return;
    void chromeMenuBridge()?.setHiddenMenuPaths?.(hiddenKey ? hiddenKey.split('|') : [])?.catch?.(() => {});
  }, [bare, prefs.loaded, hiddenKey]);
  // Menu style (My Preferences > General > Menu style, or the switch in the sidebar). The last
  // choice is cached locally so the menu doesn't flicker while preferences load.
  const [localMode, setLocalMode] = React.useState<NavMode | null>(null);
  React.useEffect(() => {
    const cached = readLocal(NAV_MODE_KEY);
    if (cached === 'simple' || cached === 'advanced') setLocalMode(cached);
  }, []);
  React.useEffect(() => {
    if (prefs.loaded) {
      setLocalMode(prefs.my.navMode);
      writeLocal(NAV_MODE_KEY, prefs.my.navMode);
    }
  }, [prefs.loaded, prefs.my.navMode]);
  // Before preferences load, prefs.my is DEFAULT_MY_PREFERENCES (All menus): no Simple flash.
  const navMode: NavMode = localMode ?? prefs.my.navMode;
  async function changeMode(m: NavMode) {
    setLocalMode(m);
    writeLocal(NAV_MODE_KEY, m);
    try {
      await api.patch('/api/preferences/my', { navMode: m });
      await refreshPreferences();
    } catch {
      toast('Could not save the menu style; it will reset next time.', 'danger');
    }
  }
  // Advanced mode: groups fold away and stay the way the person left them.
  const [collapsed, setCollapsed] = React.useState<Set<string>>(new Set());
  React.useEffect(() => {
    const raw = readLocal(collapsedKey(me?.id));
    try {
      setCollapsed(new Set(raw ? (JSON.parse(raw) as string[]) : []));
    } catch {
      setCollapsed(new Set());
    }
  }, [me?.id]);
  function toggleGroup(heading: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(heading)) next.delete(heading);
      else next.add(heading);
      writeLocal(collapsedKey(me?.id), JSON.stringify([...next]));
      return next;
    });
  }
  // The left menu collapsed to its icons (the Collapse / Expand button at its top, or Ctrl+\),
  // remembered on this computer for this user. Narrow windows always show the icons.
  const [rail, setRail] = React.useState(false);
  React.useEffect(() => {
    setRail(readLocal(railKey(me?.id)) === '1');
  }, [me?.id]);
  const toggleRail = React.useCallback(() => {
    setRail((prev) => {
      writeLocal(railKey(me?.id), prev ? '0' : '1');
      return !prev;
    });
  }, [me?.id]);
  React.useEffect(() => {
    if (bare) return;
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.isComposing) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && (e.key === '\\' || e.code === 'Backslash')) {
        e.preventDefault();
        toggleRail();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [bare, toggleRail]);
  const [openWinCount, setOpenWinCount] = React.useState(0);
  React.useEffect(() => {
    if (bare) return;
    const sync = () => setOpenWinCount(readOpenWindows().length);
    sync();
    window.addEventListener(OPEN_WINDOWS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(OPEN_WINDOWS_CHANGED_EVENT, sync);
  }, [bare, pathname]);
  const [pinning, setPinning] = React.useState(false);
  const canPinCurrent = isFavoritePath(pathname) && pathname !== '/dashboard' && !hiddenPaths.has(pathname);
  const isPinned = canPinCurrent && prefs.my.favorites.includes(pathname);
  async function togglePinCurrent() {
    if (!canPinCurrent || pinning) return;
    const cur = prefs.my.favorites;
    let next: string[];
    if (cur.includes(pathname)) {
      next = cur.filter((p) => p !== pathname);
    } else {
      if (cur.length >= MAX_FAVORITES) {
        toast(`The Favorites menu holds at most ${MAX_FAVORITES} pages.`, 'info');
        return;
      }
      next = [...cur, pathname];
    }
    setPinning(true);
    try {
      await api.patch('/api/preferences/my', { favorites: next });
      await refreshPreferences();
      toast(cur.includes(pathname) ? 'Removed from Favorites.' : 'Pinned to Favorites.', 'success');
    } catch {
      toast('Could not update Favorites.', 'danger');
    } finally {
      setPinning(false);
    }
  }
  const rc = (classes: string) => railClasses(classes, rail);
  const visibleGroups = React.useMemo(
    () => visibleNavGroups(navMode, me?.permissions, hiddenPaths),
    [navMode, me?.permissions, hiddenPaths],
  );
  const blockedGate = prefs.loaded ? blockingFeatureGate(pathname, prefs.company) : null;
  const [assistantOpen, setAssistantOpen] = React.useState(false);
  // ?assistant=1 (the Home AI card's "waiting for your approval" link) opens Ask AI once.
  React.useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get('assistant') !== '1') return;
    setAssistantOpen(true);
    q.delete('assistant');
    const rest = q.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}`);
  }, [pathname]);
  const closeAssistant = React.useCallback(() => setAssistantOpen(false), []);
  // prefsperms K: QB Enterprise activities in the screens (components/ActivityGuard.tsx).
  useActivityButtons(pathname, me?.permissions);
  const noAccess = !blockedGate && pageBlocked(pathname, me?.permissions);

  if (bare) return <>{children}</>;

  async function logout() {
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.href = '/login';
    }
  }

  return (
    <div className="min-h-screen flex bg-offwhite">
      {company?.accentColor && (
        <div
          data-company-accent-strip=""
          aria-hidden="true"
          className="print-hidden pointer-events-none fixed top-0 left-0 right-0 h-[3px] z-50"
          style={{ backgroundColor: company.accentColor }}
        />
      )}
      <aside
        data-shell-chrome
        data-nav-rail={rail ? 'collapsed' : 'expanded'}
        className={rc('w-20 lg:w-60 sticky top-[calc(var(--titlebar-h)+var(--banner-h,0px))] h-[calc(100vh-var(--titlebar-h)-var(--banner-h,0px))] bg-chrome/80 backdrop-blur-xl z-10 flex flex-col pt-4 pb-3 px-2 lg:px-3 border-r border-slate-200/80')}
      >
        <div className={rc('flex items-center justify-center lg:justify-start gap-2.5 lg:px-2 mb-4 shrink-0')}>
          <div className="rounded-[10px] bg-gradient-to-b from-electric/85 to-electric h-9 w-9 flex items-center justify-center shadow-sm">
            <Briefcase className="text-white h-[18px] w-[18px]" />
          </div>
          <h1 className={rc('text-navy font-semibold text-lg tracking-tight leading-tight hidden lg:block')}>
            Ironbooks
          </h1>
          {/* Collapse the menu to its icons (wide windows; narrow ones always show the icons). */}
          {!rail && (
            <button
              type="button"
              onClick={toggleRail}
              title="Collapse the menu (Ctrl+\)"
              aria-label="Collapse the menu"
              aria-expanded="true"
              className="hidden lg:flex ml-auto h-7 w-7 items-center justify-center rounded-md text-navy/40 hover:text-navy hover:bg-navy/[.06] outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
            >
              <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {rail && (
          <button
            type="button"
            onClick={toggleRail}
            title="Expand the menu (Ctrl+\)"
            aria-label="Expand the menu"
            aria-expanded="false"
            className="hidden lg:flex mx-auto -mt-2 mb-3 h-7 w-7 items-center justify-center rounded-md text-navy/40 hover:text-navy hover:bg-navy/[.06] outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
          >
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
        {/* Collapsed: the menu switch and page search are in the top bar, as on a narrow window. */}
        {!rail && <MenuModeToggle mode={navMode} onChange={changeMode} />}
        {/* prefsperms A2: My Preferences > Search "Show the search box in the menu". */}
        {!rail && prefs.my.showSearchBox && (
          <SidebarSearch permissions={me?.permissions} hiddenPaths={hiddenPaths} company={prefs.company} everything={prefs.my.searchDefault === 'everything'} />
        )}
        <nav
          aria-label={navMode === 'simple' ? 'Everyday tasks' : 'All menus'}
          className="flex flex-col gap-0.5 w-full flex-1 min-h-0 overflow-y-auto overscroll-contain pr-1 -mr-1"
        >
          {!rail && (
            <SidebarQuickBar
              pathname={pathname}
              favorites={prefs.my.favorites}
              hiddenPaths={hiddenPaths}
            />
          )}
          <NavItems
            groups={visibleGroups}
            pathname={pathname}
            collapsible={navMode === 'advanced'}
            collapsed={collapsed}
            onToggle={toggleGroup}
            qbNames={prefs.my.quickBooksNames}
            rail={rail}
          />
          {navMode === 'simple' && (
            <button
              type="button"
              onClick={() => changeMode('advanced')}
              className={rc('hidden lg:block mt-1 px-3 py-2 text-left text-xs font-semibold text-electric hover:underline outline-none focus-visible:ring-2 focus-visible:ring-electric/50 rounded')}
            >
              Show all menus…
            </button>
          )}
        </nav>
        <div className="shrink-0 pt-3 mt-1 border-t border-slate-200/70">
          <BackupIndicator rail={rail} />
          <button
            type="button"
            onClick={() => openHelpWindow('shortcuts')}
            title="Keyboard shortcuts (?)"
            aria-label="Keyboard shortcuts"
            className={rc('flex items-center justify-center lg:justify-start gap-2.5 text-navy/60 hover:text-navy hover:bg-navy/[.05] px-2 lg:px-2.5 py-1.5 rounded-lg w-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50')}
          >
            <Keyboard className="h-[17px] w-[17px] shrink-0" aria-hidden="true" />
            <span className={rc('hidden lg:inline-block text-sm')}>Shortcuts</span>
            <kbd className={rc('hidden lg:inline-block ml-auto rounded border border-slate-200 bg-white px-1 text-[10px] font-semibold text-navy/45')}>?</kbd>
          </button>
          <button
            onClick={logout}
            title="Sign out"
            className={rc('flex items-center justify-center lg:justify-start gap-2.5 text-navy/60 hover:text-red-500 hover:bg-red-50 px-2 lg:px-2.5 py-1.5 rounded-lg w-full transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50')}
          >
            <LogOut className="h-[17px] w-[17px] shrink-0" />
            <span className={rc('hidden lg:inline-block text-sm')}>Sign out</span>
          </button>
          <div className={rc('hidden lg:block px-2.5 pt-2 text-[10px] text-navy/35')}>
            Ironbooks v{process.env.NEXT_PUBLIC_APP_VERSION}
          </div>
        </div>
      </aside>
      <main className="flex-1 flex flex-col min-w-0">
        <header className="relative z-20 flex flex-wrap items-center justify-end gap-2 px-6 pt-4 pb-1" data-shell-chrome>
          <div className="mr-auto flex items-center gap-1.5 min-w-0">
            {/* Compact Back / Forward navigation (guarded through LeaveGuard, matching Alt+Left / Alt+Right). */}
            <div className="inline-flex items-center rounded-full border border-slate-200 bg-white shadow-sm overflow-hidden">
              <button
                type="button"
                onClick={() => void historyGuarded('back')}
                title="Back (Alt+Left)"
                aria-label="Go back"
                className="flex h-8 w-7 items-center justify-center text-navy/60 hover:bg-slate-50 hover:text-navy transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-electric/50"
              >
                <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                onClick={() => void historyGuarded('forward')}
                title="Forward (Alt+Right)"
                aria-label="Go forward"
                className="flex h-8 w-7 items-center justify-center border-l border-slate-200/80 text-navy/60 hover:bg-slate-50 hover:text-navy transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-electric/50"
              >
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>
            {openWinCount > 1 && (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new Event(OPEN_WINDOW_LIST_EVENT))}
                title="Open Window List (Ctrl+Tab to cycle)"
                aria-label={`Open windows (${openWinCount})`}
                className="inline-flex h-8 items-center gap-1.5 rounded-full border border-slate-200 bg-white px-2.5 text-xs font-medium text-navy/70 shadow-sm hover:border-electric/50 hover:text-electric transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
              >
                <Layers className="h-3.5 w-3.5 text-electric/80" aria-hidden="true" />
                <span className="hidden xl:inline">Windows</span>
                <span className="tabular-nums font-semibold">{openWinCount}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                const search = typeof window !== 'undefined' ? window.location.search : '';
                const label = pageLabelFor(pathname, search) ?? (typeof document !== 'undefined' ? document.title : '');
                void tearOffWindow(`${pathname}${search}`, label || undefined);
              }}
              title="Pop out window"
              aria-label="Pop out window"
              className="flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white text-navy/55 shadow-sm hover:border-electric/50 hover:text-electric hover:bg-slate-50 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50"
            >
              <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
            {canPinCurrent && (
              <button
                type="button"
                disabled={pinning}
                onClick={() => void togglePinCurrent()}
                aria-pressed={isPinned}
                title={isPinned ? 'Unpin this page from Favorites' : 'Pin this page to Favorites'}
                aria-label={isPinned ? 'Unpin this page from Favorites' : 'Pin this page to Favorites'}
                className={`flex h-8 w-8 items-center justify-center rounded-full border border-slate-200 bg-white shadow-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50 ${
                  isPinned ? 'text-gold hover:bg-slate-50' : 'text-navy/45 hover:text-gold hover:bg-slate-50'
                }`}
              >
                <Star className={`h-3.5 w-3.5 ${isPinned ? 'fill-current' : ''}`} aria-hidden="true" />
              </button>
            )}
            {/* "What is this page?" — plain-language help for the current screen (lib/pageHelp.ts). */}
            {pageHelpFor(pathname) && (
              <span className="ml-1 text-sm text-navy/60 whitespace-nowrap" data-page-help>
                <Help key={pathname} page={pathname} side="bottom">
                  What is this page?
                </Help>
              </span>
            )}
          </div>
          {/* Narrow windows / collapsed rail: page search and menu switch live here. */}
          {prefs.my.showSearchBox && (
            <SidebarSearch
              permissions={me?.permissions}
              hiddenPaths={hiddenPaths}
              company={prefs.company}
              idPrefix="ts"
              className={rc('relative w-36 sm:w-44 lg:hidden')}
              everything={prefs.my.searchDefault === 'everything'}
            />
          )}
          <MenuModeToggle mode={navMode} onChange={changeMode} className={rc('flex lg:hidden w-40')} />
          <CommandBarButton />
          <button
            type="button"
            onClick={() => setAssistantOpen(true)}
            title="Ask about your books"
            className="flex h-8 items-center gap-1.5 rounded-full bg-white border border-slate-200 px-3 text-[13px] font-medium text-navy shadow-sm hover:bg-slate-50 transition-colors outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
          >
            <Sparkles className="h-4 w-4 text-electric" />
            Ask AI
          </button>
          <AppearanceButton />
          <CompanyChip company={company} onCompany={setCompany} onOpenSwitcher={() => setSwitcherOpen(true)} />
        </header>
        <BackupWarningBanner />
        <AccountantCopyBanner pathname={pathname} />
        <ReturnBackBar />
        <PinnedWatchStrip companyId={company?.id ?? null} />
        {/* F5 (QuickBooks' Refresh) starts the page area over in place: components/PageRefresh.tsx. */}
        <PageRefresh>{blockedGate ? <FeatureOff gate={blockedGate} /> : noAccess ? <NoAccess pathname={pathname} /> : children}</PageRefresh>
      </main>
      <CommandPalette permissions={me?.permissions} hiddenPaths={hiddenPaths} hasAgents={hasAgents} />
      <AssistantPanel open={assistantOpen} onClose={closeAssistant} />
      <GlobalShortcuts />
      <PreferenceBehaviors />
      <UndoToast />
      <RuleSuggestionToast />
      <ReceiptDropZone enabled={canDo(me, 'lists', 'create')} />
      <FormShortcuts />
      <SelectSearch />
      <KeyboardCommands />
      <ProductInfo />
      <WindowList />
      <FavoritesMenu permissions={me?.permissions} hiddenPaths={hiddenPaths} />
      <CompanySwitcherModal
        open={switcherOpen}
        onClose={() => setSwitcherOpen(false)}
        currentCompanyId={company?.id ?? null}
      />
      <TitleSync company={company?.name ?? null} />
    </div>
  );
}
