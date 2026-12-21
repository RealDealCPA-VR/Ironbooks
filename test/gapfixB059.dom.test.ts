/**
 * Gap audit batch B059 (F35-02): the past/future date warning and the beep on Pay Sales Tax, Pay
 * Liabilities, inventory adjustments and counts, Transfer Inventory and Build Assemblies, in a
 * browser window (test/dom/gapfixB059.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('date warnings and the beep on liability payments and inventory transactions', () => {
  it('a far-past date asks before saving, and a save beeps', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB059.dom.tsx'));
  }, 180_000);
});
