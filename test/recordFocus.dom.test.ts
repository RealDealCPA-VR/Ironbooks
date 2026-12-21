/**
 * Search hits open the record: the Chart of Accounts opens /accounts?focus=<id> in Edit Account
 * (gap audit B007), in a browser window (test/dom/recordFocus.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('search hits open the record, in the browser', () => {
  it('the Chart of Accounts opens the account named by ?focus', async () => {
    const results = await runDomFile('test/dom/recordFocus.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(2);
  }, 240_000);
});
