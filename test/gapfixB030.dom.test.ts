/**
 * Gap audit batch B030 in a browser window (test/dom/gapfixB030.dom.tsx): the protected condense
 * archive restore asks for passwords (F53-04); Loan Manager, Year-End Close, Batch Delete/Void,
 * Batch Enter, Memorized Transactions, Write Off Invoices, Reclassify Transactions and Budgets are
 * opened and used (F59-06); FX
 * Adjustment offers no A/R or A/P (F57-08); the sandbox page names no bank feed (F20-12).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit batch B030 screens in the browser', () => {
  it('archive restore credentials, loans, year-end, batch void and enter, memorized, write off, reclassify, budgets, FX adjustment and sandbox', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB030.dom.tsx'));
  }, 240_000);
});
