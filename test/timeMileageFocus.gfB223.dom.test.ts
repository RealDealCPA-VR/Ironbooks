/**
 * Time Tracking and Mileage open the entry a report row links to (?focus=<id>), gap audit B223
 * (F56-08), in a browser window (test/dom/timeMileageFocus.gfB223.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('time tracking and mileage ?focus in the browser', () => {
  it('opens and highlights the focused time entry or trip, and only highlights invoiced time', async () => {
    expectAllPassed(await runDomFile('test/dom/timeMileageFocus.gfB223.dom.tsx'));
  }, 180_000);
});
