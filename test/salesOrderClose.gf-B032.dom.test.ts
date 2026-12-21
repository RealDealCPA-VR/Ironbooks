/**
 * Sales orders: Close Order on the list row and in the open form (gap audit F36-04), in a browser
 * window (test/dom/salesOrderClose.gf-B032.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('sales order Close Order in the browser', () => {
  it('a partly invoiced order is closed from its row and from its form, after a question', async () => {
    expectAllPassed(await runDomFile('test/dom/salesOrderClose.gf-B032.dom.tsx'));
  }, 180_000);
});
