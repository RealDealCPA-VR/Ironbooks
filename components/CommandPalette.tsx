'use client';
/**
 * Command bar (Ctrl+K / Cmd+K, or the "Search or type a command" button) — mounted
 * once from the app shell (components/AppShell.tsx).
 *
 * One box, five sources, all limited to what this person may use (same rules as the sidebar):
 *   - Do it      — a plain-English command understood by the deterministic grammar
 *                  (lib/commands/grammar.ts), previewed live as you type; Enter runs it through
 *                  POST /api/command-bar (read-only: forms open PREFILLED for you to save)
 *   - Suggested  — everyday phrases ("I got paid" → Receive Payments)
 *   - Actions    — new invoice, pay bills, reconcile, record deposit…
 *   - Pages      — the sidebar's page search (lib/nav.ts searchPages)
 *   - Reports    — every report by its name: the Report Center's cards and the standard catalog
 *                  (lib/reports/reportSearch.ts). A report named in full ("trial balance", "go to
 *                  general ledger") comes right after the command, so Enter opens it.
 *   - Records    — customers, vendors, items, invoices/bills by number (GET /api/search)
 * plus "Ask: <text>" which also lets the company's AI model (if one is configured) interpret
 * the request into the same structured command. Everything works with AI off.
 *
 * Keyboard: ↑/↓ move, Enter runs, Esc closes. ARIA: dialog + combobox + listbox with groups.
 *
 * A page this window hides (a feature switched off, or "Agent requests" while the company has no
 * agent) is never opened from here: a command that leads to one says why it is not on and where to
 * turn it on (lib/nav.ts hiddenPageNotice). "Go to agent requests" is settled here, from the same
 * count poll that puts the page on the menu (`hasAgents`), so it opens exactly when the menu shows
 * it. The server's "go to …" (lib/services/commandBar.ts: "Ask: …" and AI answers) finds that page
 * only when it is told the company has an agent (searchPages' strict rule); a server answer that
 * leads to a page this window hides is still said, not opened (showResult).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Search, Sparkles, CornerDownLeft } from 'lucide-react';
import { api, ApiError } from '@/lib/client';
import { AGENT_ONLY_PATHS, hiddenPageNotice, searchPages } from '@/lib/nav';
import { matchIntents } from '@/lib/nav-actions';
import { parseCommand } from '@/lib/commands/grammar';
import { describeIntent, type CommandIntent, type ResolveHints } from '@/lib/commands/intent';
import { filterActions, canOpenHref, type PermissionMap } from '@/lib/commands/actions';
import { PREFILL_EVENT, stashPrefill, type FormPrefill } from '@/lib/commands/prefill';
import type { Area } from '@/lib/permissions/model';
import { toast } from '@/components/ui';
import { globalShortcutFor, isEditableTarget, navigateGuarded } from '@/lib/shortcuts';
import { searchReports, type ReportSearchResult } from '@/lib/reports/reportSearch';
import { reportActivity, reportFeatureOff } from '@/lib/reports/catalog';
import { canUseActivity } from '@/lib/permissions/pageAccess';
import { usePreferences } from '@/lib/usePreferences';
import { REPORT_CENTER_SECTIONS } from '@/app/reports/_components/reportCenterSections';
import { readOpenWindows, windowLabelFor } from './WindowList';
import { withBackHref } from '@/lib/returnNav';

/** Client-side check for amount queries ("123.45", "$1,234.50", "-45.20", "(45.20)"). */
function parseClientAmount(q: string): string | null {
  let cleaned = q.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('(') && cleaned.endsWith(')')) cleaned = cleaned.slice(1, -1).trim();
  cleaned = cleaned.replace(/^[-−]/, '').trim().replace(/^\$/, '').trim().replace(/,/g, '');
  return /^\d+(\.\d{1,2})?$/.test(cleaned) ? cleaned : null;
}

/** The Report Center's cards, searched by name with the catalog (one list, made once). */
const REPORT_CARDS = REPORT_CENTER_SECTIONS.flatMap((s) => s.cards);

/** Fired on window to open the command bar from anywhere (e.g. the header button). */
export const OPEN_COMMAND_BAR_EVENT = 'ironbooks:open-command-bar';
export function openCommandBar(initial?: string) {
  window.dispatchEvent(new CustomEvent(OPEN_COMMAND_BAR_EVENT, { detail: { text: initial ?? '' } }));
}

interface SearchResult {
  type: string;
  label: string;
  href: string;
  description?: string;
  registerHref?: string;
}

interface ChooseOption {
  label: string;
  description?: string;
  intent: CommandIntent;
  hints?: ResolveHints;
}

type CommandResult = {
  source: string;
  understood?: string;
  aiAvailable?: boolean;
  ai?: { providerId: string; locality: string; redacted: boolean };
} & (
  | { type: 'prefill'; form: FormPrefill['kind']; href: string; title: string; summary: string; notes: string[]; prefill: FormPrefill }
  | { type: 'navigate'; href: string; title: string; summary?: string; notes?: string[] }
  | {
      type: 'answer';
      title: string;
      answer: string;
      amount: string;
      range: { from: string; to: string; label: string };
      breakdown: { label: string; amount: string }[];
      href: string | null;
      linkLabel: string;
      notes?: string[];
    }
  | { type: 'choose'; question: string; options: ChooseOption[] }
  | { type: 'denied'; message: string }
  | { type: 'unknown'; message: string; examples: string[] }
);

interface Row {
  id: string;
  group: string;
  label: string;
  description?: string;
  badge?: string;
  run: () => void;
}

/** Panel shown above the rows after a command ran (answer, question, message). */
interface Panel {
  tone: 'answer' | 'question' | 'info' | 'warn';
  heading: string;
  body?: string;
  amount?: string;
  breakdown?: { label: string; amount: string }[];
  notes?: string[];
}

function fmtMoney(v: string): string {
  // Display only — the value was computed with decimal.js on the server.
  const [int, frac = ''] = v.replace('-', '').split('.');
  const withCommas = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v.startsWith('-') ? '-' : ''}$${withCommas}.${(frac + '00').slice(0, 2)}`;
}

function basePath(href: string) {
  return href.split('?')[0].split('#')[0];
}

export default function CommandPalette({
  permissions,
  hiddenPaths,
  hasAgents = false,
}: {
  permissions?: Partial<Record<Area, readonly string[]>> | null;
  hiddenPaths?: ReadonlySet<string>;
  /** The company has an agent (the window's count poll): "Agent requests" is on. Unknown is no. */
  hasAgents?: boolean;
} = {}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [records, setRecords] = useState<SearchResult[]>([]);
  const [recordsLoading, setRecordsLoading] = useState(false);
  const [active, setActive] = useState(0);
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  /** Rows replacing the search results while a command's answer/choices are shown. */
  const [panelRows, setPanelRows] = useState<Row[] | null>(null);
  const [openWindows, setOpenWindows] = useState<ReturnType<typeof readOpenWindows>>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const perms: PermissionMap = permissions;
  // A catalog report of a feature switched off (inventory, payroll, sales tax) is not offered,
  // as in the Report Center. The shell has loaded these already (shared cache).
  const prefs = usePreferences();

  const reset = useCallback(() => {
    setPanel(null);
    setPanelRows(null);
    setActive(0);
  }, []);

  // A QB shortcut typed in the box (Ctrl+I, Ctrl+W, …) moves to another page: close behind it.
  const pathname = usePathname();
  useEffect(() => setOpen(false), [pathname]);

  // Open / close: Ctrl/Cmd+K toggles; F3 / Ctrl+2 (QuickBooks' Search) open it; the header button
  // and openCommandBar() dispatch OPEN_COMMAND_BAR_EVENT. (Ctrl+F is QB's Find: the Find
  // Transactions page, lib/shortcuts.ts.)
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      const command = globalShortcutFor(e, isEditableTarget(e.target))?.command;
      if (command === 'palette') {
        e.preventDefault();
        setOpen((o) => {
          if (!o) restoreFocus.current = document.activeElement as HTMLElement | null;
          return !o;
        });
      } else if (command === 'search') {
        e.preventDefault();
        setOpen((o) => {
          if (!o) restoreFocus.current = document.activeElement as HTMLElement | null;
          return true;
        });
      }
    }
    function onOpen(e: Event) {
      restoreFocus.current = document.activeElement as HTMLElement | null;
      const text = (e as CustomEvent<{ text?: string }>).detail?.text ?? '';
      setQ(text);
      setOpen(true);
    }
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_COMMAND_BAR_EVENT, onOpen);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener(OPEN_COMMAND_BAR_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (open) {
      setOpenWindows(readOpenWindows());
      const t = setTimeout(() => inputRef.current?.focus(), 30);
      return () => clearTimeout(t);
    }
    setQ('');
    setRecords([]);
    setRecordsLoading(false);
    setBusy(false);
    reset();
    restoreFocus.current?.focus?.();
  }, [open, reset]);

  // Records (customers, vendors, items, invoices/bills/checks/deposits/transfers/JEs…),
  // permission-filtered by the API. Allows 1-digit queries like "5" or "#5".
  useEffect(() => {
    const trimmed = q.trim();
    const numericSingle = /^#?\d+$/.test(trimmed);
    if (!open || !trimmed || (!numericSingle && trimmed.length < 2)) {
      setRecords([]);
      setRecordsLoading(false);
      return;
    }
    let cancelled = false;
    setRecordsLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await api.get<{ results: SearchResult[] }>(`/api/search?q=${encodeURIComponent(trimmed)}`);
        if (!cancelled) setRecords(r.results);
      } catch {
        if (!cancelled) setRecords([]);
      } finally {
        if (!cancelled) setRecordsLoading(false);
      }
    }, 180);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [q, open]);

  const close = useCallback(() => setOpen(false), []);

  const go = useCallback(
    (href: string) => {
      setOpen(false);
      // Like the QuickBooks keys: a form left open behind the bar asks before it is discarded.
      navigateGuarded(href, (h) => router.push(h));
    },
    [router],
  );

  /** Jump to a specific record or register while preserving `?back=` back to the current view. */
  const goRecord = useCallback(
    (href: string) => {
      const current = typeof window !== 'undefined' ? `${window.location.pathname}${window.location.search}` : '';
      const currentPath = typeof window !== 'undefined' ? window.location.pathname : '';
      const targetPath = basePath(href);
      const dest = current && targetPath !== currentPath ? withBackHref(href, current) : href;
      go(dest);
    },
    [go],
  );

  /** A page this window does not show: an "Agent requests" with no agent, or a page in hiddenPaths. */
  const isHidden = useCallback(
    (href: string) => {
      const base = basePath(href);
      return hiddenPaths?.has(base) === true || (!hasAgents && AGENT_ONLY_PATHS.has(base));
    },
    [hiddenPaths, hasAgents],
  );

  /** Open a page's NEW form with values filled in (sessionStorage handoff, lib/commands/prefill.ts). */
  const openPrefilled = useCallback(
    (href: string, prefill: FormPrefill, notes: string[] = []) => {
      if (isHidden(href)) {
        setPanel({ tone: 'warn', ...hiddenPageNotice(href) });
        setPanelRows([]);
        return;
      }
      setOpen(false);
      // Like the QuickBooks keys: a form typed on the page (or open behind the bar) asks before
      // it is left; the prefilled form is handed over and opened only once leaving is decided.
      navigateGuarded(href, (h) => router.push(h), window, {
        go: (h) => {
          let ok = false;
          try {
            ok = stashPrefill(window.sessionStorage, prefill);
          } catch {
            ok = false;
          }
          router.push(h);
          // A page that is already open picks the prefill up from this event; a page that is
          // about to open reads it on mount.
          setTimeout(() => window.dispatchEvent(new Event(PREFILL_EVENT)), 0);
          if (!ok) toast('Could not pass the details to the form — fill it in by hand.', 'danger');
          for (const n of notes) toast(n, 'info');
        },
      });
    },
    [isHidden, router],
  );

  // ---- running a plain-English command ----
  async function runCommand(body: { text?: string; intent?: CommandIntent; hints?: ResolveHints; allowAi?: boolean }) {
    setBusy(true);
    setPanel(null);
    setPanelRows(null);
    try {
      const r = await api.post<CommandResult>('/api/command-bar', body);
      showResult(r);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Something went wrong running that command.';
      setPanel({ tone: 'warn', heading: 'That did not work', body: msg });
      setPanelRows([backRow()]);
    } finally {
      setBusy(false);
      setActive(0);
    }
  }

  function backRow(): Row {
    return {
      id: 'back',
      group: 'Next',
      label: 'Back to search',
      run: () => {
        reset();
        inputRef.current?.focus();
      },
    };
  }

  function showResult(r: CommandResult) {
    const via = r.source === 'ai' ? ` (understood with your ${r.ai?.locality === 'cloud' ? 'cloud' : 'local'} AI model)` : '';
    switch (r.type) {
      case 'prefill':
        openPrefilled(r.href, r.prefill, r.notes);
        toast(r.summary + via, 'info');
        return;
      case 'navigate':
        if (isHidden(r.href)) {
          setPanel({ tone: 'warn', ...hiddenPageNotice(r.href) });
          setPanelRows([backRow()]);
          return;
        }
        go(r.href);
        if (r.summary) toast(r.summary + via, 'info');
        for (const n of r.notes ?? []) toast(n, 'info');
        return;
      case 'answer': {
        setPanel({
          tone: 'answer',
          heading: r.title,
          amount: r.amount,
          body: r.answer + via,
          breakdown: r.breakdown,
          notes: r.notes,
        });
        const rows: Row[] = [];
        if (r.href && canOpenHref(r.href, perms)) {
          const href = r.href;
          rows.push({ id: 'answer-link', group: 'Next', label: r.linkLabel, description: 'Opens the report with these dates', run: () => go(href) });
        }
        rows.push(backRow());
        setPanelRows(rows);
        return;
      }
      case 'choose':
        setPanel({ tone: 'question', heading: r.question });
        setPanelRows([
          ...r.options.map((o, i) => ({
            id: `choice-${i}`,
            group: 'Choose one',
            label: o.label,
            description: o.description,
            run: () => void runCommand({ intent: o.intent, hints: o.hints }),
          })),
          backRow(),
        ]);
        return;
      case 'denied':
        setPanel({ tone: 'warn', heading: 'Not allowed', body: r.message });
        setPanelRows([backRow()]);
        return;
      case 'unknown':
        setPanel({
          tone: 'info',
          heading: r.message,
          notes: r.aiAvailable === false ? ['Tip: an AI model can also interpret free-form requests — set one up in AI & Automation (optional).'] : undefined,
        });
        setPanelRows([
          ...r.examples.map((ex, i) => ({
            id: `example-${i}`,
            group: 'Try',
            label: ex,
            run: () => {
              reset();
              setQ(ex);
              inputRef.current?.focus();
            },
          })),
          backRow(),
        ]);
        return;
    }
  }

  /**
   * "Go to agent requests" (or any words that page answers to): its address when the words name a
   * page shown only while the company has an agent, else null. Such a command is settled here,
   * from the window's own count poll, so it agrees with the menu (see the header).
   */
  function agentOnlyTarget(intent: CommandIntent | null): string | null {
    if (!intent || intent.kind !== 'navigate') return null;
    const [page] = searchPages(intent.target, { permissions: perms, hasAgents: true, limit: 1, strict: true });
    return page && AGENT_ONLY_PATHS.has(basePath(page.href)) ? page.href : null;
  }

  /** Reports named by `text` that this person may open (the Report Center's own rules). */
  function findReports(text: string, limit = 5): ReportSearchResult[] {
    return searchReports(text, {
      cards: REPORT_CARDS,
      canOpen: (href) => canOpenHref(href, perms) && !isHidden(href),
      canView: (e) => canUseActivity(perms as Partial<Record<string, readonly string[]>>, reportActivity(e), 'view'),
      off: (e) => reportFeatureOff(e, prefs.company),
      limit,
    });
  }

  /**
   * "Go to trial balance": the report when the words are a report's whole name, opened here
   * without a round trip. The server's "go to …" (lib/services/commandBar.ts executeNavigate)
   * searches the reports by name the same way, for "Ask: …" and AI answers.
   */
  function reportTarget(intent: CommandIntent | null): string | null {
    if (!intent || intent.kind !== 'navigate') return null;
    const [report] = findReports(intent.target, 1);
    return report?.exact ? report.href : null;
  }

  /** Open a page shown only with an agent, or say why it is not on and where to turn it on. */
  function openAgentOnly(href: string) {
    if (!isHidden(href)) {
      go(href);
      return;
    }
    setPanel({ tone: 'warn', ...hiddenPageNotice(href) });
    setPanelRows([backRow()]);
    setActive(0);
  }

  // ---- search rows (live, as you type) ----
  const parsed = useMemo(() => (q.trim() ? parseCommand(q, new Date()) : null), [q]);

  const searchRows: Row[] = (() => {
    const rows: Row[] = [];
    const text = q.trim();
    const seen = new Set<string>();
    const add = (r: Row, key: string) => {
      if (seen.has(key)) return;
      seen.add(key);
      rows.push(r);
    };
    if (parsed) {
      const agentPage = agentOnlyTarget(parsed);
      const reportPage = agentPage ? null : reportTarget(parsed);
      add(
        {
          id: 'command',
          group: 'Do it',
          label: describeIntent(parsed),
          description: 'Press Enter — nothing is saved until you confirm it',
          badge: 'Enter',
          run: agentPage
            ? () => openAgentOnly(agentPage)
            : reportPage
              ? () => go(reportPage)
              : () => void runCommand({ text }),
        },
        'command',
      );
    }
    const allowedHref = (href: string) => canOpenHref(href, perms) && !isHidden(href);
    // When opened empty, surface Open Windows and Favorites first for effortless jumping.
    if (!text) {
      const otherWindows = openWindows.filter((w) => w.path !== pathname).slice(-5).reverse();
      for (const w of otherWindows) {
        if (!allowedHref(w.href)) continue;
        add(
          { id: `win-${w.path}`, group: 'Open Windows', label: w.label, description: w.path, badge: 'Window', run: () => go(w.href) },
          `win:${w.path}`,
        );
      }
      for (const fav of prefs.my.favorites.slice(0, 6)) {
        if (!allowedHref(fav)) continue;
        add(
          { id: `fav-${fav}`, group: 'Favorites', label: windowLabelFor(fav) ?? fav, badge: 'Favorite', run: () => go(fav) },
          `fav:${fav}`,
        );
      }
    }
    const reports = text ? findReports(text) : [];
    const addReport = (r: ReportSearchResult) =>
      add({ id: `report-${r.href}`, group: 'Reports', label: r.label, description: r.description, run: () => go(r.href) }, basePath(r.href));
    // A report named in full ("trial balance") is what was asked for: the reports come right
    // after the command (exact first; results are best first), so Enter opens it. Otherwise they
    // follow the pages. The group stays in one piece so the arrow keys move down the list as it
    // is drawn.
    const reportsFirst = reports.some((r) => r.exact);
    if (reportsFirst) reports.forEach(addReport);
    if (text) {
      for (const i of matchIntents(text)) {
        if (!allowedHref(i.href)) continue;
        add({ id: `sug-${i.href}`, group: 'Suggested', label: i.label, description: i.description, run: () => go(i.href) }, basePath(i.href));
      }
    }
    for (const a of filterActions(text, perms, hiddenPaths, text ? 5 : 8)) {
      const run = a.prefillKind ? () => openPrefilled(a.href, { kind: a.prefillKind!, lines: [] }) : () => go(a.href);
      add({ id: `act-${a.key}`, group: 'Actions', label: a.label, description: a.description, run }, `act:${a.key}`);
    }
    if (text) {
      for (const p of searchPages(text, { permissions: perms, hiddenPaths, hasAgents, limit: 6 })) {
        add({ id: `page-${p.href}`, group: 'Pages', label: p.label, description: p.description, run: () => go(p.href) }, basePath(p.href));
      }
      if (!reportsFirst) reports.forEach(addReport);
      const canRegisters = allowedHref('/registers');
      records.forEach((r, i) => {
        if (r.type === 'Account' && r.registerHref && canRegisters) {
          add(
            {
              id: `rec-reg-${i}`,
              group: 'Records',
              label: `${r.label} — Open Register`,
              description: r.description ? `${r.description} · Account register` : 'Open account register',
              badge: 'Register',
              run: () => goRecord(r.registerHref!),
            },
            `rec:reg:${r.registerHref}`,
          );
        }
        add(
          { id: `rec-${i}`, group: 'Records', label: r.label, description: r.description, badge: r.type, run: () => goRecord(r.href) },
          `rec:${r.type}:${r.href}:${r.label}`,
        );
      });
      if (allowedHref('/find')) {
        const amt = parseClientAmount(text);
        const isNum = /^#?\d[\d-]*$/.test(text);
        const findParams = new URLSearchParams();
        if (amt !== null) {
          findParams.set('amountMin', amt);
          findParams.set('amountMax', amt);
        } else if (isNum) {
          findParams.set('number', text.replace(/^#/, ''));
        } else {
          findParams.set('memo', text);
        }
        add(
          {
            id: 'find-all',
            group: 'Search',
            label: `Search all transactions in Find for “${text}”`,
            description: amt !== null ? `Filter Find Transactions by amount $${amt}` : isNum ? 'Filter Find Transactions by reference/doc #' : 'Filter Find Transactions by memo/text',
            badge: 'Find',
            run: () => go(`/find?${findParams.toString()}`),
          },
          'find-all',
        );
      }
      if (!parsed) {
        add(
          {
            id: 'ask',
            group: 'Ask',
            label: `Ask: “${text}”`,
            description: 'Work it out in plain English (uses your AI model if one is set up)',
            run: () => void runCommand({ text, allowAi: true }),
          },
          'ask',
        );
      }
    }
    return rows;
  })();

  const rows = panelRows ?? searchRows;
  useEffect(() => {
    if (active > rows.length - 1) setActive(Math.max(0, rows.length - 1));
  }, [rows.length, active]);

  // Keep the keyboard-selected row visible inside the scrollable results pane.
  useEffect(() => {
    if (!open) return;
    resultsRef.current?.querySelector<HTMLElement>(`#cb-opt-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [active, open, rows.length]);

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (rows.length ? (a + 1) % rows.length : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (rows.length ? (a - 1 + rows.length) % rows.length : 0));
    } else if (e.key === 'Home' && panelRows) {
      e.preventDefault();
      setActive(0);
    } else if (e.key === 'End' && panelRows) {
      e.preventDefault();
      setActive(rows.length - 1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (busy) return;
      rows[active]?.run();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      // Two-step Escape: step back from an answer/choices panel to the search input first.
      if (panel) {
        reset();
        inputRef.current?.focus();
      } else {
        close();
      }
    } else if (e.key === 'Tab') {
      // Keep focus inside the dialog: the input is the only tab stop (rows use activedescendant).
      e.preventDefault();
    }
  }

  if (!open) return null;

  const groups: { name: string; rows: { row: Row; index: number }[] }[] = [];
  rows.forEach((row, index) => {
    const g = groups.find((x) => x.name === row.group);
    if (g) g.rows.push({ row, index });
    else groups.push({ name: row.group, rows: [{ row, index }] });
  });
  const activeId = rows[active] ? `cb-opt-${active}` : undefined;

  return (
    <div className="fixed inset-x-0 bottom-0 top-[var(--titlebar-h)] z-[200] flex items-start justify-center pt-[10vh] p-4">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-sm" onClick={close} aria-hidden="true" />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="cb-title"
        aria-describedby="cb-help"
        // The command bar is the shell's, not the page's: leaving from it asks about the field the
        // cursor was in before it opened (components/LeaveGuard.tsx).
        data-shell-chrome=""
        className="relative z-10 w-full max-w-2xl rounded-2xl bg-white shadow-2xl border border-slate-100 overflow-hidden"
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (panel) {
              reset();
              inputRef.current?.focus();
            } else {
              close();
            }
          }
        }}
      >
        <h2 id="cb-title" className="sr-only">
          Command bar
        </h2>
        <div className="flex items-center gap-3 px-5 border-b border-slate-100">
          <Search className="h-5 w-5 text-navy/40 shrink-0" aria-hidden="true" />
          <input
            ref={inputRef}
            role="combobox"
            aria-label="Search, go to a page, or type a command in plain English"
            aria-autocomplete="list"
            aria-expanded={rows.length > 0}
            aria-controls="cb-results"
            aria-activedescendant={activeId}
            aria-busy={busy || recordsLoading}
            value={q}
            onChange={(e) => {
              setQ(e.target.value);
              setActive(0);
              if (panel) reset();
            }}
            onKeyDown={onKeyDown}
            placeholder="Search reports, registers, #1042, $250, payees, or type a command…"
            className="w-full py-4 text-navy outline-none text-base bg-transparent"
            autoComplete="off"
            spellCheck={false}
          />
          {(busy || recordsLoading) && (
            <span className="shrink-0 text-xs text-navy/50" role="status">
              {busy ? 'Working…' : 'Searching…'}
            </span>
          )}
        </div>

        {panel && (
          <div
            role="status"
            aria-live="polite"
            className={`px-5 py-4 border-b border-slate-100 ${
              panel.tone === 'warn' ? 'bg-amber-50' : panel.tone === 'answer' ? 'bg-electric/5' : 'bg-slate-50'
            }`}
          >
            <div className="text-sm font-semibold text-navy">{panel.heading}</div>
            {panel.amount !== undefined && (
              <div className="mt-1 text-3xl font-bold tracking-tight text-navy">{fmtMoney(panel.amount)}</div>
            )}
            {panel.body && <p className="mt-1 text-sm text-navy/70">{panel.body}</p>}
            {panel.breakdown && panel.breakdown.length > 1 && (
              <table className="mt-3 w-full text-sm">
                <caption className="sr-only">Breakdown by account</caption>
                <tbody>
                  {panel.breakdown.map((b) => (
                    <tr key={b.label} className="border-t border-slate-100">
                      <th scope="row" className="py-1 text-left font-normal text-navy/70">
                        {b.label}
                      </th>
                      <td className="py-1 text-right tabular-nums text-navy">{fmtMoney(b.amount)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {panel.notes?.map((n) => (
              <p key={n} className="mt-2 text-xs text-navy/50">
                {n}
              </p>
            ))}
          </div>
        )}

        <div ref={resultsRef} id="cb-results" role="listbox" aria-label="Results" className="max-h-[50vh] overflow-y-auto py-2">
          {rows.length === 0 && !panel && (
            <div className="px-5 py-6 text-center text-navy/50 text-sm">
              {q ? 'No matches.' : 'Type to search pages, records and actions — or tell it what to do.'}
            </div>
          )}
          {groups.map((g) => (
            <div key={g.name} role="group" aria-labelledby={`cb-g-${g.name.replace(/\W+/g, '-')}`}>
              <div
                id={`cb-g-${g.name.replace(/\W+/g, '-')}`}
                role="presentation"
                className="px-5 pt-2 pb-1 text-[11px] font-bold uppercase tracking-wider text-navy/40"
              >
                {g.name}
              </div>
              {g.rows.map(({ row, index }) => (
                <div
                  key={row.id}
                  id={`cb-opt-${index}`}
                  role="option"
                  aria-selected={index === active}
                  onMouseEnter={() => setActive(index)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => !busy && row.run()}
                  className={`mx-2 px-3 py-2 rounded-lg cursor-pointer flex items-center justify-between gap-3 ${
                    index === active ? 'bg-electric/10' : ''
                  }`}
                >
                  <span className="min-w-0 flex items-start gap-2">
                    {row.group === 'Ask' && <Sparkles className="h-4 w-4 mt-0.5 text-electric shrink-0" aria-hidden="true" />}
                    <span className="min-w-0">
                      <span className="block text-navy truncate">{row.label}</span>
                      {row.description && <span className="block text-xs text-navy/50">{row.description}</span>}
                    </span>
                  </span>
                  {index === active ? (
                    <CornerDownLeft className="h-4 w-4 shrink-0 text-navy/40" aria-hidden="true" />
                  ) : (
                    row.badge && <span className="shrink-0 text-[11px] font-semibold text-navy/40 uppercase tracking-wide">{row.badge}</span>
                  )}
                </div>
              ))}
            </div>
          ))}
        </div>
        <div id="cb-help" className="px-5 py-2 border-t border-slate-100 text-xs text-navy/50 flex flex-wrap gap-x-4 gap-y-1">
          <span>↑↓ move</span>
          <span>Enter run</span>
          <span>Esc close</span>
          <span className="ml-auto">Forms open filled in — nothing is saved until you click Save</span>
        </div>
      </div>
    </div>
  );
}

/** Header / sidebar button that opens the command bar (same as Ctrl+K / ⌘K). */
export function CommandBarButton({ className = '' }: { className?: string }) {
  const [isMac, setIsMac] = useState(false);
  useEffect(() => {
    setIsMac(typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent));
  }, []);
  const hint = isMac ? '⌘K' : 'Ctrl K';
  return (
    <button
      type="button"
      onClick={() => openCommandBar()}
      aria-keyshortcuts="Control+K Meta+K"
      title={`Search reports, registers, transactions, or type a command (${hint})`}
      className={`flex h-8 items-center gap-2 rounded-full bg-white border border-slate-200 px-3 text-[13px] text-navy/60 shadow-sm hover:border-electric/50 hover:text-electric transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/50 ${className}`}
    >
      <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
      <span className="hidden sm:inline truncate">Search or type a command</span>
      <kbd className="hidden md:inline shrink-0 rounded border border-slate-200 bg-slate-50 px-1.5 text-[10px] font-semibold text-navy/50">{hint}</kbd>
    </button>
  );
}
