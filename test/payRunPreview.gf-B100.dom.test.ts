/**
 * Gap audit F39-12 (batch B100) in a browser window (test/dom/payRunPreview.gf-B100.dom.tsx):
 * Pay Runs "Preview taxes" works out each selected check on the server before the run, saving
 * nothing.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Pay Runs tax preview in the browser', () => {
  it('previews each selected check, hides figures once the run changes, and shows reasons', async () => {
    expectAllPassed(await runDomFile('test/dom/payRunPreview.gf-B100.dom.tsx'));
  }, 240_000);
});
