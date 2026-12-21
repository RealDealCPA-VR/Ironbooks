/**
 * Gap audit batch B015 in a browser window (test/dom/gapfixB015.dom.tsx): Letters' "Save as my
 * template" and the Doc Center description ask in the app's own dialog (window.prompt does not show
 * in the desktop app), and your own letter templates can be updated, renamed and deleted.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('letter templates and document descriptions in the browser', () => {
  it('ask in the app and can be changed and deleted', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB015.dom.tsx'));
  }, 180_000);
});
