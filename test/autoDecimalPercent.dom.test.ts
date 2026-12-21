/**
 * Automatic decimal point leaves rates and quantities alone (review C1), in a browser window
 * (test/dom/autoDecimalPercent.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('automatic decimal point on rate and quantity fields', () => {
  it('a percentage and a quantity keep what was typed; amounts get the decimal point', async () => {
    expectAllPassed(await runDomFile('test/dom/autoDecimalPercent.dom.tsx'));
  }, 180_000);
});
