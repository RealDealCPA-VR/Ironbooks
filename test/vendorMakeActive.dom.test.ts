/**
 * Vendor Center: Show inactive and Make Active on an inactive vendor (gap audit F37-05), in a
 * browser window (test/dom/vendorMakeActive.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('vendor center in the browser', () => {
  it('an inactive vendor shown by Show inactive can be made active again', async () => {
    expectAllPassed(await runDomFile('test/dom/vendorMakeActive.dom.tsx'));
  }, 180_000);
});
