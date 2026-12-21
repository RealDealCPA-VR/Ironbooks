/**
 * Print & Send Forms: "Remove from list" (gap audit F36-10), in a browser window
 * (test/dom/sendFormsRemove.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Print & Send Forms remove in the browser', () => {
  it('takes the picked forms off the queue without sending them', async () => {
    expectAllPassed(await runDomFile('test/dom/sendFormsRemove.dom.tsx'));
  }, 180_000);
});
