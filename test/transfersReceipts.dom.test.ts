/**
 * Transfers and Receipts screens in a browser window (test/dom/transfersReceipts.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Transfers and Receipts in the browser', () => {
  it('a transfer is recorded and voided; a receipt photo is added, read and removed', async () => {
    expectAllPassed(await runDomFile('test/dom/transfersReceipts.dom.tsx'));
  }, 180_000);
});
