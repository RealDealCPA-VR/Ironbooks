/**
 * Expense Reports: Reimburse asks for the bank account and the date (gap audit F37-02), in a
 * browser window (test/dom/expenseReportReimburse.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('expense report reimbursement in the browser', () => {
  it('the Reimburse window sends the bank account and the date chosen', async () => {
    expectAllPassed(await runDomFile('test/dom/expenseReportReimburse.dom.tsx'));
  }, 180_000);
});
