/**
 * Gap audit batch B017 in a browser window (test/dom/gapfixB017.dom.tsx): Data Integrity offers a
 * repair or says what to do for every failed check, the Item List can make an inactive item active
 * again and lists a bundle's parts, FIFO Receive / Consume take the site, serial numbers and lot,
 * and a new item's opening stock can be costed FIFO.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Data Integrity repairs, item reactivation, bundles and FIFO stock in the browser', () => {
  it('offer what each screen promises', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB017.dom.tsx'));
  }, 240_000);
});
