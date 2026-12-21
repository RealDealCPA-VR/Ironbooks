/**
 * Expense Reports: Void, Edit and New Report each arm the 30-second Undo through the app-wide
 * tracker and carry the record version the screen loaded (gap audit F18-03, follow-up B214), in a
 * browser window (test/dom/expenseReportsUndo.gf-B214.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('expense report Undo in the browser', () => {
  it('a void, an edit and a new report each offer Undo', async () => {
    expectAllPassed(await runDomFile('test/dom/expenseReportsUndo.gf-B214.dom.tsx'));
  }, 180_000);
});
