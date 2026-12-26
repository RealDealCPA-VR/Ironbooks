/**
 * Hover tooltip wrapping, viewport clamping, and light/dark readability guards.
 *
 * Prevents regression of the bug where tooltips nested inside `whitespace-nowrap` cells/headers
 * (e.g. AppShell's "What is this page?" bar, Chart of Accounts "Tax form" label, or report
 * `<td class="whitespace-nowrap">` amounts) inherited `white-space: nowrap` and spilled white
 * text past their `bg-contrast` card (making text invisible in Light Mode), or clipped inside
 * `overflow-hidden` / `overflow-auto` / transformed cards.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { clampInsideContainer, computeTooltipPosition } from '@/lib/tooltipPosition';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

function walkTsx(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue;
      walkTsx(p, out);
    } else if (/\.tsx$/.test(ent.name) && !/\.test\.tsx$/.test(ent.name)) {
      out.push(p);
    }
  }
  return out;
}

describe('Help & AmountExplain tooltip hardening', () => {
  it('components/Help.tsx resets whitespace, wraps long words, clamps to viewport, and uses Top Layer + createPortal fallback', () => {
    const src = read('components/Help.tsx');
    expect(src).toContain('whitespace-normal');
    expect(src).toContain('break-words');
    expect(src).toContain('max-w-[calc(100vw-16px)]');
    expect(src).toContain('border-white/10');
    expect(src).toContain('z-[250]');
    expect(src).toContain('createPortal');
    expect(src).toContain('computeTooltipPosition');
    expect(src).toContain('showPopover');
    expect(src).toContain("inset: 'auto'");
    expect(src).toContain('margin: 0');
    expect(src).toContain('role="tooltip"');
  });

  it('app/reports/_components/AmountExplain.tsx resets whitespace, wraps words, portals to document.body, and clamps to viewport', () => {
    const src = read('app/reports/_components/AmountExplain.tsx');
    expect(src).toContain('whitespace-normal');
    expect(src).toContain('break-words');
    expect(src).toContain('max-w-[calc(100vw-16px)]');
    expect(src).toContain('border-white/10');
    expect(src).toContain('z-[250]');
    expect(src).toContain('createPortal');
    expect(src).toContain('document.body');
    expect(src).toContain('computeTooltipPosition');
    expect(src).toContain('role="tooltip"');
    // Error text on dark bg-contrast must not use auto-inverting text-red-200 (dark maroon in dark mode).
    expect(src).not.toContain('text-red-200');
  });

  it('app/reports/graphs/page.tsx clamps its hover bar tooltip inside the chart card', () => {
    const src = read('app/reports/graphs/page.tsx');
    expect(src).toContain('clampInsideContainer');
    expect(src).toContain('role="tooltip"');
    expect(src).toContain('whitespace-normal');
    expect(src).toContain('break-words');
    expect(src).toContain('max-w-[calc(100%-16px)]');
  });
});

/**
 * Extract the full JSX opening tag surrounding `at` (skipping nested `{ ... }` expressions and
 * quoted strings so arrow functions like `onClick={(e) => ...}` or comparisons inside `style={{...}}`
 * never terminate the tag early).
 */
function extractOpeningTag(src: string, at: number): string {
  const start = src.lastIndexOf('<', at);
  if (start < 0) return '';
  let depth = 0;
  let quote: string | null = null;
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      if (depth > 0) depth--;
    } else if (ch === '>' && depth === 0) {
      return src.slice(start, i + 1);
    }
  }
  return '';
}

describe('Repo-wide role="tooltip" guard', () => {
  it('every role="tooltip" across components/** and app/** explicitly sets whitespace-normal and break-words', () => {
    const files = [...walkTsx(path.join(ROOT, 'components')), ...walkTsx(path.join(ROOT, 'app'))];
    const found: string[] = [];
    const offenders: string[] = [];

    for (const file of files) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      const re = /role=["']tooltip["']/g;
      let match: RegExpExecArray | null;
      while ((match = re.exec(src)) !== null) {
        found.push(rel);
        const openingTag = extractOpeningTag(src, match.index);
        const missing: string[] = [];
        if (!openingTag.includes('whitespace-normal')) missing.push('whitespace-normal');
        if (!openingTag.includes('break-words')) missing.push('break-words');
        if (missing.length > 0) {
          const line = src.slice(0, match.index).split('\n').length;
          offenders.push(`${rel}:${line} missing ${missing.join(', ')}`);
        }
      }
    }

    expect(found.length).toBeGreaterThanOrEqual(3);
    expect(offenders).toEqual([]);
  });
});

describe('computeTooltipPosition viewport clamping and flipping', () => {
  const desktop = { width: 1440, height: 900 };

  it('centers above the trigger when plenty of room exists', () => {
    const pos = computeTooltipPosition(
      { left: 700, right: 716, top: 400, bottom: 416, width: 16, height: 16 },
      desktop,
      { preferredSide: 'top', align: 'center', tooltipWidth: 288, tooltipHeight: 120 },
    );
    expect(pos.side).toBe('top');
    expect(pos.left).toBe(564); // 708 - 144
    expect(pos.top).toBe(272); // 400 - 8 - 120
    expect(pos.left + 288).toBeLessThanOrEqual(desktop.width - 8);
  });

  it('clamps left edge when trigger is near the left side of the viewport', () => {
    const pos = computeTooltipPosition(
      { left: 4, right: 20, top: 300, bottom: 316, width: 16, height: 16 },
      desktop,
      { preferredSide: 'bottom', align: 'center', tooltipWidth: 288, tooltipHeight: 120 },
    );
    expect(pos.left).toBe(8);
    expect(pos.side).toBe('bottom');
    expect(pos.top).toBe(324); // 316 + 8
  });

  it('clamps right edge when trigger is near the right side of the viewport', () => {
    const pos = computeTooltipPosition(
      { left: 1412, right: 1428, top: 300, bottom: 316, width: 16, height: 16 },
      desktop,
      { preferredSide: 'top', align: 'center', tooltipWidth: 288, tooltipHeight: 120 },
    );
    expect(pos.left).toBe(1440 - 288 - 8);
    expect(pos.left + 288).toBe(1432);
  });

  it('flips from top to bottom when trigger is near the top edge', () => {
    const pos = computeTooltipPosition(
      { left: 600, right: 616, top: 40, bottom: 56, width: 16, height: 16 },
      desktop,
      { preferredSide: 'top', align: 'center', tooltipWidth: 288, tooltipHeight: 120 },
    );
    expect(pos.side).toBe('bottom');
    expect(pos.top).toBe(64); // 56 + 8
  });

  it('flips from bottom to top when trigger is near the bottom edge', () => {
    const pos = computeTooltipPosition(
      { left: 600, right: 616, top: 840, bottom: 856, width: 16, height: 16 },
      desktop,
      { preferredSide: 'bottom', align: 'center', tooltipWidth: 288, tooltipHeight: 120 },
    );
    expect(pos.side).toBe('top');
    expect(pos.top).toBe(712); // 840 - 8 - 120
    expect(pos.top + 120).toBeLessThanOrEqual(840 - 8);
  });

  it('clamps cleanly inside a narrow viewport smaller than the nominal w-72 width', () => {
    const narrow = { width: 240, height: 500 };
    const pos = computeTooltipPosition(
      { left: 200, right: 216, top: 200, bottom: 216, width: 16, height: 16 },
      narrow,
      { preferredSide: 'top', align: 'center', tooltipWidth: 288, tooltipHeight: 140 },
    );
    expect(pos.maxWidth).toBe(224);
    expect(pos.left).toBe(8);
    expect(pos.left + pos.maxWidth).toBe(232);
  });

  it('clamps vertically inside a short viewport so the tooltip never goes above y=8', () => {
    const shortVp = { width: 800, height: 180 };
    const pos = computeTooltipPosition(
      { left: 300, right: 316, top: 90, bottom: 106, width: 16, height: 16 },
      shortVp,
      { preferredSide: 'top', align: 'center', tooltipWidth: 288, tooltipHeight: 140 },
    );
    expect(pos.top).toBeGreaterThanOrEqual(8);
    expect(pos.top + 140).toBeLessThanOrEqual(shortVp.height - 8);
  });

  it('right-aligns numeric table cell tooltips (align: "end") and clamps near left edge', () => {
    const normal = computeTooltipPosition(
      { left: 500, right: 580, top: 300, bottom: 320, width: 80, height: 20 },
      desktop,
      { preferredSide: 'top', align: 'end', tooltipWidth: 288, tooltipHeight: 100 },
    );
    expect(normal.left).toBe(580 - 288);

    const nearLeft = computeTooltipPosition(
      { left: 10, right: 90, top: 300, bottom: 320, width: 80, height: 20 },
      desktop,
      { preferredSide: 'top', align: 'end', tooltipWidth: 288, tooltipHeight: 100 },
    );
    expect(nearLeft.left).toBe(8);
  });
});

describe('clampInsideContainer for chart hover tooltips', () => {
  it('keeps leftmost, centered, and rightmost bar callouts inside the card bounds', () => {
    // Leftmost bar
    expect(clampInsideContainer(30, 200, 760, 8)).toBe(8);
    // Middle bar
    expect(clampInsideContainer(380, 200, 760, 8)).toBe(280);
    // Rightmost bar: never spills past 760 - 8
    const rightLeft = clampInsideContainer(730, 200, 760, 8);
    expect(rightLeft).toBe(552);
    expect(rightLeft + 200).toBeLessThanOrEqual(760 - 8);
    // Narrow container
    expect(clampInsideContainer(150, 240, 220, 8)).toBe(8);
  });
});
