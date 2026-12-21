/**
 * The privacy line on the first screens (gap audit F58-04), in a browser window
 * (test/dom/privacyNote.dom.tsx): the Admin setup of a new company file, the sign-in box and the
 * setup interview's Welcome step. The desktop's No Company Open screen is checked in
 * test/closeCompany.test.ts.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('privacy line on the first screens in the browser', () => {
  it('the new company setup, sign-in and the setup interview say where the books and the AI run', async () => {
    expectAllPassed(await runDomFile('test/dom/privacyNote.dom.tsx'));
  }, 180_000);
});
