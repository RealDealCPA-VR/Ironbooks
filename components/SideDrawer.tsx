'use client';
/**
 * <SideDrawer> — accessible, portaled right-hand slide-over / dockable split drawer.
 *
 * Designed for side-by-side inspection alongside live reports, registers, and tables:
 *  - defaults to non-blocking docked mode so users can keep scrolling and clicking rows on the
 *    underlying report/register while inspecting and reclassifying transactions;
 *  - optional click-away backdrop (`backdrop={true}`);
 *  - Escape-to-close that respects `e.defaultPrevented` (so comboboxes/menus inside close first)
 *    and yields to any `<Modal>` stacked above it;
 *  - left-edge drag handle to resize smoothly (double-click to reset to default width);
 *  - fully light/dark themed via Ironbooks' CSS-variable Tailwind classes.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { CLOSE_DIALOG_EVENT } from '@/components/ui';
import { cn } from '@/lib/utils';

export const DRAWER_WIDTHS = {
  md: 460,
  lg: 540,
  xl: 680,
} as const;

export type SideDrawerWidth = keyof typeof DRAWER_WIDTHS | number;

const MIN_WIDTH = 380;
const MAX_WIDTH = 920;

export function resolveDrawerWidth(width: SideDrawerWidth = 'lg'): number {
  const px = typeof width === 'number' ? width : DRAWER_WIDTHS[width];
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(px)));
}

export interface SideDrawerProps {
  open: boolean;
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  /** Optional controls rendered in the top-right header next to the Close button. */
  headerActions?: React.ReactNode;
  footer?: React.ReactNode;
  children: React.ReactNode;
  /** Initial panel width ('md' = 460px, 'lg' = 540px, 'xl' = 680px, or pixel number). */
  width?: SideDrawerWidth;
  /** Allow dragging the left border to resize the drawer (default true). */
  resizable?: boolean;
  /** Show a click-away dimmed backdrop behind the drawer (default false for non-blocking dock). */
  backdrop?: boolean;
  className?: string;
}

export function SideDrawer({
  open,
  onClose,
  title,
  subtitle,
  headerActions,
  footer,
  children,
  width = 'lg',
  resizable = true,
  backdrop = false,
  className,
}: SideDrawerProps) {
  const titleId = React.useId();
  const defaultPx = resolveDrawerWidth(width);
  const [panelWidth, setPanelWidth] = React.useState(defaultPx);
  const [dragging, setDragging] = React.useState(false);
  const resizeCleanupRef = React.useRef<(() => void) | null>(null);
  const onCloseRef = React.useRef(onClose);
  onCloseRef.current = onClose;

  React.useEffect(() => {
    setPanelWidth(resolveDrawerWidth(width));
  }, [width]);

  // Clean up any active pointer-drag listeners if the drawer closes mid-drag or unmounts.
  React.useEffect(() => {
    if (!open) {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    }
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, [open]);

  // Escape-to-close (honoring e.defaultPrevented and yielding to any open Modal above us)
  // plus Ctrl+F4 / Window > Close Window via CLOSE_DIALOG_EVENT.
  React.useEffect(() => {
    if (!open) return;

    function hasModalAbove(): boolean {
      return Boolean(document.querySelector('[data-modal]'));
    }

    function onKeyDown(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || hasModalAbove()) return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    }

    function onCloseRequest(e: Event) {
      if (e.defaultPrevented || hasModalAbove()) return;
      e.preventDefault();
      onCloseRef.current();
    }

    document.addEventListener('keydown', onKeyDown);
    window.addEventListener(CLOSE_DIALOG_EVENT, onCloseRequest);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(CLOSE_DIALOG_EVENT, onCloseRequest);
    };
  }, [open]);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    if (!resizable) return;
    e.preventDefault();
    resizeCleanupRef.current?.();
    setDragging(true);
    const startX = e.clientX;
    const startW = panelWidth;

    function onMove(ev: PointerEvent) {
      const maxAllowed = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, window.innerWidth - 64));
      const next = Math.max(MIN_WIDTH, Math.min(maxAllowed, startW + (startX - ev.clientX)));
      setPanelWidth(Math.round(next));
    }

    function cleanup() {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('pointercancel', cleanup);
      if (resizeCleanupRef.current === cleanup) resizeCleanupRef.current = null;
    }

    resizeCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('pointercancel', cleanup);
  }

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <>
      {backdrop && (
        <div
          data-side-drawer-backdrop=""
          data-modal-backdrop=""
          className="fixed inset-x-0 bottom-0 top-[var(--titlebar-h,0px)] z-40 bg-black/25 backdrop-blur-[1px]"
          onClick={() => onCloseRef.current()}
        />
      )}
      <aside
        role="dialog"
        aria-modal={backdrop ? 'true' : 'false'}
        aria-labelledby={titleId}
        data-side-drawer=""
        style={{ width: `min(${panelWidth}px, 100vw)` }}
        className={cn(
          'fixed right-0 bottom-0 top-[var(--titlebar-h,0px)] z-40 flex flex-col border-l border-slate-200 bg-white text-navy shadow-2xl outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-electric/40',
          dragging ? 'select-none' : 'transition-[width] duration-100',
          className,
        )}
      >
        {/* Left-edge drag resize handle */}
        {resizable && (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize side panel"
            title="Drag to resize (double-click to reset)"
            onPointerDown={startResize}
            onDoubleClick={() => setPanelWidth(defaultPx)}
            className={cn(
              'absolute inset-y-0 -left-1.5 z-10 w-3 cursor-col-resize group flex items-center justify-center',
              dragging && 'bg-electric/15',
            )}
          >
            <span
              aria-hidden="true"
              className="h-10 w-1 rounded-full bg-slate-300/80 opacity-0 transition-opacity group-hover:opacity-100"
            />
          </div>
        )}

        {/* Header */}
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-200 bg-slate-50/70 px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="truncate text-base font-semibold text-navy">
              {title}
            </h2>
            {subtitle && <div className="mt-0.5 text-xs text-navy/55">{subtitle}</div>}
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerActions}
            <button
              type="button"
              data-shortcut="cancel"
              onClick={() => onCloseRef.current()}
              aria-label="Close panel"
              title="Close (Esc)"
              className="flex h-7 w-7 items-center justify-center rounded-full bg-slate-100 text-navy/55 transition-colors hover:bg-slate-200 hover:text-navy outline-none focus-visible:ring-4 focus-visible:ring-electric/25"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          </div>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-5 py-4">{children}</div>

        {/* Optional footer */}
        {footer && (
          <div className="shrink-0 border-t border-slate-200 bg-white px-5 py-3 flex flex-wrap items-center justify-between gap-2">
            {footer}
          </div>
        )}
      </aside>
    </>,
    document.body,
  );
}

export default SideDrawer;
