/**
 * Bank review screen: "Create rule" on a line opens the rule editor filled in from the line, and
 * "Edit rule" opens the rule that already fills a line in, in a browser window
 * (test/dom/bankReviewRule.dom.tsx).
 */
import { describe, it } from 'vitest';
import fs from 'node:fs';
import { expectAllPassed, runDomFile } from './domHarness';

describe('create a rule from a bank line in the browser', () => {
  it('fills the rule in from the line, saves the shortened text, and edits a covering rule', async () => {
    const results = await runDomFile('test/dom/bankReviewRule.dom.tsx');
    if (process.env.IB_DOM_DUMP) fs.writeFileSync(process.env.IB_DOM_DUMP, JSON.stringify(results, null, 1));
    expectAllPassed(results);
  }, 180_000);
});

describe('Accept selected on the bank review screen in the browser', () => {
  it('matches a line set to Match instead of adding it again; adds a line set to Add by hand', async () => {
    expectAllPassed(await runDomFile('test/dom/bankReviewAccept.dom.tsx'));
  }, 180_000);
});
