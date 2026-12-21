/**
 * Write Checks: a keyboard save is sent and the cursor goes back to the payee; Edit in the list
 * and Cancel edit ask first (review item C4); Void warns about lines billed to a customer (U3).
 * In a browser window (test/dom/writeChecks.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('write checks in the browser', () => {
  it('a check is saved, a typed check is not thrown away unasked, and Void warns about billed lines', async () => {
    expectAllPassed(await runDomFile('test/dom/writeChecks.dom.tsx'));
  }, 180_000);
});
