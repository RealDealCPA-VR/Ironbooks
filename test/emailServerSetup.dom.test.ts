/**
 * Preferences > Send Forms, the mail server set-up (gap audit F55-11), in a browser window
 * (test/dom/emailServerSetup.dom.tsx): save, test typed settings, the password typed again for
 * another server, the read-only states and Remove.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('mail server set-up in the browser', () => {
  it('saves, tests a draft, and shows the read-only and retype-password states', async () => {
    expectAllPassed(await runDomFile('test/dom/emailServerSetup.dom.tsx'));
  }, 180_000);
});
