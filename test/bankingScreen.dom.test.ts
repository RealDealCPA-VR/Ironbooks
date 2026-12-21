/**
 * Banking: Edit Bank Account (a review fix), importing an OFX file and reviewing a statement PDF,
 * in a browser window (test/dom/bankingScreen.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('banking screen in the browser', () => {
  it('a bank account is edited, a file imported and a statement reviewed', async () => {
    expectAllPassed(await runDomFile('test/dom/bankingScreen.dom.tsx'));
  }, 180_000);
});
