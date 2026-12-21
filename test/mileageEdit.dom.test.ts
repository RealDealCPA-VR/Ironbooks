/**
 * Mileage: the Log Miles form names the job and the driver, and the rate help is honest about a
 * trip past the newest IRS rate (gap audit B025), in a browser window (test/dom/mileageEdit.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('mileage screen in the browser', () => {
  it('job and driver pickers, and the rate help for a trip past the table', async () => {
    expectAllPassed(await runDomFile('test/dom/mileageEdit.dom.tsx'));
  }, 180_000);
});
