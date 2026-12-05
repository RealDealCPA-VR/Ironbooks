/**
 * The Conversion Assistant screen (app/qb-import/ConversionAssistant.tsx), in a real browser
 * window: regression tests of the 1.8.13 import fixes, items 11, 12 and 2, review round 2 and the
 * Phase 6 items of the screen (test/dom/conversionAssistant.importfix.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Conversion Assistant screen: import fixes', () => {
  it('late answers are not shown as current; stale account choices are asked again; later entries are warned about', async () => {
    expectAllPassed(await runDomFile('test/dom/conversionAssistant.importfix.dom.tsx'), [
      'Item 11: a rehearsal is never shown for files that are no longer the ones on screen',
      'Item 11: while a rehearsal runs, the drop zone, Remove and the account choices are off',
      'Item 11: a plan that comes back late does not replace the plan of the files now held',
      'Item 11: two drops at the same moment both stay',
      'Item 12: adding a lists file forgets the accounts chosen from the company chart; the rehearsal asks again',
      'Item 12: an answer the server asks about again is forgotten, so Rehearse waits for a new one',
      'Item 2: entries dated after the Trial Balance date show as warnings, and on the report card',
      'Round 2: the list of saved conversions marks one whose later entries were not compared',
      'Round 2: a report card saved before later entries were listed still shows, with its verdict',
      'Round 2: an account chosen while the plan of a lists file is on its way is forgotten too',
      'Round 2: an IIF with no chart of accounts (customers alone) leaves the chosen accounts alone',
      'Round 2: a file the server will not read can be removed, and the next drop works',
      'Round 2: after Convert the list at the top of the page is read again, and the two lists stay in step',
    ]);
  }, 240_000);
});
