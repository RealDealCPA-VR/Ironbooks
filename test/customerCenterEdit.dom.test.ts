/**
 * Customer Center: a new customer is created; Edit Customer removes, keeps or changes the terms
 * (review item C6). In a browser window (test/dom/customerCenterEdit.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('customer center in the browser', () => {
  it('a customer is created, and Edit Customer removes or keeps the terms as chosen', async () => {
    expectAllPassed(await runDomFile('test/dom/customerCenterEdit.dom.tsx'));
  }, 180_000);
});
