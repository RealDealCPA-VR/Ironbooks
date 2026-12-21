/**
 * Payroll Tax Forms greys out its four Download buttons without the Print right of Payroll Tax
 * Forms (gap audit F31-04), in a browser window (test/dom/payrollFormsPrintRight.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Payroll Tax Forms and the Print right in the browser', () => {
  it('greys out Download W-2, 941, 940 and W-3 without Payroll Tax Forms: Print', async () => {
    expectAllPassed(await runDomFile('test/dom/payrollFormsPrintRight.dom.tsx'));
  }, 180_000);
});
