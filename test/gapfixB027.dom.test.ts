/**
 * Gap audit batch B027 screens, in a browser window (test/dom/gapfixB027.dom.tsx): Make Active and
 * Edit on Classes & locations (F48-04), Rename / Delete on Budgets and Rename of a sales tax
 * agency (F49-10).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B027 screens in the browser', () => {
  it('classes and locations made active again or edited, budgets renamed or deleted, a tax agency renamed', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB027.dom.tsx'));
  }, 180_000);
});
