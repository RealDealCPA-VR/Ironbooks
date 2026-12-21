/**
 * Scheduled Reports: the Edit window (gap audit F41-10), in a browser window
 * (test/dom/reportScheduleEdit.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('scheduled reports Edit in the browser', () => {
  it('changes a schedule without deleting it', async () => {
    expectAllPassed(await runDomFile('test/dom/reportScheduleEdit.dom.tsx'), [
      'Scheduled Reports: Edit changes the name, how often and the file type',
      'Scheduled Reports: Edit moves the sub-folder and the next run, and clears the sub-folder',
      'Scheduled Reports: a refused edit says why and keeps the window open',
      'Scheduled Reports: editing a schedule an agent set up says it does not let it run',
    ]);
  }, 180_000);
});
