/**
 * Privacy & Network: the Offline card and the AI and Email rows say what really can leave the
 * computer (gap audit F20-02, F20-07, F55-09), in a browser window
 * (test/dom/privacyNetwork.gf-B058.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Privacy & Network in the browser', () => {
  it('Offline keeps a model on this computer, and the AI and Email rows say all they send', async () => {
    expectAllPassed(await runDomFile('test/dom/privacyNetwork.gf-B058.dom.tsx'));
  }, 180_000);
});
