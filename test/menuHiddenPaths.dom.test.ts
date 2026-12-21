/**
 * The desktop menus are told which pages are turned off (gap audit F29-09, batch B069), in a
 * browser window (test/dom/menuHiddenPaths.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('turned-off pages and the desktop menus', () => {
  it('the page sends the pages the sidebar hides to the desktop menus', async () => {
    expectAllPassed(await runDomFile('test/dom/menuHiddenPaths.dom.tsx'));
  }, 240_000);
});
