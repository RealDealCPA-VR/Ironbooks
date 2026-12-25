'use client';
/**
 * TypeaheadSelect: a find-as-you-type picker that stores an id, for the account / item / name /
 * class columns of transaction line grids (the QB "type a few letters, Tab" picker). It is a
 * drop-in for a <Select> of records: `value` is the chosen id ('' = none) and `onChange` gets
 * the new id.
 *
 * Keys are those of <Typeahead> (typing filters, Alt+Down / Ctrl+L open, Down / Up move, Enter / Tab take
 * the highlighted entry, Esc closes only the list). While the list is open the field reports
 * aria-expanded="true", so useGridKeys and FormShortcuts leave Enter and the arrows to it; while
 * it is closed, Enter / Down / Up move between lines as before.
 *
 * Leaving the field with typed text keeps an exact match (a full name or an account number) and
 * clears the choice when the text was erased. Text that names nothing in the list CLEARS the
 * choice too: the entry chosen before the user typed over it must never stay behind the new text
 * (an invoice for a new customer used to be saved to the customer that was there before). Rules
 * in choiceForTypedText, lib/typeahead.ts.
 *
 * With `onUnknown` (QuickBooks Quick Add on a form's name field): that text is then handed to
 * onUnknown(text), so the form can offer to add the name. If the user cancels, the field is empty
 * and the form asks for a name, as it does for any empty field.
 *
 * Without `onUnknown` the field says why it went empty: a short message names the text that is
 * not on the list. (It used to clear without a word, which reads as the entry having been taken.)
 */
import * as React from 'react';
import { Typeahead, type TypeaheadFooterAction, type TypeaheadProps } from '@/components/Typeahead';
import { toast } from '@/components/ui';
import { type TypeaheadChoice, choiceForTypedText, choicesToOptions, labelForId } from '@/lib/typeahead';

export interface TypeaheadSelectProps
  extends Omit<TypeaheadProps, 'value' | 'onChange' | 'options' | 'onPick' | 'allowFreeText' | 'selectedId' | 'footerAction'> {
  /** Chosen id ('' = none). */
  value: string;
  onChange: (id: string) => void;
  choices: TypeaheadChoice[];
  /** The typed text matches no entry (QuickBooks Quick Add): offer to add it. */
  onUnknown?: (text: string) => void;
  /** Optional noun for the inline "+ Add \"...\"" dropdown row (e.g. "account", "customer"). */
  addLabel?: string;
}

/** True when blur moved focus onto a modal Cancel/Close control or modal backdrop — never pop Quick Add there. */
function isCancelTarget(el: EventTarget | null): boolean {
  if (!(el instanceof HTMLElement)) return false;
  if (el.closest('[data-modal-backdrop], [data-shortcut="cancel"], [aria-label="Close"]')) return true;
  const btn = el.closest('button');
  if (btn && /^(cancel|close|cancel edit)$/i.test(btn.textContent?.trim() ?? '')) return true;
  return false;
}

export const TypeaheadSelect = React.forwardRef<HTMLInputElement, TypeaheadSelectProps>(function TypeaheadSelect(
  { value, onChange, choices, onUnknown, addLabel, onFocus, onBlur, ...rest },
  ref,
) {
  const options = React.useMemo(() => choicesToOptions(choices), [choices]);
  const label = React.useMemo(() => labelForId(choices, value), [choices, value]);
  const [text, setText] = React.useState(label);
  // True once the user has typed since focusing; only then does leaving the field change the id.
  const dirty = React.useRef(false);
  const focused = React.useRef(false);
  // Track mouse clicks on modal backdrop/Cancel because backdrop divs are not focusable
  // (relatedTarget is null when clicking the backdrop, so pointerdown catches it first).
  const cancellingRef = React.useRef(false);

  React.useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!focused.current) return;
      cancellingRef.current = isCancelTarget(e.target);
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  // Follow outside changes (another line picked, the form reset) while the user isn't typing.
  React.useEffect(() => {
    if (!focused.current || !dirty.current) setText(label);
  }, [label]);

  const trimmed = text.trim();
  const hasExactMatch = trimmed === '' || choiceForTypedText(choices, text, value) !== null;
  const footerAction: TypeaheadFooterAction | null =
    onUnknown && trimmed && !hasExactMatch
      ? {
          label: addLabel ? `Add ${addLabel} “${trimmed}”…` : `Add “${trimmed}”…`,
          onSelect: () => {
            dirty.current = false;
            setText('');
            if (value !== '') onChange('');
            onUnknown(trimmed);
          },
        }
      : null;

  return (
    <Typeahead
      {...rest}
      ref={ref}
      value={text}
      options={options}
      selectedId={value}
      footerAction={footerAction}
      onChange={(t) => {
        dirty.current = true;
        setText(t);
      }}
      onPick={(o) => {
        dirty.current = false;
        if (o.id !== undefined) {
          setText(o.value);
          if (o.id !== value) onChange(o.id);
        }
      }}
      onFocus={(e) => {
        focused.current = true;
        dirty.current = false;
        cancellingRef.current = false;
        onFocus?.(e);
      }}
      onBlur={(e) => {
        focused.current = false;
        const cancelling = cancellingRef.current || isCancelTarget(e.relatedTarget);
        cancellingRef.current = false;
        if (dirty.current) {
          dirty.current = false;
          if (cancelling) {
            setText(label);
            onBlur?.(e);
            return;
          }
          const id = choiceForTypedText(choices, text, value);
          if (id === null) {
            // Not on the list: nothing is chosen now (never the entry that was there before).
            setText('');
            if (value !== '') onChange('');
            const typed = text.trim();
            if (onUnknown) onUnknown(typed);
            else if (typed) toast(`"${typed}" is not on the list, so nothing is chosen. Pick an entry from the list.`, 'info');
          } else {
            setText(labelForId(choices, id));
            if (id !== value) onChange(id);
          }
        } else {
          setText(label);
        }
        onBlur?.(e);
      }}
    />
  );
});

export default TypeaheadSelect;
