/**
 * Gap audit batch B035 (F42-04): Delete on the Account Registers list arms no Undo, in a browser
 * window (test/dom/gapfixB035.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Account Registers delete in the browser', () => {
  it('a permanent delete arms no Undo; Make Inactive still does', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB035.dom.tsx'));
  }, 180_000);
});
