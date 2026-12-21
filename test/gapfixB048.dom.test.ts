/**
 * Gap audit batch B048 in a browser window (test/dom/gapfixB048.dom.tsx): the Security prompt for a
 * challenge answer that can't open a protected file, recovery codes in "Forgot the file password?",
 * the role editor's notes on what needs an Admin of every company, and the Password rules wording.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B048 screens in the browser', () => {
  it('challenge prompt, recovery code at unlock, Admin-only notes, password rules wording', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB048.dom.tsx'));
  }, 180_000);
});
