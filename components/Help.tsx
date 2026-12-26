'use client';
/**
 * <Help term="ar" /> — a small "?" button that explains an accounting term in plain language.
 *
 * Accessible tooltip/disclosure: opens on hover, keyboard focus or click/tap; Escape closes;
 * the trigger has an aria-label ("What is Accounts Receivable (A/R)?") and points at the
 * bubble with aria-describedby while it is open. Definitions live in lib/glossary.ts; the
 * bubble links to the full entry on /help in a NEW window, so following it from inside a
 * modal form (journal entry, reconcile) never discards unsaved work.
 *
 *   <Label>Deposit to <Help term="undeposited-funds" /></Label>
 *   <Help term="ar">A/R</Help>   // renders the text with a dotted underline + the "?" icon
 *   <Help page="/invoices">What is this page?</Help>   // page help from lib/pageHelp.ts
 *
 * A page help with more points than fit a bubble (its `more`) adds "More about …", which opens the
 * Help window (components/ShortcutsHelp.tsx) on that help with the points listed.
 */
import * as React from 'react';
import { createPortal } from 'react-dom';
import { HelpCircle } from 'lucide-react';
import { GLOSSARY, glossaryAnchor, type GlossaryEntry, type GlossaryKey } from '@/lib/glossary';
import { pageHelpFor } from '@/lib/pageHelp';
import { openHelpWindow } from '@/components/ShortcutsHelp';
import { computeTooltipPosition, type TooltipPosition } from '@/lib/tooltipPosition';
import { cn } from '@/lib/utils';

const HOVER_CLOSE_DELAY_MS = 120;

function supportsPopoverApi(): boolean {
  return typeof HTMLElement !== 'undefined' && typeof HTMLElement.prototype.showPopover === 'function';
}

function samePosition(a: TooltipPosition | null, b: TooltipPosition): boolean {
  return Boolean(a && a.left === b.left && a.top === b.top && a.side === b.side && a.maxWidth === b.maxWidth);
}

export function Help({
  term,
  page,
  children,
  className,
  side = 'top',
}: {
  /** A glossary term… */
  term?: GlossaryKey;
  /** …or a page path: shows "What is this page?" help (lib/pageHelp.ts). */
  page?: string;
  /** Optional inline text shown before the icon (dotted underline). */
  children?: React.ReactNode;
  className?: string;
  /** Which side of the trigger the bubble opens on. */
  side?: 'top' | 'bottom';
}) {
  const pageEntry = page ? pageHelpFor(page) : null;
  const entry: GlossaryEntry = pageEntry
    ? {
        term: pageEntry.title,
        short: `${pageEntry.what} First: ${pageEntry.first}`,
        aliases: pageEntry.qb && pageEntry.qb !== pageEntry.title ? [pageEntry.qb] : undefined,
      }
    : term
      ? GLOSSARY[term]
      : { term: 'this', short: '' };
  const [open, setOpen] = React.useState(false);
  // Click "pins" the bubble open (touch devices have no hover); hover/focus show it transiently.
  const [pinned, setPinned] = React.useState(false);
  const [pos, setPos] = React.useState<TooltipPosition | null>(null);
  const id = React.useId();
  const wrapRef = React.useRef<HTMLSpanElement>(null);
  const bubbleRef = React.useRef<HTMLSpanElement>(null);
  const closeTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelClose = React.useCallback(() => {
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const containsNode = React.useCallback((node: Node | null): boolean => {
    return Boolean(node && (wrapRef.current?.contains(node) || bubbleRef.current?.contains(node)));
  }, []);

  const updatePosition = React.useCallback(() => {
    const anchor = wrapRef.current;
    if (!anchor || typeof window === 'undefined') return;
    const rect = anchor.getBoundingClientRect();
    const bubbleRect = bubbleRef.current?.getBoundingClientRect();
    const next = computeTooltipPosition(
      rect,
      { width: window.innerWidth, height: window.innerHeight },
      {
        preferredSide: side,
        align: 'center',
        tooltipWidth: bubbleRect && bubbleRect.width > 0 ? bubbleRect.width : 288,
        tooltipHeight: bubbleRect && bubbleRect.height > 0 ? bubbleRect.height : 140,
      },
    );
    setPos((prev) => (samePosition(prev, next) ? prev : next));
  }, [side]);

  const openHover = React.useCallback(() => {
    cancelClose();
    updatePosition();
    setOpen(true);
  }, [cancelClose, updatePosition]);

  const scheduleClose = React.useCallback(() => {
    if (pinned) return;
    cancelClose();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setOpen(false);
    }, HOVER_CLOSE_DELAY_MS);
  }, [cancelClose, pinned]);

  React.useEffect(() => () => cancelClose(), [cancelClose]);

  const useTopLayer = open && supportsPopoverApi();

  // Promote to the browser's Top Layer via Popover API when supported (escaping overflow-hidden,
  // transforms, backdrop-blur, and stacking contexts while preserving Modal Tab order and DOM
  // parent queries), then measure the real bubble dimensions for pixel-accurate clamping.
  React.useLayoutEffect(() => {
    if (!open) return;
    const el = bubbleRef.current;
    if (el && useTopLayer) {
      try {
        if (!el.matches(':popover-open')) el.showPopover();
      } catch {
        /* ignore if detached or unsupported */
      }
    }
    updatePosition();
    return () => {
      if (el && useTopLayer) {
        try {
          if (el.matches(':popover-open')) el.hidePopover();
        } catch {
          /* ignore if already hidden or detached */
        }
      }
    };
  }, [open, useTopLayer, updatePosition, entry.term, entry.short]);

  React.useEffect(() => {
    if (!open) return;
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        // Close the bubble without also closing an enclosing modal.
        e.preventDefault();
        e.stopPropagation();
        cancelClose();
        setOpen(false);
        setPinned(false);
      }
    }
    function onDown(e: MouseEvent) {
      if (!containsNode(e.target as Node | null)) {
        cancelClose();
        setOpen(false);
        setPinned(false);
      }
    }
    function onScroll() {
      if (!pinned) {
        cancelClose();
        setOpen(false);
        return;
      }
      const rect = wrapRef.current?.getBoundingClientRect();
      if (
        !rect ||
        rect.bottom < 0 ||
        rect.top > window.innerHeight ||
        rect.right < 0 ||
        rect.left > window.innerWidth
      ) {
        setOpen(false);
        setPinned(false);
        return;
      }
      updatePosition();
    }
    function onResize() {
      updatePosition();
    }
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('mousedown', onDown);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [open, pinned, cancelClose, containsNode, updatePosition]);

  if (page && !pageEntry) return children ? <>{children}</> : null;

  const handleBlur = (e: React.FocusEvent) => {
    // Keep open while focus moves into or within the bubble ("More about …" / "Learn more").
    if (!pinned && !containsNode(e.relatedTarget as Node | null)) {
      cancelClose();
      setOpen(false);
    }
  };

  const bubble = open ? (
    <span
      ref={bubbleRef}
      id={id}
      role="tooltip"
      popover={useTopLayer ? 'manual' : undefined}
      onMouseEnter={openHover}
      onMouseLeave={scheduleClose}
      onClick={(e) => e.stopPropagation()}
      style={{
        position: 'fixed',
        inset: 'auto',
        margin: 0,
        left: pos ? pos.left : -9999,
        top: pos ? pos.top : -9999,
      }}
      className="block fixed inset-auto m-0 z-[250] w-72 max-w-[calc(100vw-16px)] overflow-visible whitespace-normal break-words rounded-xl border border-white/10 bg-contrast px-4 py-3 text-left text-xs font-normal normal-case tracking-normal leading-relaxed text-white shadow-xl print-hidden"
    >
      <span className="block font-semibold text-sm mb-1">{entry.term}</span>
      <span className="block text-white/90">{entry.short}</span>
      {pageEntry?.qb && pageEntry.qb !== pageEntry.title && (
        <span className="mt-1 block text-white/75">QuickBooks calls this &ldquo;{pageEntry.qb}&rdquo;.</span>
      )}
      {/* A page help with more points than a bubble holds (lib/pageHelp.ts `more`): the Help
          window lists them, opened on this help (a tab's own help has no address F1 knows). */}
      {page && pageEntry?.more && pageEntry.more.length > 0 && (
        <button
          type="button"
          data-help-more-open=""
          className="mt-2 mr-3 inline-block font-semibold text-sky-300 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60 rounded"
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            cancelClose();
            setOpen(false);
            setPinned(false);
            openHelpWindow('page', page);
          }}
          onBlur={handleBlur}
        >
          More about {entry.term}
        </button>
      )}
      <a
        href={term && !pageEntry ? `/help#${glossaryAnchor(term)}` : '/help'}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={
          pageEntry
            ? 'Open Help (opens in a new window)'
            : `Learn more about ${entry.term} (opens in a new window)`
        }
        className="mt-2 inline-block font-semibold text-sky-300 hover:underline outline-none focus-visible:ring-2 focus-visible:ring-sky-300/60 rounded"
        onBlur={handleBlur}
      >
        Learn more
      </a>
    </span>
  ) : null;

  return (
    <span
      ref={wrapRef}
      className={cn('relative inline-flex items-center gap-1 align-middle', className)}
      onMouseEnter={openHover}
      onMouseLeave={scheduleClose}
    >
      {children && (
        <span className="underline decoration-dotted decoration-navy/30 underline-offset-2">
          {children}
        </span>
      )}
      <button
        type="button"
        aria-label={pageEntry ? `What is the ${entry.term} page?` : `What is ${entry.term}?`}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onFocus={() => {
          cancelClose();
          updatePosition();
          setOpen(true);
        }}
        onBlur={handleBlur}
        onClick={(e) => {
          // Inside a <label>, a click would otherwise focus/toggle the labelled control.
          e.preventDefault();
          e.stopPropagation();
          cancelClose();
          const next = !pinned;
          setPinned(next);
          if (next) updatePosition();
          setOpen(next);
        }}
        className="inline-flex h-4 w-4 items-center justify-center rounded-full text-navy/40 hover:text-electric focus-visible:text-electric outline-none focus-visible:ring-2 focus-visible:ring-electric/40"
      >
        <HelpCircle className="h-4 w-4" aria-hidden="true" />
      </button>
      {bubble && (useTopLayer || typeof document === 'undefined' ? bubble : createPortal(bubble, document.body))}
    </span>
  );
}

export default Help;
