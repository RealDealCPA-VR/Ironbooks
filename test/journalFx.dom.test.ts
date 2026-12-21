/**
 * General Journal: the amount in a foreign currency and the exchange rate (gap fix B031, F57-04),
 * in a browser window (test/dom/journalFx.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('journal entry foreign amount and rate in the browser', () => {
  it('the amount in EUR and the rate are sent, and an edit keeps or re-converts it', async () => {
    expectAllPassed(await runDomFile('test/dom/journalFx.dom.tsx'));
  }, 180_000);
});
