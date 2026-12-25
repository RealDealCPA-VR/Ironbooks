/**
 * QuickBooks' open windows, for a one-page-at-a-time app: the pages opened this session, in the
 * order they were first opened (QuickBooks' Window > Open Window List). Ctrl+Tab / Ctrl+F6 move to
 * the next one, Ctrl+Shift+Tab / Ctrl+Shift+F6 to the previous one, Ctrl+F4 closes the current
 * one (components/WindowList.tsx). Pure: the list lives in sessionStorage there.
 */

export interface OpenWindow {
  /** The page's path: one window per page. */
  path: string;
  /** Where to reopen it: the path with the query it was last shown with (never ?new=1). */
  href: string;
  /** What it is called (the window title). */
  label: string;
}

/** QuickBooks keeps a long list; this many is plenty and keeps the list readable. */
export const MAX_OPEN_WINDOWS = 15;

/**
 * Window event dispatched by pages (e.g. Account Registers, Reports, Drilldown) to set a
 * specific window title in both `document.title` and the Open Windows list.
 * Detail: `{ label: string }`.
 */
export const WINDOW_TITLE_EVENT = 'ironbooks:window-title';

/**
 * Publish a specific title for the current window (e.g. `"Register — Business Checking"` or
 * `"General Ledger"`). Updates `document.title` immediately (preserving any company suffix) and
 * notifies `WindowList` and `TitleSync`.
 */
export function setWindowTitle(label: string): void {
  const clean = label.trim();
  if (!clean || typeof window === 'undefined') return;
  try {
    const parts = document.title.split(' — ');
    // Preserve trailing company name when document.title is "Ironbooks — <Page> — <Company>".
    const company = parts.length >= 3 ? parts[parts.length - 1] : null;
    document.title = ['Ironbooks', clean, company].filter(Boolean).join(' — ');
    window.dispatchEvent(new CustomEvent(WINDOW_TITLE_EVENT, { detail: { label: clean } }));
  } catch {
    /* ignore in non-DOM test environments */
  }
}

/** Query keys that open a blank form or a one-off view: reopening a window must not repeat them. */
export const ONE_SHOT_PARAMS = ['new', 'prefill', 'mem'] as const;

/** The href a window reopens at: `href` without the one-shot query keys. */
export function reopenHref(href: string): string {
  const [pathAndQuery, hash = ''] = href.split('#');
  const [path, query = ''] = pathAndQuery.split('?');
  const params = new URLSearchParams(query);
  for (const k of ONE_SHOT_PARAMS) params.delete(k);
  const qs = params.toString();
  return `${path}${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
}

/** The list after visiting `href` (labelled `label`): a new page is added at the end. */
export function visitWindow(list: OpenWindow[], href: string, label: string): OpenWindow[] {
  const path = href.split('?')[0].split('#')[0];
  const at = list.findIndex((w) => w.path === path);
  const entry: OpenWindow = { path, href: reopenHref(href), label: label || path };
  if (at >= 0) {
    const next = list.slice();
    next[at] = entry;
    return next;
  }
  const next = [...list, entry];
  return next.length > MAX_OPEN_WINDOWS ? next.slice(next.length - MAX_OPEN_WINDOWS) : next;
}

/** The window `step` places after (1) or before (-1) the current page, or null with one window. */
export function cycleWindow(list: OpenWindow[], currentPath: string, step: 1 | -1): OpenWindow | null {
  if (list.length < 2) return null;
  const i = list.findIndex((w) => w.path === currentPath);
  if (i < 0) return list[step === 1 ? 0 : list.length - 1];
  return list[(i + step + list.length) % list.length];
}

/**
 * Ctrl+F4 on a page: the list without it, and the window to show instead — the one opened before
 * it, else the next one, else Home.
 */
export function closeWindow(list: OpenWindow[], currentPath: string, home = '/dashboard'): { list: OpenWindow[]; show: string } {
  const i = list.findIndex((w) => w.path === currentPath);
  const rest = list.filter((w) => w.path !== currentPath);
  if (!rest.length) return { list: [], show: home };
  const show = i > 0 ? rest[i - 1] : rest[0];
  return { list: rest, show: show.href };
}

/** Read the stored list, dropping anything malformed. */
export function parseWindowList(raw: string | null): OpenWindow[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw) as unknown;
    if (!Array.isArray(data)) return [];
    return data
      .filter(
        (w): w is OpenWindow =>
          !!w && typeof w === 'object' && typeof (w as OpenWindow).path === 'string' && typeof (w as OpenWindow).href === 'string' &&
          (w as OpenWindow).href.startsWith('/') && !(w as OpenWindow).href.startsWith('//'),
      )
      .map((w) => ({ path: w.path, href: w.href, label: typeof w.label === 'string' ? w.label : w.path }))
      .slice(-MAX_OPEN_WINDOWS);
  } catch {
    return [];
  }
}

const MAX_TEAR_OFF_HREF_LENGTH = 2048;
const TEAR_OFF_TRAVERSAL_RE = /(?:^|\/)(?:\.\.|%2e%2e|%2e\.|\.%2e)(?:\/|$)/i;

/**
 * Strictly validate an in-app path before tearing it off into a new Electron window or browser
 * popup. Rejects external origins, protocol-relative (`//`), backslash escapes (`/\`), path
 * traversal (`..`), control characters, and non-path schemes (`javascript:`, `data:`, `file:`,
 * `https://`, ...).
 */
export function sanitizeTearOffHref(href: string | null | undefined): string | null {
  if (typeof href !== 'string') return null;
  const trimmed = href.trim();
  if (!trimmed || trimmed.length > MAX_TEAR_OFF_HREF_LENGTH) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  const pathnameOnly = trimmed.split(/[?#]/)[0];
  if (TEAR_OFF_TRAVERSAL_RE.test(pathnameOnly)) return null;
  try {
    if (TEAR_OFF_TRAVERSAL_RE.test(decodeURIComponent(pathnameOnly))) return null;
    const u = new URL(trimmed, 'http://ironbooks.local');
    if (u.origin !== 'http://ironbooks.local' || u.username || u.password) return null;
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return null;
  }
}

interface TearOffBridge {
  tearOffWindow?: (href: string, title?: string) => Promise<boolean | { ok?: boolean }>;
}

/**
 * Pop an in-app page out into a separate window (multi-monitor workflow).
 * Uses Electron's `window:tearOff` IPC bridge (`window.ironbooksDesktop.tearOffWindow`) when
 * running in the desktop shell, falling back to a same-origin `window.open(..., 'noopener')`
 * in a regular browser. Returns false if `href` is rejected or cannot be opened.
 */
export async function tearOffWindow(href: string, title?: string): Promise<boolean> {
  const safeHref = sanitizeTearOffHref(href);
  if (!safeHref || typeof window === 'undefined') return false;
  const cleanTitle = typeof title === 'string' ? title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120) : '';

  const win = window as unknown as {
    ironbooksDesktop?: TearOffBridge;
    bookkeeper?: TearOffBridge;
  };
  const desktopTearOff = win.ironbooksDesktop?.tearOffWindow ?? win.bookkeeper?.tearOffWindow;
  if (typeof desktopTearOff === 'function') {
    try {
      const res = await desktopTearOff(safeHref, cleanTitle || undefined);
      if (typeof res === 'boolean') return res;
      return Boolean(res && typeof res === 'object' && res.ok);
    } catch {
      return false;
    }
  }

  try {
    const origin = window.location?.origin;
    if (!origin || origin === 'null') return false;
    const resolved = new URL(safeHref, origin);
    if (resolved.origin !== origin) return false;
    if (typeof window.open !== 'function') return false;
    window.open(resolved.toString(), '_blank', 'noopener,width=1200,height=820');
    return true;
  } catch {
    return false;
  }
}
