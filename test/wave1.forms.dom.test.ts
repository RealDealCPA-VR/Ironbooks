/**
 * Wave 1 browser DOM regression tests (B1-1 & S2-1):
 *  - Invoices, Sales Receipts, and Credit Memos round-trip line accountId on edit
 *    and clear it when the user switches the line's item.
 *  - Budgets grid updates uncontrolled inputs after Adjust amounts / Create from actuals
 *    so blurring a cell never writes the pre-tool value back.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Wave 1 forms in the browser (B1-1, S2-1)', () => {
  it('round-trips line accountId on sales forms and remounts budget grid after bulk tools', async () => {
    expectAllPassed(await runDomFile('test/dom/wave1Forms.dom.tsx'));
  }, 180_000);
});
