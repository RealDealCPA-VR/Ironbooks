/**
 * Accountant's Copy banner: which Accountant tools can't save in the copy (gap audit F53-03, F53-06),
 * in a browser window (test/dom/accountantCopyBanner.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe("Accountant's Copy banner in the browser", () => {
  it('names the Accountant tools that cannot save in the copy', async () => {
    expectAllPassed(await runDomFile('test/dom/accountantCopyBanner.dom.tsx'));
  }, 180_000);
});
