/**
 * Time Tracking's Name field takes vendors (subcontractors) and other names (gap audit F49-06,
 * batch B303), in a browser window (test/dom/timeTrackingNames.gf-B303.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('time tracking names in the browser', () => {
  it('time can be logged for an employee, a vendor or an other name', async () => {
    expectAllPassed(await runDomFile('test/dom/timeTrackingNames.gf-B303.dom.tsx'));
  }, 180_000);
});
