/**
 * Expense Reports: Edit, Reject, Delete and Void on the rows (gap audit F18-03 / F37-03), in a
 * browser window (test/dom/expenseReportsLifecycle.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('expense report lifecycle in the browser', () => {
  it('a report can be changed, rejected, deleted or voided from its row', async () => {
    expectAllPassed(await runDomFile('test/dom/expenseReportsLifecycle.dom.tsx'));
  }, 180_000);
});
