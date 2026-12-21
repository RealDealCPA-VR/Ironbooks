/**
 * Sales Reps commission scope (gap audit F49-09) and the Form Templates "prints nothing" notes
 * (F49-04), in a browser window (test/dom/repAndTemplateNotes.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('sales rep scope and template notes in the browser', () => {
  it('the commission report says what it cannot count; templates say which fields print nothing', async () => {
    expectAllPassed(await runDomFile('test/dom/repAndTemplateNotes.dom.tsx'));
  }, 180_000);
});
