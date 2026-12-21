/**
 * Jobs list: New Job with a customer, Edit Job, Make Inactive and Make Active (gap audit F28-01 /
 * F36-03), in a browser window (test/dom/jobsEdit.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('jobs list in the browser', () => {
  it('a job can be created for a customer, edited, made inactive and made active again', async () => {
    expectAllPassed(await runDomFile('test/dom/jobsEdit.dom.tsx'));
  }, 180_000);
});
