/**
 * Item List: a report link to an inactive item opens it (gap audit B080, F56-08), in a browser
 * window (test/dom/itemFocusInactive.gfB080.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('item list ?focus in the browser', () => {
  it('opens an inactive item from ?focus=<id>&inactive=1, and an active one from ?focus alone', async () => {
    expectAllPassed(await runDomFile('test/dom/itemFocusInactive.gfB080.dom.tsx'));
  }, 180_000);
});
