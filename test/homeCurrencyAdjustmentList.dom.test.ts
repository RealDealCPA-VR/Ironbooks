/**
 * Home Currency Adjustment: the "save these rates to the currency list" tick box is sent with the
 * post (gap audit F57-10), in a browser window (test/dom/homeCurrencyAdjustmentList.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('home currency adjustment in the browser', () => {
  it('sends whether to save the rates to the currency list', async () => {
    expectAllPassed(await runDomFile('test/dom/homeCurrencyAdjustmentList.dom.tsx'));
  }, 180_000);
});
