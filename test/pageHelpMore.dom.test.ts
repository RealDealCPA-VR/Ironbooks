/**
 * Page help's more points in the F1 window and the bubble's "More about …" (gap fix B094, F21-01 /
 * F35-05), in a browser window (test/dom/pageHelpMore.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('page help more points in the browser', () => {
  it('the F1 window lists them, and a bubble opens it on its own help', async () => {
    expectAllPassed(await runDomFile('test/dom/pageHelpMore.dom.tsx'));
  }, 180_000);
});
