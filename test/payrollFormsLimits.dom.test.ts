/**
 * Payroll Tax Forms and Pay Liabilities: the Form 941 / 940 lines that are never filled in, and
 * lump-sum payments that are not counted as deposits (gap audit F26-10, F39-06), in a browser
 * window (test/dom/payrollFormsLimits.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('payroll form limits in the browser', () => {
  it('the screens say which lines are zero and that lump sums are not deposits', async () => {
    expectAllPassed(await runDomFile('test/dom/payrollFormsLimits.dom.tsx'), [
      'Payroll Tax Forms: says which 941 and 940 lines are always zero, and that lump sums are not deposits',
      'Pay Liabilities: the lump-sum payment window says it is not a 941 / 940 deposit',
    ]);
  }, 180_000);
});
