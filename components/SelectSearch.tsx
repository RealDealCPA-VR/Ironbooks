'use client';
/**
 * SelectSearch: type to find an entry in any long drop-down list, app-wide (mounted once in
 * AppShell). Customers, vendors, items, accounts, employees, the account lists of the General
 * Ledger and chart imports, report filters: every native <select> with 8 or more entries.
 *
 * Clicking such a list, or typing a letter (also Space, F4 or Alt+Down) while it has the focus,
 * opens a search box under it instead of the native list. Typing filters (several words: all of
 * them, in any order); Down / Up / PageDown / PageUp move; Enter or a click chooses; Tab chooses
 * and moves on; Esc closes and leaves the list as it was. Short lists stay native.
 *
 * The native <select> stays the field: choosing sets its value and fires its change event
 * (lib/selectSearch.ts chooseSelectValue), so pages, saving and keyboard order are unchanged. A
 * list opts out with data-no-search (on the <select> or an element around it).
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { Check, Search } from 'lucide-react';
import { chooseSelectValue, openingKey, searchEntries, selectEntries, wantsSearch, type SelectEntry } from '@/lib/selectSearch';

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/** Move the focus on from `from` as Tab would (the page's own Tab handling first). */
function tabFrom(from: HTMLElement, back: boolean) {
  const ev = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: back, bubbles: true, cancelable: true });
  from.dispatchEvent(ev);
  if (ev.defaultPrevented) return; // KeyboardBase (QuickBooks' Tab order) or a dialog moved it
  const scope: ParentNode = from.closest('[role="dialog"]') ?? document;
  const all = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
    (el) => el.tabIndex >= 0 && el.getClientRects().length > 0,
  );
  const i = all.indexOf(from);
  const to = all[i + (back ? -1 : 1)];
  to?.focus();
}

interface OpenState {
  select: HTMLSelectElement;
  entries: SelectEntry[];
}

export default function SelectSearch() {
  const [open, setOpen] = React.useState<OpenState | null>(null);
  const [query, setQuery] = React.useState('');
  const [hi, setHi] = React.useState(0);
  const [pos, setPos] = React.useState<{ left: number; top?: number; bottom?: number; width: number; maxHeight: number } | null>(null);
  const boxRef = React.useRef<HTMLDivElement>(null);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const listRef = React.useRef<HTMLUListElement>(null);
  const openRef = React.useRef<OpenState | null>(null);
  openRef.current = open;

  const results = React.useMemo(() => (open ? searchEntries(open.entries, query) : []), [open, query]);

  const place = React.useCallback((select: HTMLSelectElement) => {
    const r = select.getBoundingClientRect();
    const width = Math.min(Math.max(r.width, 300), 520, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    if (below >= 240 || below >= above) setPos({ left, top: r.bottom + 4, width, maxHeight: Math.min(380, below) });
    else setPos({ left, bottom: window.innerHeight - r.top + 4, width, maxHeight: Math.min(380, above) });
  }, []);

  const show = React.useCallback(
    (select: HTMLSelectElement, seed: string) => {
      const entries = selectEntries(select);
      setOpen({ select, entries });
      setQuery(seed);
      const current = entries.findIndex((e) => e.value === select.value);
      setHi(seed ? 0 : Math.max(0, current));
      place(select);
    },
    [place],
  );

  const close = React.useCallback((refocus: boolean) => {
    const cur = openRef.current;
    setOpen(null);
    setQuery('');
    if (refocus && cur?.select.isConnected) cur.select.focus();
  }, []);

  const choose = React.useCallback(
    (entry: SelectEntry | undefined) => {
      const cur = openRef.current;
      close(true);
      if (cur && entry) chooseSelectValue(cur.select, entry.value);
    },
    [close],
  );

  // Open on a click or a typed key on a long list (capture phase: before the native list opens).
  React.useEffect(() => {
    function onMouseDown(e: MouseEvent) {
      const cur = openRef.current;
      if (cur && boxRef.current?.contains(e.target as Node)) return;
      if (e.button === 0 && wantsSearch(e.target)) {
        e.preventDefault(); // no native list
        const select = e.target;
        if (cur?.select === select) {
          close(true);
          return;
        }
        select.focus();
        show(select, '');
        return;
      }
      if (cur) close(false);
    }
    function onKeyDown(e: KeyboardEvent) {
      if (openRef.current || e.defaultPrevented || e.isComposing) return;
      if (!wantsSearch(e.target)) return;
      const { open: opens, seed } = openingKey(e);
      if (!opens) return;
      e.preventDefault();
      e.stopPropagation();
      show(e.target, seed);
    }
    document.addEventListener('mousedown', onMouseDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('mousedown', onMouseDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [show, close]);

  // While open: follow the list when the page or a dialog scrolls or the window resizes (focusing
  // a list low in a long form scrolls the form), and close once the list is out of sight.
  React.useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    const onScroll = (e: Event) => {
      if (boxRef.current && e.target instanceof Node && boxRef.current.contains(e.target)) return;
      const r = open.select.getBoundingClientRect();
      if (!open.select.isConnected || r.bottom < 0 || r.top > window.innerHeight) close(false);
      else place(open.select);
    };
    const onResize = () => place(open.select);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, close, place]);

  // Keep the highlighted entry in view.
  React.useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${hi}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [hi, results]);

  if (!open || !pos || typeof document === 'undefined') return null;

  const label = open.select.getAttribute('aria-label') || open.select.labels?.[0]?.textContent?.trim() || 'the list';
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const n = results.length;
    const page = 8;
    let handled = true;
    switch (e.key) {
      case 'ArrowDown':
        setHi((h) => (n ? (h + 1) % n : 0));
        break;
      case 'ArrowUp':
        setHi((h) => (n ? (h - 1 + n) % n : 0));
        break;
      case 'PageDown':
        setHi((h) => Math.min(n - 1, h + page));
        break;
      case 'PageUp':
        setHi((h) => Math.max(0, h - page));
        break;
      case 'Enter':
        choose(results[hi]);
        break;
      case 'Escape':
        close(true);
        break;
      case 'Tab': {
        const select = open.select;
        if (query.trim() || results[hi]?.value !== select.value) choose(results[hi]);
        else close(true);
        tabFrom(select, e.shiftKey);
        break;
      }
      default:
        handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation(); // not Enter-to-save, not the dialog's Esc
    }
  };

  let lastGroup: string | null = null;
  return createPortal(
    <div
      ref={boxRef}
      data-select-search=""
      className="fixed z-[200] flex flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl"
      style={{ left: pos.left, top: pos.top, bottom: pos.bottom, width: pos.width, maxHeight: pos.maxHeight }}
    >
      <div className="flex items-center gap-2 border-b border-slate-100 px-3 py-2">
        <Search className="h-4 w-4 shrink-0 text-navy/40" aria-hidden="true" />
        <input
          ref={inputRef}
          role="combobox"
          aria-expanded="true"
          aria-controls="select-search-list"
          aria-activedescendant={results[hi] ? `select-search-${hi}` : undefined}
          aria-label={`Search ${label}`}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setHi(0);
          }}
          onKeyDown={onKeyDown}
          placeholder={`Type to search ${open.entries.length} entries…`}
          className="w-full rounded bg-transparent px-1 text-sm text-navy outline-none placeholder:text-navy/40 focus-visible:ring-2 focus-visible:ring-electric/40"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      <ul ref={listRef} id="select-search-list" role="listbox" aria-label={label} className="min-h-0 flex-1 overflow-y-auto py-1">
        {results.length === 0 && <li className="px-3 py-2 text-sm text-navy/50">Nothing matches “{query}”.</li>}
        {results.map((r, i) => {
          const heading = !query.trim() && r.group && r.group !== lastGroup ? r.group : null;
          lastGroup = r.group;
          const selected = r.value === open.select.value;
          return (
            <React.Fragment key={`${r.value}-${i}`}>
              {heading && (
                <li role="presentation" className="px-3 pb-0.5 pt-2 text-[11px] font-semibold text-navy/40">
                  {heading}
                </li>
              )}
              <li
                id={`select-search-${i}`}
                data-index={i}
                role="option"
                aria-selected={i === hi}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(r)}
                onMouseMove={() => setHi(i)}
                className={`flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm ${
                  i === hi ? 'bg-electric/10 text-navy' : 'text-navy/85'
                }`}
              >
                <Check className={`h-3.5 w-3.5 shrink-0 ${selected ? 'text-electric' : 'invisible'}`} aria-hidden="true" />
                <span data-entry-label="" className="truncate">{r.label || ' '}</span>
                {query.trim() && r.group && <span className="ml-auto shrink-0 pl-2 text-xs text-navy/40">{r.group}</span>}
              </li>
            </React.Fragment>
          );
        })}
      </ul>
    </div>,
    document.body,
  );
}
