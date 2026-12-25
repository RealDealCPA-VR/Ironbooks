'use client';
/**
 * QuickBooks' transaction-window toolbar for a form (Create Invoices, Enter Bills, Write Checks):
 *
 *   ◄ Previous  Next ►   Revert / Clear   Journal
 *
 *  - Previous / Next (Alt+P / Alt+N): the saved transaction before / after this one; from a new,
 *    blank form, Previous opens the latest one, as in QB.
 *  - Revert (Alt+R) puts a saved transaction back as it was saved; Clear empties a new one.
 *  - Journal (Ctrl+Y; Ctrl+H for its history) shows the journal entry the transaction posted.
 *
 * Moving away from changes you have not saved asks first ("Discard your changes?"). Changes are
 * noticed by comparing the form's fields with how they were just before the first edit
 * (trackFormChanges in components/ui.tsx — the same tracker the dialog's Esc question uses), so
 * every form gets this without tracking its own state.
 *
 * The buttons carry data-shortcut="prev|next|revert" (components/FormShortcuts.tsx presses them);
 * the toolbar carries data-source-ref, which Ctrl+Y / Ctrl+H use (components/KeyboardCommands.tsx).
 */
import * as React from 'react';
import { BookOpen, ChevronLeft, ChevronRight, RotateCcw } from 'lucide-react';
import { Button, ConfirmDialog, trackFormChanges } from '@/components/ui';
import { AccessKeyText } from '@/components/AccessKey';

/** The form's field values as one string (components/ui.tsx; also used by components/ErrorFixPanel). */
export { fieldSnapshot } from '@/components/ui';

/** Window event asking components/KeyboardCommands.tsx to show a transaction's journal entry. */
export const SHOW_JOURNAL_EVENT = 'ib:show-journal';

export interface TransactionNavProps {
  /** "invoice:<id>" of the saved transaction in the form; null on a new one. */
  sourceRef: string | null;
  /** Direct journal entry UUID (for manual journal entries / transfers with no sourceRef lookup). */
  journalEntryId?: string | null;
  /** Open the previous / next saved transaction; null when there is none. */
  onPrevious: (() => void) | null;
  onNext: (() => void) | null;
  /** Put the form back (saved transaction) or empty it (new one). */
  onRevert: () => void;
  /** Changes when a different transaction (or a fresh blank form) is loaded: re-reads the fields. */
  loadKey: string;
}

/**
 * The same question for a page's own controls that replace what is in the form: a list row's
 * Edit, "Cancel edit". `askFirst(scope, fn)` runs `fn` at once when the form in `scope` is
 * unchanged, and after "Discard changes" when it is not; render `dialog` once on the page.
 * (The form's toolbar must be mounted: it starts the change tracking.)
 */
export function useDiscardGuard(): { askFirst: (scope: HTMLElement | null, fn: () => void) => void; dialog: React.ReactNode } {
  const [pending, setPending] = React.useState<(() => void) | null>(null);
  const askFirst = React.useCallback((scope: HTMLElement | null, fn: () => void) => {
    if (scope && trackFormChanges(scope).changed()) setPending(() => fn);
    else fn();
  }, []);
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      title="Discard your changes?"
      message="You have changed this transaction and not saved it. Leave it without saving the changes?"
      confirmLabel="Discard changes"
      tone="danger"
      onConfirm={() => {
        const fn = pending;
        setPending(null);
        fn?.();
      }}
      onClose={() => setPending(null)}
    />
  );
  return { askFirst, dialog };
}

export function TransactionNav({ sourceRef, journalEntryId, onPrevious, onNext, onRevert, loadKey }: TransactionNavProps) {
  const ref = React.useRef<HTMLDivElement>(null);
  const [pending, setPending] = React.useState<(() => void) | null>(null);

  const scope = () => (ref.current?.closest('[role="dialog"], form, [data-shortcut-scope]') as HTMLElement | null) ?? null;

  // A different transaction (or a fresh blank form) is in the form: it starts out unchanged.
  React.useEffect(() => {
    const s = scope();
    if (s) trackFormChanges(s).reset();
  }, [loadKey]);

  const changed = () => {
    const s = scope();
    return s ? trackFormChanges(s).changed() : false;
  };
  const guard = (fn: (() => void) | null) => () => {
    if (!fn) return;
    if (changed()) setPending(() => fn);
    else fn();
  };

  const editing = Boolean(sourceRef || journalEntryId);
  return (
    <div
      ref={ref}
      data-source-ref={sourceRef ?? undefined}
      data-journal-entry={journalEntryId ?? undefined}
      data-nav-ignore
      className="flex flex-wrap items-center gap-1"
    >
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-shortcut="prev"
        aria-keyshortcuts="Alt+P"
        disabled={!onPrevious}
        onClick={guard(onPrevious)}
        title="Previous transaction (Alt+P)"
      >
        <ChevronLeft className="h-4 w-4" aria-hidden /> <AccessKeyText text="Previous" accessKey="p" />
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-shortcut="next"
        aria-keyshortcuts="Alt+N"
        disabled={!onNext}
        onClick={guard(onNext)}
        title="Next transaction (Alt+N)"
      >
        <AccessKeyText text="Next" accessKey="n" /> <ChevronRight className="h-4 w-4" aria-hidden />
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-shortcut="revert"
        aria-keyshortcuts="Alt+R"
        onClick={guard(onRevert)}
        title={editing ? 'Put this transaction back as it was saved (Alt+R)' : 'Clear the form (Alt+R)'}
      >
        <RotateCcw className="h-4 w-4" aria-hidden /> <AccessKeyText text={editing ? 'Revert' : 'Clear'} accessKey="r" />
      </Button>
      {editing && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          aria-keyshortcuts="Control+Y"
          onClick={() =>
            window.dispatchEvent(
              new CustomEvent(SHOW_JOURNAL_EVENT, {
                detail: { sourceRef, entryId: journalEntryId ?? undefined, focus: 'journal' },
              }),
            )
          }
          title={
            journalEntryId && !sourceRef
              ? 'Transaction History & Journal details (Ctrl+Y / Ctrl+H)'
              : 'Transaction Journal: the journal entry this transaction posted (Ctrl+Y)'
          }
        >
          {journalEntryId && !sourceRef ? (
            <>
              <BookOpen className="h-4 w-4" aria-hidden /> History
            </>
          ) : (
            <>
              <BookOpen className="h-4 w-4" aria-hidden /> Journal
            </>
          )}
        </Button>
      )}
      <ConfirmDialog
        open={pending !== null}
        title="Discard your changes?"
        message="You have changed this transaction and not saved it. Leave it without saving the changes?"
        confirmLabel="Discard changes"
        tone="danger"
        onConfirm={() => {
          const fn = pending;
          setPending(null);
          fn?.();
        }}
        onClose={() => setPending(null)}
      />
    </div>
  );
}

export default TransactionNav;

/**
 * Order of two document numbers as people read them: "999" before "1000", "INV-99" before
 * "INV-100" (plain text order put check 1000 before 999, so Previous / Next on a day's checks
 * jumped around). Blank numbers come first.
 */
export function compareDocNumbers(a: string | number | null | undefined, b: string | number | null | undefined): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a ?? '').localeCompare(String(b ?? ''), undefined, { numeric: true, sensitivity: 'base' });
}

/**
 * The saved transactions before / after `currentId` in date order (then `tieBreak`), for
 * TransactionNav's Previous / Next. With no current one (a new, blank form) Previous is the latest.
 */
export function useAdjacentTransactions<T extends { id: string }>(
  items: T[],
  currentId: string | null,
  date: (t: T) => string,
  tieBreak: (t: T) => string | number = () => 0,
): { prev: T | null; next: T | null } {
  return React.useMemo(() => {
    const ordered = [...items].sort((a, b) => {
      const d = date(a).localeCompare(date(b));
      if (d) return d;
      return compareDocNumbers(tieBreak(a), tieBreak(b));
    });
    if (!currentId) return { prev: ordered[ordered.length - 1] ?? null, next: null };
    const i = ordered.findIndex((t) => t.id === currentId);
    return { prev: i > 0 ? ordered[i - 1] : null, next: i >= 0 && i < ordered.length - 1 ? ordered[i + 1] : null };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, currentId]);
}
