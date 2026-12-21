/**
 * Gap audit F10-06 (batch B107): "calculator wired into all transaction forms" (TODO.md) was not
 * true of these screens: their money fields were plain number boxes, which throw a typed formula
 * away. They are AmountInput now (QuickMath worked out on Tab / Enter, components/ui.tsx). This
 * reads the page sources: each money field named here is an AmountInput, and no number box left
 * on these screens is a money field (quantities and exchange rates stay number boxes on purpose:
 * QuickMath rounds its result to cents). The behaviour itself is driven in a browser window by
 * test/gapfixB107QuickMath.dom.test.ts.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

/** The JSX tag of the element whose attributes hold `marker` (the last "<Tag" before it). */
function tagHolding(src: string, marker: string, from = 0): string | null {
  const at = src.indexOf(marker, from);
  if (at < 0) return null;
  const before = src.slice(0, at);
  const m = /<([A-Za-z][\w.]*)(?![\s\S]*<[A-Za-z])/.exec(before);
  return m ? m[1] : null;
}

/** Every element opened with type="number": its whole opening tag text. */
function numberBoxes(src: string): string[] {
  const out: string[] = [];
  let i = src.indexOf('type="number"');
  while (i >= 0) {
    const start = src.lastIndexOf('<', i);
    const end = src.indexOf('/>', i);
    out.push(src.slice(start, end));
    i = src.indexOf('type="number"', i + 1);
  }
  return out;
}

const SCREENS: Record<string, string[]> = {
  'app/transfers/page.tsx': ['id="tr-amount"', 'id="tr-to-amount"', 'id="tr-home"'],
  'app/pay-bills/page.tsx': [
    'aria-label={`Credit applied to bill ',
    'aria-label={`Discount on bill ',
    'aria-label={`Amount to pay on bill ',
    'aria-label={`Credit applied to ${j.ref}',
    'aria-label={`Amount to pay on ${j.ref}',
    'aria-label={`Amount paid on bill ',
  ],
  'app/vendor-credits/page.tsx': [
    'aria-label={`Expense line ${idx + 1} amount`}',
    'aria-label="Cost"',
    'aria-label="Amount"',
    'id="apply-amount"',
    'id="vc-refund-amt"',
  ],
  'app/pay-liabilities/page.tsx': ['id="amount"', 'aria-label={`Amount to pay for '],
  'app/landed-cost/page.tsx': ['id="lc-amount"'],
  'app/expense-reports/page.tsx': ['id={`nr-amt-${idx}`}'],
  'app/item-receipts/page.tsx': ['aria-label={`Line ${idx + 1} cost each`}'],
  'app/receive-bill/page.tsx': ['aria-label={`Bill unit cost for '],
};

describe('QuickMath in the money fields of these transaction forms', () => {
  for (const [file, markers] of Object.entries(SCREENS)) {
    it(`${file}: every money field is an AmountInput`, () => {
      const src = read(file);
      expect(src).toMatch(/\bAmountInput,/);
      for (const marker of markers) {
        expect(src.includes(marker), `${file} has the field ${marker}`).toBe(true);
        expect(tagHolding(src, marker), `${file}: ${marker}`).toBe('AmountInput');
      }
    });

    it(`${file}: no number box left there is a money field`, () => {
      for (const box of numberBoxes(read(file))) {
        expect(box, `${file}: a money field is still a number box`).not.toMatch(/amount|amt|cost|price/i);
      }
    });
  }
});
