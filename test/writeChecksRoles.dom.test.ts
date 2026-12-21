/**
 * Write Checks opens for a role without the vendor list (gap audit F31-09), in a browser window
 * (test/dom/writeChecksRoles.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Write Checks for roles without the vendor list', () => {
  it('lists the checks when the vendor list is refused', async () => {
    expectAllPassed(await runDomFile('test/dom/writeChecksRoles.dom.tsx'));
  }, 180_000);
});
