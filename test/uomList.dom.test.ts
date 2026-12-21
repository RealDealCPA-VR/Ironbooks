/**
 * Units of Measure screen: says quantities are entered in the base unit while document lines take
 * no unit (gap audit F11-01, batch B001), in a browser window (test/dom/uomList.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('units of measure screen in the browser', () => {
  it('does not promise a conversion the forms do not make', async () => {
    expectAllPassed(await runDomFile('test/dom/uomList.dom.tsx'));
  }, 180_000);
});
