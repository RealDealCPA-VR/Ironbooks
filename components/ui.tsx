'use client';
/**
 * Shared UI kit for Ironbooks. Lightweight Tailwind primitives in a clean, Apple-like style:
 * hairline borders, soft shadows, the accent color for actions. Every color is a theme variable
 * (app/globals.css), so these follow light / dark / auto and the accent color. Import from
 * '@/components/ui'.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { useRouter } from 'next/navigation';
import { ArrowDown, ArrowUp, ArrowUpDown, Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useReturnTarget } from '@/lib/useReturnTarget';
import {
  adjustDateForKey,
  buttonsIn,
  committedAmountText,
  describeButton,
  navigateGuarded,
  pickShortcutButton,
  stepDocNumber,
  useListKeys,
} from '@/lib/shortcuts';
import { describeError } from '@/lib/friendlyErrors';
import type { ErrorFix } from '@/lib/errorFixes';

// Re-export the line-grid and list keyboard hooks so pages can import them from the kit.
export { useGridKeys, useListKeys, type GridKeysOptions } from '@/lib/shortcuts';

// ---- Spinner ----
export function Spinner({ className }: { className?: string }) {
  return (
    <svg
      className={cn('h-5 w-5 animate-spin text-current', className)}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
    >
      <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
      <path
        className="opacity-75"
        fill="currentColor"
        d="M4 12a8 8 0 0 1 8-8v4a4 4 0 0 0-4 4H4z"
      />
    </svg>
  );
}

// ---- Button ----
type ButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger';
  size?: 'sm' | 'md';
  /** Shows a spinner and disables the button while a request is in flight. */
  loading?: boolean;
};
export function Button({
  className,
  variant = 'primary',
  size = 'md',
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const variants = {
    primary: 'bg-electric text-white shadow-sm hover:brightness-110 active:brightness-95',
    secondary: 'bg-white text-navy border border-slate-200 shadow-sm hover:bg-slate-50 active:bg-slate-100',
    ghost: 'text-navy hover:bg-navy/[.06] active:bg-navy/10',
    danger: 'bg-red-500 text-white shadow-sm hover:brightness-110 active:brightness-95',
  };
  const sizes = { sm: 'px-3 py-1.5 text-[13px]', md: 'px-4 py-2 text-sm' };
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center gap-2 rounded-lg font-medium transition disabled:opacity-50 disabled:pointer-events-none outline-none focus-visible:ring-4 focus-visible:ring-electric/25',
        variants[variant],
        sizes[size],
        className,
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading && <Spinner className="h-4 w-4" />}
      {children}
    </button>
  );
}

// ---- Card ----
export function Card({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('rounded-2xl bg-white shadow-xl border border-slate-200/70', className)}
      {...props}
    />
  );
}

// ---- Inputs ----

/**
 * Set an input's value through the native setter and fire a bubbling 'input' event so
 * React's synthetic onChange fires even for controlled inputs. Used by the QB date keys
 * and AmountInput so programmatic edits flow through the page's normal state updates.
 */
function setNativeInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * Standard text input. Date inputs (type="date") additionally get the QuickBooks
 * date-entry keys: + / - next/previous day, T today, W / K first/last of week,
 * M / H first/last of month, Y / R first/last of year, [ / ] same day last/next week,
 * ; / ' same day last/next month. All other keys (and any key with a modifier held)
 * behave exactly as before.
 */
export const Input = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  function Input({ className, type, onKeyDown, ...props }, ref) {
    const handleDateKeys = React.useCallback(
      (e: React.KeyboardEvent<HTMLInputElement>) => {
        onKeyDown?.(e);
        const el = e.currentTarget;
        if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || el.readOnly || el.disabled) return;
        const next = adjustDateForKey(e.key, el.value || undefined);
        if (next !== null) {
          e.preventDefault();
          setNativeInputValue(el, next);
        }
      },
      [onKeyDown],
    );
    return (
      <input
        ref={ref}
        type={type}
        onKeyDown={type === 'date' ? handleDateKeys : onKeyDown}
        className={cn(
          'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm text-navy outline-none transition-shadow focus:border-electric focus:ring-4 focus:ring-electric/20 placeholder:text-navy/35 disabled:bg-slate-50 disabled:text-navy/50',
          className,
        )}
        {...props}
      />
    );
  },
);

/** Alias for an Input pre-set to type="date" (QB date keys included). */
export const DateInput = React.forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'>
>(function DateInput(props, ref) {
  return <Input ref={ref} type="date" {...props} />;
});

/**
 * Input for a typed document number (check no., invoice #, estimate no., …): QB's + / - step
 * the number at the end of the text, keeping its prefix and padding (stepDocNumber in
 * lib/shortcuts.ts). '-' after letters still types ('INV-'). Marked data-doc-number.
 */
export const DocNumberInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement>>(
  function DocNumberInput({ onKeyDown, ...props }, ref) {
    return (
      <Input
        ref={ref}
        data-doc-number=""
        {...props}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          const el = e.currentTarget;
          if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || el.readOnly || el.disabled) return;
          const next = stepDocNumber(e.key, el.value);
          if (next === null) return;
          e.preventDefault();
          if (next !== el.value) setNativeInputValue(el, next);
        }}
      />
    );
  },
);

// ---- AmountInput (QuickMath calculator in amount fields) ----

export type AmountInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> & {
  /**
   * Called with the committed amount string after a math expression is worked out, or an
   * amount typed as "$1,250.50" is made a bare number (blur, Enter, or `=`). Plain numbers never
   * trigger it — they pass through untouched.
   * Regular onChange also fires (via a native input event), so controlled
   * value/onChange usage works without this.
   */
  onValueCommit?: (value: string) => void;
  /** Decimal places for QuickMath rounding (defaults to 2 for currency amounts). */
  decimals?: number;
  /** Set true for quantities / rates / percentages so auto-decimal-point preference skips this input. */
  notMoney?: boolean;
};

/**
 * Drop-in Input for money fields with a built-in calculator: type math
 * (e.g. `12.5*3+10`, with + - * / and parentheses) and it evaluates on blur, `=`, or
 * Enter via a safe parser (no eval, exact decimals), rounded to cents half-up like the server.
 * An amount typed with a $ sign or thousands separators ("$1,250.50") becomes "1250.50" the
 * same way. Plain numbers are passed through untouched; invalid expressions are left as typed
 * for the page's own validation to flag.
 */
export const AmountInput = React.forwardRef<HTMLInputElement, AmountInputProps>(
  function AmountInput({ onValueCommit, onBlur, onKeyDown, decimals, notMoney, ...props }, ref) {
    const innerRef = React.useRef<HTMLInputElement | null>(null);
    React.useImperativeHandle(ref, () => innerRef.current as HTMLInputElement);

    const commit = React.useCallback((): boolean => {
      const el = innerRef.current;
      if (!el || el.readOnly || el.disabled) return false;
      const raw = el.value;
      // QuickMath worked out (exact decimals, cents half-up), or "$1,250.50" made a bare
      // "1250.50" so the page's sums and the API read it. Plain numbers are left untouched;
      // text that is not an amount stays as typed for the page's validation.
      const next = decimals === undefined ? committedAmountText(raw) : committedAmountText(raw, decimals);
      if (next === null) return false;
      setNativeInputValue(el, next);
      onValueCommit?.(next);
      return true;
    }, [onValueCommit, decimals]);

    return (
      <Input
        {...props}
        ref={innerRef}
        type="text"
        inputMode="decimal"
        data-not-money={notMoney ? '' : undefined}
        onBlur={(e) => {
          commit();
          onBlur?.(e);
        }}
        onKeyDown={(e) => {
          onKeyDown?.(e);
          if (e.defaultPrevented) return;
          if (e.key === '=' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            // QuickBooks Desktop QuickMath: pressing '=' evaluates the formula in place.
            e.preventDefault();
            commit();
            return;
          }
          if (e.key === 'Enter') {
            // Only swallow Enter when it actually calculated something, so plain
            // values still submit forms / move down grids as usual.
            if (commit()) e.preventDefault();
          }
        }}
      />
    );
  },
);

export const Select = React.forwardRef<
  HTMLSelectElement,
  React.SelectHTMLAttributes<HTMLSelectElement>
>(function Select({ className, ...props }, ref) {
  return (
    <select
      ref={ref}
      className={cn(
        'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm text-navy bg-white outline-none transition-shadow focus:border-electric focus:ring-4 focus:ring-electric/20 disabled:bg-slate-50 disabled:text-navy/50',
        className,
      )}
      {...props}
    />
  );
});

/**
 * SearchInput: standard filter/search field with icon, type="search" (so LeaveGuard treats it as
 * a filter, never an unsaved form edit), and a 1-click clear button when non-empty.
 */
export const SearchInput = React.forwardRef<
  HTMLInputElement,
  Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type' | 'onChange'> & {
    value: string;
    onChange: (value: string) => void;
    containerClassName?: string;
  }
>(function SearchInput({ value, onChange, className, containerClassName, placeholder = 'Search…', ...props }, ref) {
  return (
    <div className={cn('relative flex-1 min-w-[200px] max-w-md', containerClassName)} data-filter-form="">
      <Search className="pointer-events-none h-4 w-4 text-navy/35 absolute left-3 top-1/2 -translate-y-1/2" aria-hidden="true" />
      <Input
        ref={ref}
        type="search"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className={cn('pl-9 bg-white', value ? 'pr-8' : undefined, className)}
        {...props}
      />
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          aria-label="Clear search"
          title="Clear search"
          className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-navy/40 hover:bg-navy/5 hover:text-navy outline-none focus-visible:ring-2 focus-visible:ring-electric/40"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
});

export function Label({
  className,
  required,
  children,
  ...props
}: React.LabelHTMLAttributes<HTMLLabelElement> & {
  /** Shows a visible red asterisk (announced as "required") after the label text. */
  required?: boolean;
}) {
  return (
    <label className={cn('block text-[13px] font-medium text-navy/70 mb-1', className)} {...props}>
      {children}
      {required && (
        <>
          <span aria-hidden="true" className="ml-0.5 text-red-500">*</span>
          <span className="sr-only"> (required)</span>
        </>
      )}
    </label>
  );
}

// ---- Badge ----
export type BadgeTone =
  | 'neutral'
  | 'success'
  | 'warning'
  | 'danger'
  | 'info'
  // Document-status aliases so pages can pass a status string directly:
  | 'open'
  | 'partial'
  | 'paid'
  | 'void'
  | 'overdue';
export function Badge({
  children,
  tone = 'neutral',
  className,
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
  className?: string;
}) {
  const tones: Record<BadgeTone, string> = {
    neutral: 'bg-slate-100 text-slate-600',
    success: 'bg-emerald/15 text-emerald',
    warning: 'bg-gold/20 text-yellow-800',
    danger: 'bg-red-100 text-red-600',
    info: 'bg-electric/10 text-electric',
    // Status aliases
    open: 'bg-electric/10 text-electric',
    partial: 'bg-gold/20 text-yellow-800',
    paid: 'bg-emerald/15 text-emerald',
    void: 'bg-slate-100 text-slate-500 line-through decoration-slate-400',
    overdue: 'bg-red-100 text-red-600',
  };
  return (
    <span
      className={cn('px-2 py-0.5 rounded-md text-xs font-medium whitespace-nowrap', tones[tone], className)}
    >
      {children}
    </span>
  );
}

// ---- Table primitives ----
/**
 * A table of records with QB list keys (useListKeys, lib/shortcuts.ts): arrows / Home / End /
 * PgUp / PgDn move the highlighted row, Enter opens it, typing a name jumps to it, and
 * Ctrl+E / Ctrl+D / Ctrl+Q act on it (components/KeyboardCommands.tsx). Rows can refine this
 * with data-list-label (type-ahead text), data-row-open (Enter clicks the row),
 * data-quick-report (Ctrl+Q target), data-journal-entry (Ctrl+Y / Ctrl+H) and data-list-skip.
 */
export function Table({
  children,
  listKeys = true,
}: {
  children: React.ReactNode;
  /**
   * false: this table is one section of a larger list (the Chart of Accounts' account types), so
   * its rows take the list keys of the element around it that has useListKeys, as one list.
   */
  listKeys?: boolean;
}) {
  const list = useListKeys<HTMLDivElement>({ disabled: !listKeys });
  return (
    <div className="overflow-x-auto" {...(listKeys ? list : {})}>
      <table className="w-full border-collapse">{children}</table>
    </div>
  );
}
export function Th({
  className,
  numeric,
  ...props
}: React.ThHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean }) {
  return (
    <th
      className={cn(
        'py-2.5 px-4 text-left text-xs font-semibold text-navy/55 border-b border-slate-200',
        numeric && 'text-right tabular-nums',
        className,
      )}
      {...props}
    />
  );
}

/** Sortable table header cell with aria-sort and subtle sort indicator. */
export function SortableTh({
  label,
  active,
  direction,
  onSort,
  numeric,
  className,
}: {
  label: string;
  active: boolean;
  direction: 'asc' | 'desc';
  onSort: () => void;
  numeric?: boolean;
  className?: string;
}) {
  return (
    <Th
      numeric={numeric}
      aria-sort={active ? (direction === 'asc' ? 'ascending' : 'descending') : 'none'}
      className={className}
    >
      <button
        type="button"
        onClick={onSort}
        className={cn(
          'inline-flex items-center gap-1 hover:text-navy transition-colors outline-none focus-visible:ring-2 focus-visible:ring-electric/40 rounded',
          numeric && 'flex-row-reverse',
          active && 'text-navy',
        )}
      >
        <span>{label}</span>
        {active ? (
          direction === 'asc' ? (
            <ArrowUp className="h-3 w-3 shrink-0 text-electric" aria-hidden="true" />
          ) : (
            <ArrowDown className="h-3 w-3 shrink-0 text-electric" aria-hidden="true" />
          )
        ) : (
          <ArrowUpDown className="h-3 w-3 shrink-0 opacity-35" aria-hidden="true" />
        )}
      </button>
    </Th>
  );
}
export function Td({
  className,
  numeric,
  ...props
}: React.TdHTMLAttributes<HTMLTableCellElement> & { numeric?: boolean }) {
  return (
    <td
      className={cn(
        'py-2.5 px-4 text-navy border-b border-slate-100',
        numeric && 'text-right tabular-nums',
        className,
      )}
      {...props}
    />
  );
}
export function Tr({ className, ...props }: React.HTMLAttributes<HTMLTableRowElement>) {
  return <tr className={cn('transition-colors hover:bg-electric/[.04]', className)} {...props} />;
}

// ---- Modal ----
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const MODAL_SIZES = {
  md: 'max-w-lg',
  lg: 'max-w-3xl',
  xl: 'max-w-5xl',
} as const;

/** The form fields a dialog's first-field focus may land on. */
const FIRST_FIELD =
  'input:not([disabled]):not([readonly]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]):not([readonly])';

/**
 * Recently focused elements (newest last; null = focus went back to the page), so a dialog whose
 * first field took focus on mount (autoFocus runs before the dialog's effect) still knows which
 * element opened it and can hand focus back when it closes.
 */
const focusHistory: Array<HTMLElement | null> = [];
if (typeof document !== 'undefined') {
  const remember = (el: HTMLElement | null) => {
    focusHistory.push(el);
    if (focusHistory.length > 20) focusHistory.shift();
  };
  document.addEventListener('focusin', (e) => remember(e.target instanceof HTMLElement ? e.target : null), true);
  document.addEventListener('focusout', (e) => {
    if (!e.relatedTarget) remember(null);
  }, true);
}

/** Open <Modal> dialogs, oldest first (the last one owns Esc and the Tab trap). */
const openModals: HTMLElement[] = [];

// ---- Has this form been changed? ----

const SNAPSHOT_FIELDS = 'input:not([type="hidden"]):not([type="file"]), select, textarea';

/** The form's field values, in page order, as one string (fields in [data-nav-ignore] left out). */
export function fieldSnapshot(scope: HTMLElement | null): string {
  if (!scope) return '';
  return Array.from(scope.querySelectorAll<HTMLInputElement>(SNAPSHOT_FIELDS))
    .filter((el) => !el.closest('[data-nav-ignore]'))
    .map((el) => (el.type === 'checkbox' || el.type === 'radio' ? String(el.checked) : el.value))
    .join('\u0001');
}

/** Keys that never change a field: moving around, the window keys, Esc. */
const NON_EDIT_KEYS = new Set([
  'Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Home', 'End', 'PageUp', 'PageDown', 'ContextMenu', 'NumLock', 'ScrollLock', 'Pause', 'Insert',
]);

/** A key press that may change what the form holds (typing, deleting, pasting, a QuickBooks key). */
export function isEditingKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  if (/^F\d{1,2}$/.test(e.key) || (NON_EDIT_KEYS.has(e.key) && !(e.ctrlKey && e.key === 'Insert'))) return false;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (e.ctrlKey || e.metaKey) return ['v', 'x', 'z', 'y', 'd', 'Delete', 'Insert', 'Backspace'].includes(k);
  if (e.altKey) return false; // Alt+letter: buttons and menus (Alt+Down only opens a list)
  return true;
}

export interface FormChangeTracker {
  /** The form now differs from how it looked before the first edit. */
  changed(): boolean;
  /** A different record was loaded into the form: it counts as unchanged again. */
  reset(): void;
}

const trackers = new WeakMap<HTMLElement, FormChangeTracker>();

/**
 * Whether the person has changed the form in `scope` (a dialog, a page form). How the form looked
 * is noted at the first key press or click that can edit it — not when it opens, because a saved
 * transaction's fields fill in over a moment, and the remembered default date and similar
 * defaults are filled in by the app. One tracker per scope, shared by the Modal (Esc asks
 * "record your changes?") and components/TransactionNav.tsx (Previous / Next / Revert).
 */
export function trackFormChanges(scope: HTMLElement): FormChangeTracker {
  const existing = trackers.get(scope);
  if (existing) return existing;
  let baseline: string | null = null;
  const note = () => {
    if (baseline === null) baseline = fieldSnapshot(scope);
  };
  scope.addEventListener(
    'keydown',
    (e) => {
      if (e.isTrusted && isEditingKey(e)) note();
    },
    true,
  );
  scope.addEventListener(
    'pointerdown',
    (e) => {
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('input, select, textarea, label, [role="option"], [role="checkbox"], [role="switch"]')) note();
    },
    true,
  );
  scope.addEventListener('paste', note, true);
  scope.addEventListener('drop', note, true);
  const tracker: FormChangeTracker = {
    changed: () => baseline !== null && fieldSnapshot(scope) !== baseline,
    reset: () => {
      baseline = null;
    },
  };
  trackers.set(scope, tracker);
  return tracker;
}

/** Whether the form in `scope` has been changed — false when nothing is tracking it yet. */
export function formWasChanged(scope: HTMLElement): boolean {
  return trackers.get(scope)?.changed() ?? false;
}

/** The button "Yes, record my changes" presses: the form's Save & Close, else its Save. */
export function recordChangesButton(scope: HTMLElement): HTMLElement | null {
  const els = buttonsIn(scope).filter(
    (el) => !el.closest('[data-grid-row], [data-list] tbody tr, [data-nav-ignore]') && el.getAttribute('aria-label') !== 'Close',
  );
  const i = pickShortcutButton(els.map(describeButton), 'save-close');
  return i >= 0 ? els[i] : null;
}

/** Ask the top dialog to close the way Esc does (Ctrl+F4, Window > Close Window). */
export const CLOSE_DIALOG_EVENT = 'ironbooks:close-dialog';

/** Nesting depth of <Modal> dialogs; nested dialogs (depth > 0) never show a "Back to Register" link. */
const ModalDepthContext = React.createContext(0);

/**
 * QuickBooks' question when a changed form is closed: "Do you want to record your changes?"
 * Yes records (the form's Save button), No closes without saving, Cancel goes back to the form.
 * Y / N answer too, as in a Windows message box; Esc is Cancel.
 */
export function RecordChangesPrompt({
  open,
  what,
  onYes,
  onNo,
  onCancel,
}: {
  open: boolean;
  /** The form's title ("Create Invoices"). */
  what: string;
  onYes: () => void;
  onNo: () => void;
  onCancel: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onCancel}
      title="Record your changes?"
      confirmChanges={false}
      showReturnLink={false}
      footer={
        <div
          className="flex gap-2"
          onKeyDown={(e) => {
            if (e.ctrlKey || e.metaKey || e.altKey) return;
            if (e.key === 'y' || e.key === 'Y') {
              e.preventDefault();
              onYes();
            } else if (e.key === 'n' || e.key === 'N') {
              e.preventDefault();
              onNo();
            }
          }}
        >
          {/* One wrapper per label: the Button is a flex row with a gap, and a bare text node
              beside the underlined letter would be spaced away from it ("Y es"). */}
          <Button autoFocus onClick={onYes} data-shortcut="record-yes">
            <span>
              <span className="underline underline-offset-2">Y</span>es
            </span>
          </Button>
          <Button variant="secondary" onClick={onNo} data-shortcut="record-no">
            <span>
              <span className="underline underline-offset-2">N</span>o
            </span>
          </Button>
          <Button variant="secondary" onClick={onCancel} data-shortcut="record-cancel">
            Cancel
          </Button>
        </div>
      }
    >
      <p className="text-sm text-navy/70">
        {what ? <>&ldquo;{what}&rdquo; has been changed. </> : 'This form has been changed. '}
        Do you want to record your changes?
      </p>
    </Modal>
  );
}

/** The element that had focus before focus moved into `dialog`, or null. */
function openerOf(dialog: HTMLElement): HTMLElement | null {
  for (let i = focusHistory.length - 1; i >= 0; i--) {
    const el = focusHistory[i];
    if (el && dialog.contains(el)) continue;
    return el && el.isConnected ? el : null;
  }
  return null;
}

/**
 * A modal dialog. Esc, the × button, a click outside it and Ctrl+F4 close it — and when it holds
 * a form the person has changed (trackFormChanges) and the form has a Save button, QuickBooks'
 * "Do you want to record your changes?" comes first: Yes saves, No closes, Cancel stays.
 */
export function Modal({
  open,
  onClose,
  title,
  children,
  footer,
  size = 'md',
  confirmChanges = true,
  showReturnLink = true,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
  /** md = forms (default), lg = transaction modals with line grids, xl = wide editors. */
  size?: 'md' | 'lg' | 'xl';
  /** Ask "record your changes?" before closing a changed form (default true). */
  confirmChanges?: boolean;
  /** Show a "Back to Register" / return button in the header when opened via `?back=`. */
  showReturnLink?: boolean;
}) {
  const titleId = React.useId();
  const router = useRouter();
  const returnTarget = useReturnTarget();
  const modalDepth = React.useContext(ModalDepthContext);
  const [isNested, setIsNested] = React.useState(false);
  const dialogRef = React.useRef<HTMLDivElement>(null);
  const restoreRef = React.useRef<HTMLElement | null>(null);
  // Callers pass inline onClose arrows: read the latest through a ref so a re-render while the
  // dialog is open (every keystroke in its fields) doesn't re-run the focus effect below.
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;
  const [asking, setAsking] = React.useState(false);
  const pendingReturnRef = React.useRef(false);
  const confirmRef = React.useRef(confirmChanges);
  confirmRef.current = confirmChanges;

  /**
   * Navigate back through LeaveGuard after this modal unmounts/closes so LeaveGuard does not
   * mistake the just-closed dialog for an open form, while still protecting any unsaved page
   * form underneath.
   */
  const navigateBack = React.useCallback(
    (href: string) => {
      window.setTimeout(() => {
        navigateGuarded(href, (h) => router.push(h));
      }, 0);
    },
    [router],
  );
  const returnHrefRef = React.useRef<string | null>(null);
  returnHrefRef.current = returnTarget?.href ?? null;
  const navigateBackRef = React.useRef(navigateBack);
  navigateBackRef.current = navigateBack;

  /** Close, asking first when the form was changed and can be saved. */
  const attemptClose = React.useCallback(() => {
    pendingReturnRef.current = false;
    const dialog = dialogRef.current;
    if (dialog && confirmRef.current && trackFormChanges(dialog).changed() && recordChangesButton(dialog)) {
      setAsking(true);
      return;
    }
    onCloseRef.current();
  }, []);

  /** Return to the originating screen (e.g. Account Register), prompting if unsaved changes exist. */
  const attemptReturn = React.useCallback(() => {
    if (!returnTarget) return;
    const dialog = dialogRef.current;
    if (dialog && confirmRef.current && trackFormChanges(dialog).changed() && recordChangesButton(dialog)) {
      pendingReturnRef.current = true;
      setAsking(true);
      return;
    }
    const href = returnTarget.href;
    onCloseRef.current();
    navigateBack(href);
  }, [returnTarget, navigateBack]);

  // If the user clicked Back while dirty, chose "Yes" to save, and the save succeeded and closed
  // the modal, complete the return navigation automatically (guarded via LeaveGuard).
  React.useEffect(() => {
    if (!open && pendingReturnRef.current && returnTarget) {
      pendingReturnRef.current = false;
      navigateBack(returnTarget.href);
    }
  }, [open, returnTarget, navigateBack]);

  // Handle conditional unmount ({editing && <Modal open ... />}) after a dirty Save & Back.
  React.useEffect(() => {
    return () => {
      if (pendingReturnRef.current && returnHrefRef.current) {
        pendingReturnRef.current = false;
        navigateBackRef.current(returnHrefRef.current);
      }
    };
  }, []);

  React.useEffect(() => {
    if (!open) setAsking(false);
  }, [open]);

  // Track changes from the moment the dialog is on screen, and detect whether another modal is
  // already open underneath (so sibling-mounted nested dialogs also suppress "Back to Register").
  React.useLayoutEffect(() => {
    if (!open) {
      setIsNested(false);
      return;
    }
    const el = dialogRef.current;
    if (el) {
      trackFormChanges(el);
      setIsNested(openModals.length > 0 && openModals[0] !== el);
    }
  }, [open]);

  // Escape-to-close + focus management (first field, trap inside the dialog, restore on close).
  React.useEffect(() => {
    if (!open) return;
    const dialogEl = dialogRef.current;
    const active = document.activeElement as HTMLElement | null;
    // QB: a form opens with the cursor in its first field (Customer / Vendor / Payee). A field
    // with autoFocus already has it; otherwise take the first field, else the dialog itself.
    if (dialogEl && active && dialogEl.contains(active)) {
      restoreRef.current = openerOf(dialogEl);
    } else {
      restoreRef.current = active;
      const first = Array.from(dialogEl?.querySelectorAll<HTMLElement>(FIRST_FIELD) ?? []).find(
        (el) => el.getClientRects().length > 0,
      );
      (first ?? dialogEl)?.focus();
    }

    function onKeyDown(e: KeyboardEvent) {
      // Only the most recently opened dialog takes Esc / Tab (a confirm over a form closes
      // alone, like QB's windows).
      if (openModals[openModals.length - 1] !== dialogRef.current) return;
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return; // a picker inside used it to close its list
        e.stopPropagation();
        attemptClose();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      // A transaction form in QuickBooks' Tab order: components/KeyboardBase.tsx moves the focus
      // and wraps it inside the dialog (its order is not the page order this trap knows).
      if (dialog.querySelector('[data-qb-tab-order]') && dialog.contains(document.activeElement)) return;
      const focusables = Array.from(dialog.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && (active === last || !dialog.contains(active))) {
        e.preventDefault();
        first.focus();
      }
    }
    // Ctrl+F4 / Window > Close Window: the top dialog closes as with Esc.
    function onCloseRequest(e: Event) {
      if (openModals[openModals.length - 1] !== dialogRef.current || e.defaultPrevented) return;
      e.preventDefault();
      attemptClose();
    }
    if (dialogEl) openModals.push(dialogEl);
    document.addEventListener('keydown', onKeyDown);
    window.addEventListener(CLOSE_DIALOG_EVENT, onCloseRequest);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(CLOSE_DIALOG_EVENT, onCloseRequest);
      const i = dialogEl ? openModals.lastIndexOf(dialogEl) : -1;
      if (i >= 0) openModals.splice(i, 1);
      restoreRef.current?.focus?.();
    };
  }, [open, attemptClose]);

  if (!open || typeof document === 'undefined') return null;
  const canShowReturnLink = showReturnLink && modalDepth === 0 && !isNested && Boolean(returnTarget);
  return createPortal(
    <ModalDepthContext.Provider value={modalDepth + 1}>
    <div
      className="fixed inset-x-0 bottom-0 top-[var(--titlebar-h)] z-50 flex items-center justify-center p-4"
      // Stop submit events from bubbling through the React tree into any outer <form> when a
      // quick-add / nested modal is mounted inside a transaction form.
      onSubmit={(e) => e.stopPropagation()}
    >
      <div
        data-modal-backdrop=""
        className="absolute inset-0 bg-black/30 backdrop-blur-[2px] animate-in fade-in duration-150"
        onClick={attemptClose}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-modal=""
        tabIndex={-1}
        className={cn(
          'relative z-10 w-full p-6 max-h-full overflow-y-auto rounded-2xl bg-white shadow-2xl border border-slate-200/70 outline-none animate-in fade-in zoom-in-95 duration-150',
          MODAL_SIZES[size],
        )}
      >
        <div className="flex items-center justify-between gap-2 mb-4">
          <h2 id={titleId} className="text-lg font-semibold text-navy">{title}</h2>
          <div className="flex items-center gap-2">
            {canShowReturnLink && returnTarget && (
              <button
                type="button"
                data-nav-ignore
                data-return-link
                onClick={attemptReturn}
                className="inline-flex items-center gap-1 rounded-lg border border-electric/25 bg-electric/[0.06] px-2.5 py-1 text-xs font-semibold text-electric hover:bg-electric/10 transition-colors outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
              >
                <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m12 19-7-7 7-7" />
                  <path d="M19 12H5" />
                </svg>
                {returnTarget.label}
              </button>
            )}
            <button
              type="button"
              onClick={attemptClose}
              aria-label="Close"
              title="Close (Esc)"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-lg leading-none text-navy/50 transition-colors hover:bg-slate-200 hover:text-navy outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
            >
              &times;
            </button>
          </div>
        </div>
        {children}
        {footer && <div className="mt-6 flex flex-wrap items-center justify-end gap-2">{footer}</div>}
      </div>
      {confirmChanges && (
        <RecordChangesPrompt
          open={asking}
          what={title}
          onYes={() => {
            setAsking(false);
            const dialog = dialogRef.current;
            const btn = dialog ? recordChangesButton(dialog) : null;
            // After the question has closed and handed the focus back: the field commits first.
            window.setTimeout(() => {
              (document.activeElement as HTMLElement | null)?.blur?.();
              window.setTimeout(() => btn?.click(), 0);
            }, 0);
          }}
          onNo={() => {
            const shouldReturn = pendingReturnRef.current;
            pendingReturnRef.current = false;
            setAsking(false);
            onCloseRef.current();
            if (shouldReturn && returnTarget) navigateBack(returnTarget.href);
          }}
          onCancel={() => {
            pendingReturnRef.current = false;
            setAsking(false);
          }}
        />
      )}
    </div>
    </ModalDepthContext.Provider>,
    document.body,
  );
}

// ---- ConfirmDialog (replaces window.confirm) ----
export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel = 'Confirm',
  tone,
  loading,
  onConfirm,
  onClose,
}: {
  open: boolean;
  title: string;
  message?: React.ReactNode;
  confirmLabel?: string;
  /** 'danger' renders a red confirm button for destructive actions (delete/void). */
  tone?: 'danger';
  /** Optional: show a spinner on the confirm button while the action runs. */
  loading?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      confirmChanges={false}
      showReturnLink={false}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={tone === 'danger' ? 'danger' : 'primary'}
            loading={loading}
            onClick={onConfirm}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      {message ? <p className="text-sm text-navy/70">{message}</p> : null}
    </Modal>
  );
}

// ---- EmptyState ----
export function EmptyState({
  icon: Icon,
  title,
  message,
  action,
}: {
  icon?: React.ComponentType<{ className?: string }>;
  title: string;
  message?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-14 px-6">
      {Icon && (
        <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-electric/10 text-electric">
          <Icon className="h-6 w-6" />
        </div>
      )}
      <h3 className="text-base font-semibold text-navy">{title}</h3>
      {message && <p className="mt-1 max-w-sm text-sm text-navy/50">{message}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

// ---- PageSkeleton (loading placeholder for full pages) ----
export function PageSkeleton({ rows = 6 }: { rows?: number }) {
  return (
    <div className="p-8 animate-pulse" role="status" aria-label="Loading">
      <div className="mb-6 h-8 w-64 rounded-lg bg-navy/10" />
      <div className="space-y-4 rounded-2xl border border-slate-200/70 bg-white p-6 shadow-xl">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="h-4 rounded bg-navy/5" style={{ width: `${85 - (i % 3) * 15}%` }} />
        ))}
      </div>
      <span className="sr-only">Loading…</span>
    </div>
  );
}

// ---- Page header ----
export function PageHeader({
  title,
  icon: Icon,
  iconNode,
  action,
}: {
  title: string;
  /** Icon component — client components only (a function can't cross the RSC boundary). */
  icon?: React.ComponentType<{ className?: string }>;
  /** Pre-rendered icon element — use this from server components. */
  iconNode?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between mb-6">
      <h1 className="text-[28px] font-bold tracking-tight text-navy flex items-center gap-3">
        {Icon ? <Icon className="text-electric h-7 w-7" /> : iconNode}
        {title}
      </h1>
      {action}
    </div>
  );
}

// ---- Toast (minimal, event-based) ----
type Toast = {
  id: number;
  message: string;
  tone: 'success' | 'danger' | 'info';
  /** Optional bold headline (friendly errors). */
  title?: string;
  /** Optional "what to do next" line (friendly errors). */
  nextStep?: string;
  /** Optional Fix buttons (server fix suggestions, lib/errorFixes.ts). */
  actions?: { label: string; onClick: () => void }[];
};
let pushToastFn: ((t: Omit<Toast, 'id'>) => void) | null = null;
export function toast(message: string, tone: Toast['tone'] = 'info') {
  pushToastFn?.({ message, tone });
}

/**
 * Show a failure in plain language: headline, what happened, and what to do next.
 * Maps ServiceError codes (UNBALANCED, PERIOD_CLOSED, FORBIDDEN, CONFLICT, VALIDATION,
 * NOT_FOUND, …) via lib/friendlyErrors.ts. `fallback` is the action-specific message used
 * when the error carries no useful text (e.g. "Failed to save invoice.").
 */
export function toastError(
  err: unknown,
  fallback?: string,
  /**
   * Fix errors where they happen: when the error carries fix suggestions (ApiError.fixes),
   * `onFix` turns them into buttons on the toast. Without it, "go to" (navigate) fixes are still
   * offered as buttons that open the page.
   */
  opts?: { onFix?: (fix: ErrorFix) => void },
) {
  const f = describeError(err, fallback);
  // A save the user cancelled at a Preferences prompt is not an error.
  if ((err as { code?: string } | null)?.code === 'CANCELLED') {
    pushToastFn?.({ tone: 'info', message: (err as Error).message });
    return;
  }
  const fixes = (err as { fixes?: unknown } | null)?.fixes;
  const list = Array.isArray(fixes) ? (fixes as ErrorFix[]) : [];
  const actions = list
    .filter((fix) => opts?.onFix || (fix.kind === 'navigate' && fix.href))
    .slice(0, 3)
    .map((fix) => ({
      label: fix.label,
      onClick: () => {
        if (opts?.onFix) opts.onFix(fix);
        else if (fix.href && typeof window !== 'undefined') window.location.assign(fix.href);
      },
    }));
  pushToastFn?.({
    tone: 'danger',
    title: f.title,
    message: f.message,
    nextStep: f.nextStep,
    ...(actions.length ? { actions } : {}),
  });
}

export function Toaster() {
  const [toasts, setToasts] = React.useState<Toast[]>([]);
  const dismiss = React.useCallback(
    (id: number) => setToasts((prev) => prev.filter((x) => x.id !== id)),
    [],
  );
  React.useEffect(() => {
    let n = 0;
    pushToastFn = (t) => {
      const id = ++n;
      setToasts((prev) => [...prev, { ...t, id }]);
      // Guidance needs reading time: errors with a next step stay up longer (with Fix buttons longer still).
      setTimeout(
        () => setToasts((prev) => prev.filter((x) => x.id !== id)),
        t.actions?.length ? 15000 : t.nextStep ? 9000 : 4000,
      );
    };
    return () => {
      pushToastFn = null;
    };
  }, []);
  return (
    <div className="fixed bottom-4 right-4 z-[100] flex flex-col gap-2 max-w-[calc(100vw-2rem)] w-96" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.tone === 'danger' ? 'alert' : 'status'}
          data-tone={t.tone}
          className="relative flex gap-3 rounded-2xl border border-slate-200/70 bg-white/95 px-4 py-3 pr-9 text-sm text-navy shadow-2xl backdrop-blur-xl animate-in fade-in slide-in-from-bottom-2 duration-200"
        >
          <span
            aria-hidden="true"
            className={cn(
              'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-bold text-white',
              t.tone === 'success' ? 'bg-emerald' : t.tone === 'danger' ? 'bg-red-500' : 'bg-electric',
            )}
          >
            {t.tone === 'success' ? '✓' : t.tone === 'danger' ? '!' : 'i'}
          </span>
          <div className="min-w-0 flex-1">
          {t.title && <div className="font-semibold">{t.title}</div>}
          <div className={t.title ? 'text-navy/80' : 'font-medium'}>{t.message}</div>
          {t.nextStep && <div className="mt-1 text-navy/60">{t.nextStep}</div>}
          {t.actions && t.actions.length > 0 && (
            <div className="mt-2 flex flex-wrap gap-2">
              {t.actions.map((a) => (
                <button
                  key={a.label}
                  type="button"
                  onClick={() => {
                    dismiss(t.id);
                    a.onClick();
                  }}
                  className="rounded-md bg-electric px-2.5 py-1 text-xs font-semibold text-white hover:brightness-110 focus:outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
                >
                  {a.label}
                </button>
              ))}
            </div>
          )}
          </div>
          <button
            type="button"
            onClick={() => dismiss(t.id)}
            aria-label="Dismiss notification"
            className="absolute right-2 top-2 rounded px-1 text-navy/35 hover:text-navy leading-none text-lg"
          >
            &times;
          </button>
        </div>
      ))}
    </div>
  );
}
