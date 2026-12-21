/**
 * Pay Bills for several vendors (gap audit F37-06), in a browser window
 * (test/dom/payBillsAllVendors.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Pay Bills with All vendors in the browser', () => {
  it('lists every vendor’s bills and writes one payment per vendor', async () => {
    expectAllPassed(await runDomFile('test/dom/payBillsAllVendors.dom.tsx'));
  }, 180_000);
});
