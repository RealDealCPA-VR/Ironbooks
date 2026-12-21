/**
 * Gap audit batch B050 in a browser window (test/dom/gapfixB050.dom.tsx): the second-paycheck
 * warning on Run Payroll, the next pay date on Pay Runs, Previous / Next on Receive Payments past
 * the list page, and the employee portal sign-in text.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B050 screens in the browser', () => {
  it('second paycheck warning, next pay date, payment Previous / Next, portal sign-in', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB050.dom.tsx'));
  }, 240_000);
});
