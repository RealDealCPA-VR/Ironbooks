/**
 * The invoice sub-screens: Print & Send Forms, Retainage, Statement Charges and Batch Invoicing
 * (gap audit F36-12), in a browser window (test/dom/invoiceSubScreens.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('invoice sub-screens in the browser', () => {
  it('send forms, retainage, statement charges and batch invoicing do their main actions', async () => {
    expectAllPassed(await runDomFile('test/dom/invoiceSubScreens.dom.tsx'));
  }, 180_000);
});
