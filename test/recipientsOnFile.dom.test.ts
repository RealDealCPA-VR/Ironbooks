/**
 * The approval card's warning for an email address that is not on file (gap audit F54-05, plan
 * 11.2), in a browser window (test/dom/recipientsOnFile.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('approval card: email recipients not on file', () => {
  it('names each address not on file, and nothing when all are', async () => {
    expectAllPassed(await runDomFile('test/dom/recipientsOnFile.dom.tsx'));
  }, 180_000);
});
