/**
 * Gap audit batch B029 in a browser window (test/dom/gapfixB029.dom.tsx): editing time entries
 * and Customer:Job on Time Tracking, a picker for every Doc Center record type, and no forgotten-
 * password forms for a teammate over the network.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B029 in the browser', () => {
  it('time entry edit and jobs, Doc Center pickers, forgotten passwords for teammates', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB029.dom.tsx'));
  }, 240_000);
});
