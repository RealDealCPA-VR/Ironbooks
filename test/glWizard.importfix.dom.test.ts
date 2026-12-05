/**
 * The General Ledger wizard (app/qb-import/GlWizard.tsx), in a real browser window
 * (test/dom/glWizard.importfix.dom.tsx): the period dates read from one report, the account
 * choices made for it and the tick that accepted its differences are not carried over to the next
 * report chosen.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('General Ledger wizard: period dates and choices', () => {
  it('belong to the report they were read from or made for', async () => {
    expectAllPassed(await runDomFile('test/dom/glWizard.importfix.dom.tsx'), [
      "Preview report A, go Back, choose report B: the dates are report B's",
      'Dates typed for a report stay with it: re-check, Back and forward without choosing another file',
      'The same file chosen again (same name, same contents) keeps the dates typed for it',
      'What was decided for report A is not carried to report B: where an account goes, and the tick that accepts differences',
    ]);
  }, 180_000);
});
