/**
 * Billable mileage on the new invoice's Time/Costs list (gap audit B301, F48-05 / F49-05), in a
 * browser window (test/dom/invoiceMileage.gf-B301.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('invoice Time/Costs list in the browser', () => {
  it('offers a billable trip and sends it when ticked', async () => {
    expectAllPassed(await runDomFile('test/dom/invoiceMileage.gf-B301.dom.tsx'));
  }, 180_000);
});
