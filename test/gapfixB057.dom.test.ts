/**
 * Gap audit batch B057 (F35-01): "Warn me when a transaction has no class" on sales receipts,
 * credit memos, estimates, vendor credits and purchase orders, in a browser window
 * (test/dom/gapfixB057.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('the no-class warning on the forms with no Fix panel', () => {
  it('sales receipts, credit memos, estimates, vendor credits and purchase orders ask before saving with no class', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB057.dom.tsx'));
  }, 180_000);
});
