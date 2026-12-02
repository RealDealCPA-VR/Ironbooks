/**
 * Bank rules page: rules with several text conditions in the editor, and Export / Import of the
 * rules as a spreadsheet with a preview of what each row will do, in a browser window
 * (test/dom/bankRules.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('bank rules page in the browser', () => {
  it('builds and edits multi-condition rules, exports, and previews an import before saving', async () => {
    expectAllPassed(await runDomFile('test/dom/bankRules.dom.tsx'));
  }, 180_000);
});
