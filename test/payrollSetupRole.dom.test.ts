/**
 * Gap audit F31-07: Payroll Setup loads each list on its own, so a role with only Payroll Set-up
 * or only Adjust Payroll Liabilities gets its tabs, in a browser window
 * (test/dom/payrollSetupRole.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Payroll Setup for a role with part of payroll, in the browser', () => {
  it('lists what the role may see, stays quiet about refused lists, still shows other failures', async () => {
    expectAllPassed(await runDomFile('test/dom/payrollSetupRole.dom.tsx'));
  }, 180_000);
});
