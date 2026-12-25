'use client';
/**
 * Typeahead: a free-text field with a find-as-you-type pick list, fully keyboard and mouse operable
 * (ARIA 1.2 combobox pattern):
 *
 *   click / chevron opens the full scrollable list without needing to know a shortcut
 *   typing          filters the list (multi-word matching in lib/typeahead.ts) and opens it
 *   Alt+Down, Ctrl+L opens the list without typing (QB Ctrl+L)
 *   Down / Up       move through the open list (Home / End jump, auto-scrolls into view)
 *   Enter / Tab     take the highlighted entry (Tab then moves on as usual)
 *   Esc             closes the list (and only the list — not the dialog or form around it)
 *
 * While the list is closed, Down / Up / Enter are left alone so line grids keep moving between
 * lines. With `allowFreeText` (a payee that may be one-time) nothing is highlighted while typing
 * unless an entry matches exactly, so Enter keeps the typed text; Down picks the first entry.
 * The list is portaled to document.body with viewport bottom-flip & horizontal clamping so it is
 * never clipped by scrolling tables or modal dialogs.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Plus } from 'lucide-react';
import { Input } from '@/components/ui';
import { isOpenListKey } from '@/lib/shortcuts';
import {
  type TypeaheadOption,
  comboboxAria,
  countTypeaheadMatches,
  filterTypeahead,
  initialHighlight,
  moveHighlight,
} from '@/lib/typeahead';
import { cn } from '@/lib/utils';

export interface TypeaheadFooterAction {
  label: string;
  onSelect: () => void;
}

export interface TypeaheadProps
  extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onSelect' | 'type'> {
  value: string;
  onChange: (value: string) => void;
  options: TypeaheadOption[];
  /** Called after an option is chosen from the list. */
  onPick?: (option: TypeaheadOption) => void;
  maxResults?: number;
  /**
   * The typed text is a valid answer on its own (e.g. a one-time payee): don't pre-highlight a
   * longer suggestion, so Enter / Tab keep what was typed.
   */
  allowFreeText?: boolean;
  /** Optional selected id/value for showing a checkmark in the browse list. */
  selectedId?: string;
  /** Optional footer action inside the open listbox (e.g. "+ Add \"Acme\"…"). */
  footerAction?: TypeaheadFooterAction | null;
}

interface ListPos {
  left: number;
  top?: number;
  bottom?: number;
  width: number;
  maxHeight: number;
}

export const Typeahead = React.forwardRef<HTMLInputElement, TypeaheadProps>(function Typeahead(
  {
    value,
    onChange,
    options,
    onPick,
    maxResults = 50,
    allowFreeText = false,
    selectedId,
    footerAction,
    onKeyDown,
    onBlur,
    onFocus,
    onClick,
    className,
    disabled,
    readOnly,
    ...rest
  },
  ref,
) {
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const listRef = React.useRef<HTMLUListElement | null>(null);
  React.useImperativeHandle(ref, () => inputRef.current as HTMLInputElement);
  const listId = React.useId();
  const [open, setOpen] = React.useState(false);
  // True when opened via click / chevron / Alt+Down before the user types: shows all choices
  // instead of filtering down to just the currently selected label.
  const [browseAll, setBrowseAll] = React.useState(false);
  const [active, setActive] = React.useState(-1);
  const [pos, setPos] = React.useState<ListPos | null>(null);
  // Track mouse focus so clicking a filled picker selects all text without mouseup immediately
  // collapsing the selection.
  const selectOnMouseUp = React.useRef(false);

  const effectiveQuery = browseAll ? '' : value;
  const results = React.useMemo(
    () => (open ? filterTypeahead(options, effectiveQuery, maxResults) : []),
    [open, options, effectiveQuery, maxResults],
  );
  const totalMatches = React.useMemo(
    () => (open ? countTypeaheadMatches(options, effectiveQuery) : 0),
    [open, options, effectiveQuery],
  );
  const hasFooter = Boolean(footerAction);
  const expanded = open && (results.length > 0 || hasFooter);

  const place = React.useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const width = Math.min(Math.max(r.width, 260), 480, window.innerWidth - 16);
    const left = Math.max(8, Math.min(r.left, window.innerWidth - width - 8));
    const below = window.innerHeight - r.bottom - 12;
    const above = r.top - 12;
    if (below >= 220 || below >= above) {
      setPos({ left, top: r.bottom + 3, width, maxHeight: Math.min(320, Math.max(120, below)) });
    } else {
      setPos({ left, bottom: window.innerHeight - r.top + 3, width, maxHeight: Math.min(320, Math.max(120, above)) });
    }
  }, []);

  React.useEffect(() => {
    if (!expanded) return;
    place();
    const onScroll = (e: Event) => {
      if (listRef.current && e.target instanceof Node && listRef.current.contains(e.target)) return;
      place();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', place);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', place);
    };
  }, [expanded, place]);

  // Keep the highlighted option scrolled into view on keyboard navigation.
  React.useEffect(() => {
    if (!expanded || active < 0) return;
    listRef.current?.querySelector<HTMLElement>(`[data-opt-idx="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [expanded, active, results]);

  function choose(o: TypeaheadOption) {
    onChange(o.value);
    onPick?.(o);
    setOpen(false);
    setBrowseAll(false);
    setActive(-1);
  }

  function openBrowse(highlightCurrent: boolean) {
    if (disabled || readOnly) return;
    setBrowseAll(true);
    setOpen(true);
    if (highlightCurrent && options.length > 0) {
      const idx = selectedId ? options.findIndex((o) => o.id === selectedId) : -1;
      setActive(idx >= 0 && idx < maxResults ? idx : 0);
    } else {
      setActive(-1);
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    onKeyDown?.(e);
    if (e.defaultPrevented) return;
    if (!expanded) {
      if (isOpenListKey(e)) {
        e.preventDefault();
        openBrowse(true);
      }
      return;
    }
    if (isOpenListKey(e)) {
      e.preventDefault(); // already open: keep Ctrl+L away from the global handlers
      return;
    }
    switch (e.key) {
      case 'ArrowDown':
      case 'ArrowUp':
      case 'Home':
      case 'End':
        if (results.length === 0) return;
        e.preventDefault();
        setActive((i) => moveHighlight(i, results.length, e.key as 'ArrowDown' | 'ArrowUp' | 'Home' | 'End'));
        return;
      case 'Enter':
        // An open list owns Enter: it takes the highlighted entry, or triggers footerAction when no
        // matches exist, or just closes (keeping the typed text).
        e.preventDefault();
        if (active >= 0 && results[active]) choose(results[active]);
        else if (results.length === 0 && footerAction) {
          setOpen(false);
          setBrowseAll(false);
          setActive(-1);
          footerAction.onSelect();
        } else {
          setOpen(false);
          setBrowseAll(false);
        }
        return;
      case 'Tab':
        if (active >= 0 && results[active]) choose(results[active]);
        else {
          setOpen(false);
          setBrowseAll(false);
        }
        return;
      case 'Escape':
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setBrowseAll(false);
        setActive(-1);
        return;
    }
  }

  const optionId = (i: number) => `${listId}-opt-${i}`;

  return (
    <div className="relative w-full">
      <Input
        {...rest}
        ref={inputRef}
        type="text"
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        disabled={disabled}
        readOnly={readOnly}
        {...comboboxAria(expanded, listId, active >= 0 && results[active] ? optionId(active) : null)}
        className={cn('pr-7', className)}
        value={value}
        onChange={(e) => {
          const text = e.target.value;
          onChange(text);
          setBrowseAll(false);
          setOpen(true);
          setActive(initialHighlight(filterTypeahead(options, text, maxResults), text, allowFreeText));
        }}
        onFocus={(e) => {
          if (e.currentTarget.value && !readOnly && !disabled) {
            e.currentTarget.select();
            selectOnMouseUp.current = true;
          }
          onFocus?.(e);
        }}
        onMouseUp={(e) => {
          if (selectOnMouseUp.current) {
            selectOnMouseUp.current = false;
            if (e.currentTarget.selectionStart === e.currentTarget.selectionEnd && e.currentTarget.value) {
              e.currentTarget.select();
            }
          }
        }}
        onClick={(e) => {
          onClick?.(e);
          if (!e.defaultPrevented && !open && !disabled && !readOnly) {
            openBrowse(false);
          }
        }}
        onBlur={(e) => {
          selectOnMouseUp.current = false;
          setOpen(false);
          setBrowseAll(false);
          setActive(-1);
          onBlur?.(e);
        }}
        onKeyDown={handleKeyDown}
      />
      <button
        type="button"
        tabIndex={-1}
        disabled={disabled || readOnly}
        aria-label="Toggle options"
        onMouseDown={(e) => {
          e.preventDefault();
          if (disabled || readOnly) return;
          if (open) {
            setOpen(false);
            setBrowseAll(false);
            setActive(-1);
          } else {
            inputRef.current?.focus();
            openBrowse(false);
          }
        }}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 flex h-6 w-6 items-center justify-center rounded text-navy/40 hover:text-navy/70 disabled:pointer-events-none disabled:opacity-40"
      >
        <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', expanded && 'rotate-180')} aria-hidden="true" />
      </button>
      {expanded &&
        pos &&
        typeof document !== 'undefined' &&
        createPortal(
          <ul
            ref={listRef}
            id={listId}
            role="listbox"
            className="fixed z-[200] overflow-y-auto rounded-xl border border-slate-200 bg-white py-1 shadow-2xl"
            style={{
              left: pos.left,
              top: pos.top,
              bottom: pos.bottom,
              width: pos.width,
              maxHeight: pos.maxHeight,
            }}
          >
            {results.map((o, i) => {
              const isSelected = Boolean(selectedId && o.id === selectedId);
              return (
                <li
                  key={`${o.id ?? o.value}-${i}`}
                  id={optionId(i)}
                  data-opt-idx={i}
                  role="option"
                  aria-selected={i === active}
                  className={cn(
                    'flex cursor-pointer items-center justify-between gap-2 px-3 py-1.5 text-sm',
                    i === active ? 'bg-electric/10 text-navy' : 'text-navy/85 hover:bg-slate-50',
                  )}
                  onMouseDown={(e) => {
                    e.preventDefault(); // keep focus in the field
                    choose(o);
                  }}
                  onMouseEnter={() => setActive(i)}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {selectedId !== undefined && (
                      <Check
                        className={cn('h-3.5 w-3.5 shrink-0', isSelected ? 'text-electric' : 'invisible')}
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{o.label ?? o.value}</span>
                  </span>
                  {o.hint && <span className="shrink-0 text-xs text-navy/40">{o.hint}</span>}
                </li>
              );
            })}
            {totalMatches > results.length && (
              <li
                role="presentation"
                className="border-t border-slate-100 px-3 py-1.5 text-xs text-navy/45"
                onMouseDown={(e) => e.preventDefault()}
              >
                Showing {results.length} of {totalMatches} — type to filter
              </li>
            )}
            {footerAction && (
              <li
                role="option"
                aria-selected={false}
                className={cn(
                  'flex cursor-pointer items-center gap-1.5 px-3 py-2 text-sm font-semibold text-electric hover:bg-electric/10',
                  results.length > 0 && 'border-t border-slate-100',
                )}
                onMouseDown={(e) => {
                  e.preventDefault();
                  setOpen(false);
                  setBrowseAll(false);
                  setActive(-1);
                  footerAction.onSelect();
                }}
              >
                <Plus className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span className="truncate">{footerAction.label}</span>
              </li>
            )}
          </ul>,
          document.body,
        )}
    </div>
  );
});

export default Typeahead;
