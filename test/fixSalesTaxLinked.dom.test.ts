/**
 * Fix Incorrectly Recorded Sales Tax: linked lines are listed and can be unlinked (gap audit B047,
 * F53-05), in a browser window (test/dom/fixSalesTaxLinked.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('fix incorrectly recorded sales tax in the browser', () => {
  it('a linked line is listed and can be unlinked', async () => {
    expectAllPassed(await runDomFile('test/dom/fixSalesTaxLinked.dom.tsx'));
  }, 180_000);
});
