/**
 * Journal Entries list: dates and Show older entries (gap audit G11), in a browser window
 * (test/dom/journalList.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('journal entries list in the browser', () => {
  it('older entries can be reached with Show older entries and with dates', async () => {
    expectAllPassed(await runDomFile('test/dom/journalList.dom.tsx'));
  }, 180_000);
});
