/**
 * Pure viewport-clamping math for floating hover tooltips (<Help>, <AmountExplain>) and
 * container-clamped chart hover callouts (app/reports/graphs).
 *
 * Keeps every tooltip strictly inside the viewport (or chart card) with automatic top/bottom
 * flipping so words never spill past their box or clip off-screen.
 */

export interface RectLike {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface TooltipPositionOptions {
  /** Preferred vertical placement relative to the trigger. */
  preferredSide: 'top' | 'bottom';
  /** Horizontal anchor relative to the trigger ('center' for <Help>, 'end' for numeric table cells). */
  align?: 'center' | 'start' | 'end';
  /** Measured or estimated tooltip width in pixels (default 288 = Tailwind w-72). */
  tooltipWidth?: number;
  /** Measured or estimated tooltip height in pixels (default 140). */
  tooltipHeight?: number;
  /** Gap between trigger and tooltip in pixels (default 8). */
  gap?: number;
  /** Minimum clearance from every viewport edge in pixels (default 8). */
  margin?: number;
}

export interface TooltipPosition {
  left: number;
  top: number;
  side: 'top' | 'bottom';
  /** Effective max-width budget in pixels (never exceeds viewport width minus 2*margin). */
  maxWidth: number;
}

/**
 * Compute viewport-clamped `position: fixed` coordinates for a tooltip anchored to `trigger`.
 * Automatically flips between `'top'` and `'bottom'` when the preferred side lacks room and the
 * opposite side has more room, and clamps both axes to `[margin, viewport - size - margin]`.
 */
export function computeTooltipPosition(
  trigger: RectLike,
  viewport: ViewportSize,
  opts: TooltipPositionOptions,
): TooltipPosition {
  const margin = opts.margin ?? 8;
  const gap = opts.gap ?? 8;
  const align = opts.align ?? 'center';
  const maxWidth = Math.max(0, viewport.width - margin * 2);
  const effectiveW = Math.min(opts.tooltipWidth ?? 288, maxWidth);
  const estH = Math.max(0, opts.tooltipHeight ?? 140);

  let rawLeft: number;
  if (align === 'end') {
    rawLeft = trigger.right - effectiveW;
  } else if (align === 'start') {
    rawLeft = trigger.left;
  } else {
    rawLeft = trigger.left + trigger.width / 2 - effectiveW / 2;
  }

  const maxLeft = Math.max(margin, viewport.width - effectiveW - margin);
  const left = Math.max(margin, Math.min(rawLeft, maxLeft));

  const spaceAbove = trigger.top - margin - gap;
  const spaceBelow = viewport.height - trigger.bottom - margin - gap;

  let side: 'top' | 'bottom' = opts.preferredSide;
  if (opts.preferredSide === 'top') {
    if (spaceAbove < estH && spaceBelow > spaceAbove) side = 'bottom';
  } else {
    if (spaceBelow < estH && spaceAbove > spaceBelow) side = 'top';
  }

  const rawTop = side === 'top' ? trigger.top - gap - estH : trigger.bottom + gap;
  const maxTop = Math.max(margin, viewport.height - estH - margin);
  const top = Math.max(margin, Math.min(rawTop, maxTop));

  return { left, top, side, maxWidth };
}

/**
 * Clamp a floating box horizontally inside a container of `containerWidth` pixels around
 * `anchorX` (e.g. a hovered bar's center X inside a chart card) so it never extends past the
 * card's left or right edge.
 */
export function clampInsideContainer(
  anchorX: number,
  tooltipWidth: number,
  containerWidth: number,
  margin = 8,
): number {
  const effectiveW = Math.min(tooltipWidth, Math.max(0, containerWidth - margin * 2));
  const rawLeft = anchorX - effectiveW / 2;
  const maxLeft = Math.max(margin, containerWidth - effectiveW - margin);
  return Math.max(margin, Math.min(rawLeft, maxLeft));
}
