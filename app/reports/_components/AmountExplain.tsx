'use client';

/**
 * <AmountExplain> — one report amount that explains itself.
 *
 *  - Hover (after a short pause) or keyboard focus shows a tooltip: "Made of 12 transactions,
 *    largest $1,200.00 (Acme Corp, 03/14/2026)". The text is fetched lazily from
 *    /api/reports/drilldown/[report]?brief=1 the first time, then cached for the page.
 *  - Click / Enter follows `href` (the QuickZoom transaction list) or calls `onActivate` (open a
 *    single transaction). Escape closes the tooltip.
 *
 * The tooltip is portaled to `document.body` (position: fixed, z-[250]) with viewport clamping
 * and explicit `whitespace-normal break-words` so report table scroll containers, transforms, and
 * numeric `whitespace-nowrap` cells never clip it or make words spill outside the card. The
 * trigger points at it with aria-describedby while it is open.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import Link from 'next/link';
import { api, ApiError } from '@/lib/client';
import { explainNote, type CellDrilldown } from '@/lib/reports/drilldown';
import { computeTooltipPosition, type TooltipPosition } from '@/lib/tooltipPosition';

const cache = new Map<string, Promise<CellDrilldown>>();

/** Forget cached explanations (after the report re-runs, numbers may have changed). */
export function clearExplainCache() {
  cache.clear();
}

function fetchExplanation(url: string): Promise<CellDrilldown> {
  let p = cache.get(url);
  if (!p) {
    p = api.get<CellDrilldown>(url);
    cache.set(url, p);
    p.catch(() => cache.delete(url));
  }
  return p;
}

interface Tip {
  status: 'loading' | 'done' | 'error';
  text: string;
  note?: string;
}

export default function AmountExplain({
  children,
  href,
  onActivate,
  apiUrl,
  localText,
  hint,
  onNavigate,
  label,
  actionLabel,
}: {
  children: React.ReactNode;
  /** QuickZoom target (the transaction list behind the number). */
  href?: string;
  /** Instead of a link: open something in place (e.g. the transaction view). */
  onActivate?: () => void;
  /** Lazy explanation source. */
  apiUrl?: string;
  /** Explanation known on the client (no fetch). */
  localText?: string;
  /** Second line of the tooltip (what clicking does). */
  hint?: string;
  /** Called just before following `href` (the report saves its scroll position). */
  onNavigate?: () => void;
  /**
   * What the amount is, e.g. "Rent, Jan 2026". Screen readers hear it before the amount and the
   * action after it ("Rent, Jan 2026: $1,200.00. See the transactions behind this amount"); the
   * amount itself stays part of the accessible name.
   */
  label?: string;
  /** Optional custom screen-reader action suffix (defaults to drill-down / open transaction text). */
  actionLabel?: string;
}) {
  const id = useId();
  const ref = useRef<HTMLElement | null>(null);
  const bubbleRef = useRef<HTMLSpanElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<TooltipPosition | null>(null);
  const [tip, setTip] = useState<Tip | null>(null);

  const updatePosition = useCallback(() => {
    const el = ref.current;
    if (!el || typeof window === 'undefined') return;
    const r = el.getBoundingClientRect();
    const bubbleRect = bubbleRef.current?.getBoundingClientRect();
    const next = computeTooltipPosition(
      r,
      { width: window.innerWidth, height: window.innerHeight },
      {
        preferredSide: 'top',
        align: 'end',
        tooltipWidth: bubbleRect && bubbleRect.width > 0 ? bubbleRect.width : 288,
        tooltipHeight: bubbleRect && bubbleRect.height > 0 ? bubbleRect.height : 120,
      },
    );
    setPos((prev) =>
      prev && prev.left === next.left && prev.top === next.top && prev.side === next.side && prev.maxWidth === next.maxWidth
        ? prev
        : next,
    );
  }, []);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  useLayoutEffect(() => {
    if (!open || !tip) return;
    updatePosition();
  }, [open, tip, updatePosition]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener('scroll', close, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('resize', close);
    };
  }, [open]);

  const load = () => {
    if (localText) {
      setTip({ status: 'done', text: localText });
      return;
    }
    if (!apiUrl) return;
    setTip((t) => (t?.status === 'done' ? t : { status: 'loading', text: 'Adding up the transactions…' }));
    fetchExplanation(apiUrl)
      .then((d) => setTip({ status: 'done', text: d.explanation, note: explainNote(d) }))
      .catch((err) => setTip({ status: 'error', text: err instanceof ApiError ? err.message : 'Could not explain this amount.' }));
  };

  const show = (delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      const el = ref.current;
      if (!el) return;
      updatePosition();
      setOpen(true);
      load();
    }, delay);
  };
  const hide = () => {
    if (timer.current) clearTimeout(timer.current);
    setOpen(false);
  };

  const common = {
    onMouseEnter: () => show(300),
    onMouseLeave: hide,
    onFocus: () => show(0),
    onBlur: hide,
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Escape') hide();
    },
    'aria-describedby': open ? id : undefined,
    className:
      'rounded hover:text-electric hover:underline decoration-dotted underline-offset-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-electric/60',
  };

  const trigger = href ? (
    <Link
      href={href}
      ref={(el) => {
        ref.current = el;
      }}
      {...common}
      onClick={() => {
        hide();
        onNavigate?.();
      }}
    >
      {label && <span className="sr-only">{label}: </span>}
      {children}
      <span className="sr-only">. {actionLabel ?? 'See the transactions behind this amount'}</span>
    </Link>
  ) : (
    <button
      type="button"
      ref={(el) => {
        ref.current = el;
      }}
      {...common}
      onClick={() => {
        hide();
        onActivate?.();
      }}
    >
      {label && <span className="sr-only">{label}: </span>}
      {children}
      <span className="sr-only">. {actionLabel ?? 'Open this transaction'}</span>
    </button>
  );

  const bubble = open && pos && tip ? (
    <span
      ref={bubbleRef}
      id={id}
      role="tooltip"
      style={{ position: 'fixed', left: pos.left, top: pos.top }}
      className="fixed z-[250] w-72 max-w-[calc(100vw-16px)] whitespace-normal break-words rounded-xl border border-white/10 bg-contrast px-4 py-3 text-left text-xs font-normal normal-case tracking-normal leading-relaxed text-white shadow-xl print-hidden pointer-events-none"
    >
      <span className={`block ${tip.status === 'error' ? 'text-[#fecaca]' : 'text-white'}`}>{tip.text}</span>
      {tip.note && <span className="mt-1 block text-gold">{tip.note}</span>}
      {tip.status !== 'error' && (
        <span className="mt-1 block text-white/75">{hint ?? (href ? 'Click or press Enter to see them.' : 'Click or press Enter to open it.')}</span>
      )}
    </span>
  ) : null;

  return (
    <>
      {trigger}
      {bubble && (typeof document !== 'undefined' ? createPortal(bubble, document.body) : bubble)}
    </>
  );
}
