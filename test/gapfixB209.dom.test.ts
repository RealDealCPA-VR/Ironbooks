/**
 * Gap audit batch B209 screens, in a browser window (test/dom/gapfixB209.dom.tsx): on the Sales
 * Tax Items list, Edit on a tax agency sets or clears its extra sales tax account, and Delete
 * removes an agency nothing uses (F13-03 / F11-07).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B209 screens in the browser', () => {
  it('a tax agency account set and cleared, an unused agency deleted and one in use kept', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB209.dom.tsx'));
  }, 180_000);
});
