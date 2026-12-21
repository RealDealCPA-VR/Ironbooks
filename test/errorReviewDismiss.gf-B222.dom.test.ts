/**
 * Error Review: Reject suggestion and Not a problem (gap audit F30-06, follow-up B222), in a
 * browser window (test/dom/errorReviewDismiss.gf-B222.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('error review reject and dismiss in the browser', () => {
  it('a suggestion can be rejected and a finding dismissed as not a problem', async () => {
    expectAllPassed(await runDomFile('test/dom/errorReviewDismiss.gf-B222.dom.tsx'));
  }, 180_000);
});
