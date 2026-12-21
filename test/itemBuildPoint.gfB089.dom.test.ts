/**
 * Item List: an assembly's Reorder Point is labelled Build Point (gap audit B089, F40-09), in a
 * browser window (test/dom/itemBuildPoint.gfB089.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('item form Build Point in the browser', () => {
  it('labels an inventory item with parts Build Point, and a part without parts Reorder Point', async () => {
    expectAllPassed(await runDomFile('test/dom/itemBuildPoint.gfB089.dom.tsx'));
  }, 180_000);
});
