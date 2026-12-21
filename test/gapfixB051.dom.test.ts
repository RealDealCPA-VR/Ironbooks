/**
 * Gap audit batch B051 (F37-04, F03-09, F43-07, F43-10), in a browser window
 * (test/dom/gapfixB051.dom.tsx): Close / Reopen on purchase orders, a new account from the
 * Conversion Assistant's account question, past General Ledger imports with their proof, and
 * leaving out customers / vendors the books lack when importing open items.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('payables and QuickBooks import screens (gap audit B051)', () => {
  it('purchase order Close / Reopen, new account in the conversion, past GL imports, open items names', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB051.dom.tsx'), [
      'Purchase orders: Close asks first, and a P.O. closed by hand can be reopened',
      'Conversion Assistant: a Trial Balance line with no fitting account gets a new one',
      'General Ledger wizard: past imports are listed and their proof opens again',
      'Open invoices: the customers the books lack are added unless the person unticks it',
    ]);
  }, 180_000);
});
