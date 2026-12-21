/**
 * Estimate Rep and Project pickers, the credit memo P.O. Number and the invoice line service date
 * load and are sent (gap audit F49-04, migrations 0104 / 0105 / 0107), in a browser window
 * (test/dom/repJobPoServiceDate.gf-B302.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('rep, project, P.O. number and service date on the sales forms', () => {
  it('the fields load from the saved document and are sent with the save', async () => {
    expectAllPassed(await runDomFile('test/dom/repJobPoServiceDate.gf-B302.dom.tsx'));
  }, 240_000);
});
