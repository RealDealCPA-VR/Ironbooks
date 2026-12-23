/**
 * Return-to-register navigation from transaction modification screens (Write Checks / Expenses,
 * Make Deposits, Transfer Funds) in a real Electron browser window.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('return to register from modification screens', () => {
  it('offers Back to Register, Save & Back to Register, and View Register across edit forms and modals', async () => {
    expectAllPassed(await runDomFile('test/dom/returnToRegister.dom.tsx'));
  }, 180_000);
});
