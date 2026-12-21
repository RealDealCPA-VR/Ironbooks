/**
 * Estimate Follow-up lists every quote still waiting for an answer, and each opens its estimate
 * (gap audit F36-08), in a browser window (test/dom/estimatesFollowup.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('estimate follow-up in the browser', () => {
  it('lists the quotes with no or a far expiration date; numbers open the estimate', async () => {
    expectAllPassed(await runDomFile('test/dom/estimatesFollowup.dom.tsx'));
  }, 180_000);
});
