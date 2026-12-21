/**
 * Gap audit batch B005 screens, in a browser window (test/dom/gapfixB005.dom.tsx): the Audit
 * Trail's Payment filter (F42-05), the refund windows' date and exchange rate (F57-02), and the
 * Income Tracker's convert sending each row's version (F36-07).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B005 screens in the browser', () => {
  it('audit trail payment filter, refund rates and Income Tracker versions', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB005.dom.tsx'));
  }, 180_000);
});
