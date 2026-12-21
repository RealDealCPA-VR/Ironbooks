/**
 * 1099 Worksheets: Print and Print all 1099-NEC open the 1099-NEC PDF (gap audit B007), in a
 * browser window (test/dom/print1099Nec.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('1099-NEC PDF from the 1099 worksheets in the browser', () => {
  it('Print on a vendor and Print all open the PDF route; nothing to print is said', async () => {
    const results = await runDomFile('test/dom/print1099Nec.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(3);
  }, 240_000);
});
