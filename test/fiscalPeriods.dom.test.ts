/**
 * Fiscal Periods: a reopened period can be closed again or removed from its row (gap audit
 * F42-07), in a browser window (test/dom/fiscalPeriods.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('fiscal periods in the browser', () => {
  it('a reopened period has Close again and Remove', async () => {
    expectAllPassed(await runDomFile('test/dom/fiscalPeriods.dom.tsx'));
  }, 180_000);
});
