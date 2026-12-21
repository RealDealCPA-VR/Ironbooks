/**
 * AI & Automation page: "Continue with ChatGPT" and "Set up free AI on this computer", a model's
 * time limit, the "AI auto-posted" count and the Add AI card wording (gap audit F44-04, F44-10,
 * F44-11, F44-12), in a browser window (test/dom/aiSettings.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('AI & Automation page in the browser', () => {
  it('signs in to ChatGPT, sets up the free AI and keeps each model time limit', async () => {
    expectAllPassed(await runDomFile('test/dom/aiSettings.dom.tsx'));
  }, 180_000);
});
