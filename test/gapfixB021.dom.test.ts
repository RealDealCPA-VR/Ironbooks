/**
 * Gap audit batch B021 in a browser window (test/dom/gapfixB021.dom.tsx): Banking's Import
 * history window (F30-08) and the Billing Rate Levels note on a vendor's level (F49-06).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B021 screens in the browser', () => {
  it('Import history and the billing rate level note do what the audit asks', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB021.dom.tsx'));
  }, 240_000);
});
