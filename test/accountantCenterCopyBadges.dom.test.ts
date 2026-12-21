/**
 * Accountant Center tool cards in an Accountant's Copy: which tools can't save there (gap audit
 * F53-03, F53-06 follow-up), in a browser window (test/dom/accountantCenterCopyBadges.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe("Accountant Center tool cards in an Accountant's Copy", () => {
  it('tag the tools that cannot save in the copy', async () => {
    expectAllPassed(await runDomFile('test/dom/accountantCenterCopyBadges.dom.tsx'));
  }, 180_000);
});
