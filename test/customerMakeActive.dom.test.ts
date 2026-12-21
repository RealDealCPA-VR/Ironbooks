/**
 * Customers list: Make Active on an inactive customer (gap audit G7), in a browser window
 * (test/dom/customerMakeActive.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('customers list in the browser', () => {
  it('an inactive customer shown by Show inactive can be made active again', async () => {
    expectAllPassed(await runDomFile('test/dom/customerMakeActive.dom.tsx'));
  }, 180_000);
});
