/**
 * Screens that load for a role with no Customer Center (gap audit G4): Time Tracking and Mileage
 * show their own entries when the customer list is refused, in a browser window
 * (test/dom/roleLoads.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('screens of a role without the Customer Center, in the browser', () => {
  it('Time Tracking and Mileage list their entries when /api/customers is refused', async () => {
    expectAllPassed(await runDomFile('test/dom/roleLoads.dom.tsx'));
  }, 180_000);
});
