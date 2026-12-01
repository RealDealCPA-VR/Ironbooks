/**
 * Item quick add on sales forms: an item that is not on the Item List (or an empty Item List) can
 * be set up without leaving the form. The line grid estimates and sales orders share, and the
 * dialog every sales form opens, in a browser window (test/dom/itemQuickAdd.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('item quick add in the browser', () => {
  it('offers a missing item, fills the line with it, and never saves the form around it', async () => {
    expectAllPassed(await runDomFile('test/dom/itemQuickAdd.dom.tsx'));
  }, 180_000);
});
