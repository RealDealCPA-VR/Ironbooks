/**
 * Add / Edit Customer: the Bill To address and the credit limit on the form (gap audit F01-11,
 * F36-02), in a browser window (test/dom/customerBillTo.gf-B105.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('customer form Bill To and credit limit in the browser', () => {
  it('Add and Edit Customer send the Bill To and credit limit, and leave untouched ones alone', async () => {
    expectAllPassed(await runDomFile('test/dom/customerBillTo.gf-B105.dom.tsx'));
  }, 180_000);
});
