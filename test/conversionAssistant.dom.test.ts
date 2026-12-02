/**
 * The Conversion Assistant screen (app/qb-import/ConversionAssistant.tsx), in a real browser
 * window (test/dom/conversionAssistant.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Conversion Assistant screen', () => {
  it('recognises dropped files, asks for unmatched accounts, rehearses, converts', async () => {
    expectAllPassed(await runDomFile('test/dom/conversionAssistant.dom.tsx'), [
      'Dropped files are recognised; an unmatched line needs an account; rehearse, then convert',
      'With a lists file, a rehearsal that finds a line with no account asks for it, then goes through',
      'A file that is not a QuickBooks report says so, and blocks the conversion',
      'The saved report card lists each difference, and the reviewer signs it off',
    ]);
  }, 180_000);
});
