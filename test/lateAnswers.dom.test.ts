/**
 * Edit forms keep the record opened last when an earlier answer arrives late (review C8): Enter
 * Bills and Edit Paycheck, in a browser window (test/dom/lateAnswers.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('late answers on edit forms', () => {
  it('a slow answer for an earlier bill or paycheck does not take the form over', async () => {
    expectAllPassed(await runDomFile('test/dom/lateAnswers.dom.tsx'));
  }, 180_000);
});
