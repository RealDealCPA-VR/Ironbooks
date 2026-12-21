/**
 * Journal entry detail view: payments and credits applied to the entry's customer / vendor lines,
 * with Unapply for one no payment holds (gap audit F28-07), in a browser window
 * (test/dom/entryApplications.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('journal entry detail: applied credits in the browser', () => {
  it('lists the applications and unapplies one that no payment holds', async () => {
    expectAllPassed(await runDomFile('test/dom/entryApplications.dom.tsx'));
  }, 180_000);
});
