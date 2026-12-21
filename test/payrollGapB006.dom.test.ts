/**
 * Gap audit B006 in a browser window (test/dom/payrollGapB006.dom.tsx): Sick Pay / Vacation Pay
 * lines, wage items on earning rows and pay run lines, and the employee portal's address.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('payroll leave, wage items and the portal address in the browser', () => {
  it('leave lines, wage items and the portal address reach the screens and the requests', async () => {
    expectAllPassed(await runDomFile('test/dom/payrollGapB006.dom.tsx'));
  }, 240_000);
});
