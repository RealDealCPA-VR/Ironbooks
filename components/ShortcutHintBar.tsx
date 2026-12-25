'use client';

/**
 * Power Keyboard Shortcut Hint Bar (Pillar 4) — components/ShortcutHintBar.tsx
 *
 * Subtle, toggleable/dismissible bottom shortcut strip persisted in `localStorage`.
 * Hidden on print (`print-hidden`) so reports and registers print cleanly.
 */
import * as React from 'react';
import { Keyboard, X } from 'lucide-react';

export interface ShortcutHintItem {
  keys: string;
  label: string;
}

export interface ShortcutHintBarProps {
  hints: ReadonlyArray<ShortcutHintItem>;
  storageKey?: string;
  className?: string;
}

const DEFAULT_STORAGE_KEY = 'ib.shortcutHintBar.dismissed';

export function ShortcutHintBar({
  hints,
  storageKey = DEFAULT_STORAGE_KEY,
  className = '',
}: ShortcutHintBarProps) {
  const [dismissed, setDismissed] = React.useState(false);

  React.useEffect(() => {
    try {
      setDismissed(window.localStorage.getItem(storageKey) === '1');
    } catch {
      /* ignore private mode */
    }
  }, [storageKey]);

  function toggle(next: boolean) {
    setDismissed(next);
    try {
      window.localStorage.setItem(storageKey, next ? '1' : '0');
    } catch {
      /* ignore private mode */
    }
  }

  if (!hints.length) return null;

  if (dismissed) {
    return (
      <div className="print-hidden fixed bottom-3 right-4 z-30">
        <button
          type="button"
          onClick={() => toggle(false)}
          title="Show keyboard shortcut hints"
          aria-label="Show keyboard shortcut hints"
          className="inline-flex items-center gap-1.5 rounded-full border border-slate-200 bg-white/95 px-2.5 py-1 text-[11px] font-medium text-navy/60 shadow-sm backdrop-blur hover:border-electric/40 hover:text-electric transition-colors"
        >
          <Keyboard className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Keys</span>
        </button>
      </div>
    );
  }

  return (
    <div
      role="region"
      aria-label="Keyboard shortcuts"
      data-shortcut-hint-bar=""
      className={`print-hidden fixed bottom-3 right-4 z-30 max-w-[calc(100vw-2rem)] rounded-full border border-slate-200/90 bg-white/95 px-3 py-1.5 shadow-lg backdrop-blur flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-navy/70 ${className}`}
    >
      <Keyboard className="h-3.5 w-3.5 text-electric shrink-0" aria-hidden="true" />
      {hints.map((h) => (
        <span key={`${h.keys}-${h.label}`} className="inline-flex items-center gap-1 whitespace-nowrap">
          <kbd className="rounded border border-slate-200 bg-slate-50 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-navy">
            {h.keys}
          </kbd>
          <span>{h.label}</span>
        </span>
      ))}
      <button
        type="button"
        onClick={() => toggle(true)}
        title="Hide keyboard hint bar"
        aria-label="Hide keyboard hint bar"
        className="ml-1 rounded-full p-0.5 text-navy/40 hover:bg-slate-100 hover:text-navy transition-colors"
      >
        <X className="h-3 w-3" aria-hidden="true" />
      </button>
    </div>
  );
}

export default ShortcutHintBar;
