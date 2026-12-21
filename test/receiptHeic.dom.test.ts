/**
 * Gap audit F44-09: the receipt drop zone no longer says HEIC photos are read, and the phone
 * page's picker no longer asks for HEIC, in a browser window (test/dom/receiptHeic.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('receipt photos in the browser', () => {
  it('the drop hint and the phone picker say what is read and what is only kept', async () => {
    expectAllPassed(await runDomFile('test/dom/receiptHeic.dom.tsx'));
  }, 180_000);
});
