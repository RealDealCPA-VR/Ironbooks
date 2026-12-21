/**
 * Gap audit F10-06 (batch B107): QuickMath in the amount fields of Transfers, Pay Bills, Vendor
 * Credits and Pay Liabilities, in a browser window (test/dom/gapfixB107QuickMath.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('QuickMath in the amount fields of more transaction forms', () => {
  it('a formula typed in an amount is worked out, shown and sent; text that is not a number is refused', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB107QuickMath.dom.tsx'));
  }, 240_000);
});
