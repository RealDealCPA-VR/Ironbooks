/**
 * Drag and drop a document onto a new bill / invoice in a real browser window
 * (test/dom/documentDrop.dom.tsx): the form is filled for review, nothing is saved by the drop,
 * and the file is attached to the record once it is saved.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('document drag and drop on bills and invoices', () => {
  it('fills the form and attaches the file on save', async () => {
    expectAllPassed(await runDomFile('test/dom/documentDrop.dom.tsx'), [
      'Bill: a dropped bill fills the new bill; the file is attached once it is saved',
      'Invoice: a dropped document is attached, and fills the invoice when asked',
    ]);
  }, 180_000);
});
