/**
 * Collections Center and Sales Order Fulfillment (gap audit F36-12), in a browser window
 * (test/dom/receivablesScreens.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('receivables screens in the browser', () => {
  it('Collections Center logs, emails and prints; Sales Order Fulfillment picks, prints and invoices', async () => {
    expectAllPassed(await runDomFile('test/dom/receivablesScreens.dom.tsx'));
  }, 180_000);
});
