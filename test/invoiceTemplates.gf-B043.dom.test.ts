/**
 * The invoice list's Print and Email with a chosen form template (gap audit F36-06) and its Email
 * window when the mail password was typed on another computer (F55-05), in a browser window
 * (test/dom/invoiceTemplates.gf-B043.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('invoice list Print / Email in the browser', () => {
  it('offers the invoice templates, sends the one picked, and asks for the mail password', async () => {
    expectAllPassed(await runDomFile('test/dom/invoiceTemplates.gf-B043.dom.tsx'));
  }, 240_000);
});
