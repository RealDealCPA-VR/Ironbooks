/**
 * 1099 Worksheets: the warning for payments added in Bank Review without a vendor (gap audit
 * G16), in a browser window (test/dom/feed1099Warning.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('1099 worksheets in the browser', () => {
  it('payments added in Bank Review without a vendor are called out', async () => {
    const results = await runDomFile('test/dom/feed1099Warning.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(2);
  }, 240_000);
});
