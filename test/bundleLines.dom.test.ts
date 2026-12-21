/**
 * A bundle (group) item becomes its parts on every sales form, not only the invoice (gap audit
 * G12), in a browser window (test/dom/bundleLines.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('bundle items on the sales forms in the browser', () => {
  it('a bundle becomes one line per part on the shared grid, the sales receipt and the credit memo', async () => {
    const results = await runDomFile('test/dom/bundleLines.dom.tsx');
    expectAllPassed(results);
    expect(results.map((r) => r.name)).toEqual([
      'Estimate / sales order grid: a bundle becomes one line per part',
      'Estimate / sales order grid: a bundle with no parts stays one plain line and says so',
      'Sales receipt: a bundle becomes one line per part',
      'Credit memo: a bundle becomes one line per part',
    ]);
  }, 240_000);
});
