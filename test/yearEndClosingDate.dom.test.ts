/**
 * Year-End Close ("Set Closing Date" with QuickBooks names): the page shows and sets the closing
 * date (gap audit F29-04), in a browser window (test/dom/yearEndClosingDate.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('year-end close page in the browser', () => {
  it('shows the closing date and opens Set Closing Date', async () => {
    expectAllPassed(await runDomFile('test/dom/yearEndClosingDate.dom.tsx'));
  }, 180_000);
});
