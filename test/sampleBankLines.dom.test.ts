/**
 * Review bank transactions: "Load sample transactions" in a practice copy only (gap audit batch
 * B071), in a browser window (test/dom/sampleBankLines.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('sample bank lines on Review bank transactions', () => {
  it('offers made-up lines in a practice copy only, and loads them into the account shown', async () => {
    expectAllPassed(await runDomFile('test/dom/sampleBankLines.dom.tsx'));
  }, 180_000);
});
