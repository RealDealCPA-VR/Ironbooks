/**
 * Wave 4 QBD Enterprise veteran ergonomics DOM tests (AmountInput '=' QuickMath, readOnly date
 * hotkey guard, Register single-click select + double-click QuickZoom + Account Switcher,
 * Chart of Accounts search/type/inactive/double-click, Report Center live search).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('QBD Enterprise veteran ergonomics', () => {
  it('supports QuickMath =, readOnly date guard, Register ergonomics, COA filters, and Report Center search', async () => {
    expectAllPassed(await runDomFile('test/dom/enterpriseErgonomics.dom.tsx'));
  }, 180_000);
});
