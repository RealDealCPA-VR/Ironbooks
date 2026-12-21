/**
 * The sidebar's "Find a page" box finds reports and the screens no menu listed (gap audit
 * F29-01, batch B065), in a browser window (test/dom/sidebarSearchReach.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('sidebar search box in the browser', () => {
  it('finds Trial Balance, General Ledger, Reclassify and Statement Charges by name', async () => {
    expectAllPassed(await runDomFile('test/dom/sidebarSearchReach.dom.tsx'));
  }, 240_000);
});
