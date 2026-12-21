/**
 * The forgot-password screen (user name, challenge question, new password), its recovery-key form
 * and the unlock screen's "Forgot the file password?" in a browser window (gap audit F46-11,
 * test/dom/resetPassword.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('forgotten passwords in the browser', () => {
  it('reset by challenge question, by recovery key, and the forgotten file password', async () => {
    expectAllPassed(await runDomFile('test/dom/resetPassword.dom.tsx'), [
      'Forgot password: user name, then the challenge question, then a new password',
      "Recovery key: from the unlock screen's link, it sets an Admin's password and removes the file password",
      'The challenge question and the recovery key lead to each other; the file password is kept unless ticked',
      'A teammate connected over the network is told to ask an Admin, and gets no form',
      'Unlock: "Forgot the file password?" on a protected file leads to the recovery key form',
      'Unlock: an Admin signs in to remove a forgotten file password (with the two-factor code)',
      'Unlock: a teammate over the network is told the file password is removed on the computer that has the file',
    ]);
  }, 180_000);
});
