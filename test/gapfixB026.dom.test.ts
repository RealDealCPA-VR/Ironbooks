/**
 * Gap audit batch B026 screens, in a browser window (test/dom/gapfixB026.dom.tsx): read-only
 * preference panes for a view-only role (F50-03), one home-currency list for the setup interview
 * and Preferences > Accounting (F50-05), and Appearance in My Preferences (F50-08).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B026 screens in the browser', () => {
  it('read-only preference panes, the currency list and Appearance in My Preferences', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB026.dom.tsx'));
  }, 180_000);
});
