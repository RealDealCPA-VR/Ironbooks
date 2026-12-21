/**
 * Loan Manager: Remove loan, Show removed loans and Restore (gap fix B031, F48-03), in a browser
 * window (test/dom/loansRemove.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Loan Manager remove and restore in the browser', () => {
  it('a loan can be removed, listed again and restored', async () => {
    expectAllPassed(await runDomFile('test/dom/loansRemove.dom.tsx'));
  }, 180_000);
});
