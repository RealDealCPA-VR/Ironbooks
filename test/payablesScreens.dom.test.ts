/**
 * Payables screens: the Print Checks run, Receive Items, Enter Bill for Received Items and Expense
 * Reports, in a browser window (test/dom/payablesScreens.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('payables screens in the browser', () => {
  it('checks are printed and recorded, items received and billed, and an expense report reimbursed', async () => {
    expectAllPassed(await runDomFile('test/dom/payablesScreens.dom.tsx'));
  }, 180_000);
});
