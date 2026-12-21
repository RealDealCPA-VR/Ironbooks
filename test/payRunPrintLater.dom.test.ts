/**
 * Gap audit batch B221 in a browser window (test/dom/payRunPrintLater.dom.tsx): "Print later" on
 * Pay Runs and on the Run Payroll window of Employees sends the paychecks to Print Checks.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Print later on Pay Runs and Run Payroll in the browser', () => {
  it('the box is sent with the run and the post, and the screens say where the checks went', async () => {
    expectAllPassed(await runDomFile('test/dom/payRunPrintLater.dom.tsx'));
  }, 240_000);
});
