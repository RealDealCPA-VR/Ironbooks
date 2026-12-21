/**
 * Banking: Add Bank Account saves the link and shows a refusal (gap audit F33-06), in a browser
 * window (test/dom/bankAccountAdd.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('adding a bank account, in the browser', () => {
  it('Add Bank Account sends the account and bank, and keeps the box open on a refusal', async () => {
    const results = await runDomFile('test/dom/bankAccountAdd.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(2);
  }, 180_000);
});
