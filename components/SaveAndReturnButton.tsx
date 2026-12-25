'use client';
/**
 * One-click "Save & Back to <Origin>" button for transaction forms opened via `?back=`.
 *
 * Uses `data-nav-ignore` (so form-change tracking ignores it) and `data-shortcut="save-return"`
 * (so FormShortcuts' Ctrl+S / Alt+A / Save & New never confuse it with the primary Save & Close
 * button). Renders nothing when the page was not opened with a valid `?back=` target.
 */
import * as React from 'react';
import { ArrowLeft } from 'lucide-react';
import { Button } from '@/components/ui';
import type { ReturnTarget } from '@/lib/returnNav';
import { useReturnTarget } from '@/lib/useReturnTarget';

export interface SaveAndReturnButtonProps {
  /** Pass an already-resolved ReturnTarget to avoid duplicate hook calls; otherwise reads `?back=`. */
  target?: ReturnTarget | null;
  onClick: () => void;
  loading?: boolean;
  disabled?: boolean;
  title?: string;
  size?: 'sm' | 'md';
}

export function SaveAndReturnButton({
  target,
  onClick,
  loading = false,
  disabled = false,
  title,
  size = 'md',
}: SaveAndReturnButtonProps) {
  const hookTarget = useReturnTarget();
  const resolved = target !== undefined ? target : hookTarget;
  if (!resolved) return null;
  return (
    <Button
      type="button"
      variant="secondary"
      size={size}
      data-nav-ignore
      data-shortcut="save-return"
      onClick={onClick}
      loading={loading}
      disabled={disabled}
      title={title ?? `Save changes and return (${resolved.label})`}
    >
      <ArrowLeft className="h-4 w-4" aria-hidden="true" /> {resolved.saveLabel}
    </Button>
  );
}

export default SaveAndReturnButton;
