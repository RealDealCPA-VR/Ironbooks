/**
 * Bottom-left desktop update pill & popover in a real browser window
 * (test/dom/desktopUpdatePill.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Desktop update pill in the browser', () => {
  it('renders a compact bottom-left pill that expands on click or reshow and collapses cleanly', async () => {
    expectAllPassed(await runDomFile('test/dom/desktopUpdatePill.dom.tsx'));
  }, 180_000);
});
