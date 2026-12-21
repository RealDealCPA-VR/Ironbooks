/**
 * Gap audit batch B087, in a browser window (test/dom/gapfixB087.dom.tsx):
 *  - F11-08 / F14-05 / F35-04 / F46-09 / F50-04: My Preferences > Spelling no longer offers the
 *    three "Ignore words ..." switches nothing read; a note says the computer's spell checker
 *    decides those words.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('My Preferences > Spelling in the browser', () => {
  it('offers only the spell-check switch and explains the ignore choices in a note', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB087.dom.tsx'), [
      'My Preferences > Spelling offers only what works and explains the rest',
    ]);
  }, 180_000);
});
