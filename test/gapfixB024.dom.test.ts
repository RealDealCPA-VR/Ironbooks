/**
 * Gap audit batch B024 in a browser window (test/dom/gapfixB024.dom.tsx): Banking (balances, the
 * register link, Unlink, account types, refused import lines, editing and deleting rules), the
 * Pay Liabilities overpayment question and Write Checks Memorize.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B024 screens in the browser', () => {
  it('banking, pay liabilities and write checks do what the review and the audit say', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB024.dom.tsx'));
  }, 240_000);
});
