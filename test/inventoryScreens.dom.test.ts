/**
 * Inventory screens in a browser window (gap audit F40-11): FIFO Receive and Consume and the item
 * form, each request checked against its route's body schema (test/dom/inventoryScreens.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('inventory screens in the browser', () => {
  it('FIFO Receive / Consume and the item form send what their routes take', async () => {
    expectAllPassed(await runDomFile('test/dom/inventoryScreens.dom.tsx'), [
      'FIFO: Receive Stock sends what the route reads, the valuation reloads',
      "FIFO: a row's Consume picks its item; the body has no cost, and the route's schema takes it",
      'FIFO: a refusal is shown and the form stays open with what was typed',
      'Items: a new inventory item with stock on hand sends what the route reads',
      'Items: an edit of an inventory item sends no opening stock, and the route takes it',
    ]);
  }, 180_000);
});
