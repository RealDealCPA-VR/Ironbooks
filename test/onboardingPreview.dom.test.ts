/**
 * Setup interview review step: the summary comes from the server (gap fix B031, F02-11), in a
 * browser window (test/dom/onboardingPreview.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('setup interview review in the browser', () => {
  it('a re-run shows the settings Finish keeps', async () => {
    expectAllPassed(await runDomFile('test/dom/onboardingPreview.dom.tsx'));
  }, 180_000);
});
