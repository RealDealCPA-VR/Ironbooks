/**
 * Open invoices and bills (app/qb-import/OpenItemsImport.tsx), in a real browser window
 * (test/dom/openItemsImport.importfix.dom.tsx): what "Create" brings in is what the preview
 * showed, and "Check the balances" keeps the person's own "already in my General Ledger" choice.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Open invoices and bills: the preview and the General Ledger box', () => {
  it('a stale preview is taken away, and the box stays as the person set it', async () => {
    expectAllPassed(await runDomFile('test/dom/openItemsImport.importfix.dom.tsx'), [
      'A typed row changed after the check: the preview goes, and Create brings in what was checked again',
      'Choosing vendors instead of customers after the check takes the preview away',
      '"Check the balances" leaves the General Ledger box as the person set it',
      'A box the person did not touch follows what the books say',
      'The line about another account shows only for an import that is already in the General Ledger',
      'A tick made while a check is on its way is kept when the check comes back',
      'Choosing another report takes the preview away at once, not only when the file has been read',
    ]);
  }, 180_000);
});
