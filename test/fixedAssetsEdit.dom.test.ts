/**
 * Fixed Assets list: Edit, Make Inactive and Make Active (gap audit F48-02), in a browser window
 * (test/dom/fixedAssetsEdit.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('fixed assets list in the browser', () => {
  it('an asset can be edited, made inactive and made active again', async () => {
    expectAllPassed(await runDomFile('test/dom/fixedAssetsEdit.dom.tsx'));
  }, 180_000);
});
