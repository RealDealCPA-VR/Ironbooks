/**
 * Gap audit batch B205 in a browser window (test/dom/gapfixB205.dom.tsx): the Year-End Close
 * screen starts on the most recent fiscal year that has ended, lists the years already closed, and
 * warns about and refuses to run a year still running (F42-12).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit batch B205 screens in the browser', () => {
  it('Year-End Close: years already closed, the last year ended, a running year', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB205.dom.tsx'));
  }, 240_000);
});
