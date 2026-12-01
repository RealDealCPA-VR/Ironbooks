/**
 * Find-as-you-type for long drop-down lists (components/SelectSearch.tsx).
 *
 * Every <select> in the app is a native one. A long list (customers, vendors, items, accounts,
 * the account lists of the General Ledger and chart imports) could only be scrolled, or jumped by
 * its first letter. SelectSearch puts a search box over any long list instead, while the native
 * <select> stays underneath: the page still reads and sets its value and gets its change event, so
 * no screen has to change. These are the pure parts.
 */
import { filterTypeahead, type TypeaheadOption } from '@/lib/typeahead';

/** Lists with at least this many entries get the search box; shorter ones stay native. */
export const SELECT_SEARCH_MIN_OPTIONS = 8;

/** A <select> (or an element inside one of these) opts out: data-no-search. */
export const SELECT_SEARCH_OPT_OUT = '[data-no-search]';

export interface SelectEntry {
  value: string;
  label: string;
  /** The <optgroup> it sits in (searchable, shown as a heading). */
  group: string | null;
}

/** True when this element is a long, enabled, single-choice drop-down that should search. */
export function wantsSearch(el: EventTarget | null): el is HTMLSelectElement {
  if (!(el instanceof HTMLSelectElement)) return false;
  if (el.multiple || el.size > 1 || el.disabled) return false;
  if (el.closest(SELECT_SEARCH_OPT_OUT)) return false;
  let n = 0;
  for (const o of Array.from(el.options)) if (!o.disabled && !o.hidden) n++;
  return n >= SELECT_SEARCH_MIN_OPTIONS;
}

/** The entries a <select> offers (disabled and hidden ones left out), in list order. */
export function selectEntries(el: HTMLSelectElement): SelectEntry[] {
  return Array.from(el.options)
    .filter((o) => !o.disabled && !o.hidden)
    .map((o) => ({
      value: o.value,
      label: (o.label || o.text || o.value).trim(),
      group: o.parentElement instanceof HTMLOptGroupElement ? o.parentElement.label : null,
    }));
}

/**
 * The entries matching what was typed, best first (the ranking of the other pickers: whole
 * label, then label start, then a word start, then anywhere; the group name counts a little).
 * Several words must all appear ("office sup" finds "Office Supplies"). Empty: all, in order.
 */
export function searchEntries(entries: SelectEntry[], query: string): SelectEntry[] {
  const q = query.trim();
  if (!q) return entries;
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  // Matched on what the list shows, never on the option's value (a record id).
  const options: Array<TypeaheadOption & { entry: SelectEntry }> = entries.map((e) => ({
    value: e.label,
    label: e.label,
    terms: e.group ? [e.group] : [],
    entry: e,
  }));
  const ranked = filterTypeahead(options, q, entries.length) as Array<TypeaheadOption & { entry: SelectEntry }>;
  if (ranked.length || words.length < 2) return ranked.map((o) => o.entry);
  // Several words that are not next to each other: every word somewhere in the label or group.
  return entries.filter((e) => {
    const hay = `${e.label} ${e.group ?? ''}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/**
 * Choose a value on a native <select> the way a person does: set it and fire `input` and
 * `change`, so React's onChange (and any plain listener) runs as if the list was used.
 */
export function chooseSelectValue(el: HTMLSelectElement, value: string): boolean {
  if (el.value === value) return false;
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/** The key opens the search box on a focused long list (and, for a letter, starts the search). */
export function openingKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): { open: boolean; seed: string } {
  if (e.ctrlKey || e.metaKey) return { open: false, seed: '' };
  if (e.altKey) return { open: e.key === 'ArrowDown', seed: '' };
  if (e.key === 'F4' || e.key === ' ') return { open: true, seed: '' };
  if (e.key.length === 1) return { open: true, seed: e.key };
  return { open: false, seed: '' };
}
