/**
 * Gap audit F59-07: the closing date dialog, the closing date password prompt (with the "changed
 * by another user" notice), the challenge question card and the backup preview before a restore,
 * in a browser window (test/dom/securityDialogs.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('security dialogs in the browser', () => {
  it('closing date, closing password, record changed, challenge question and backup preview', async () => {
    expectAllPassed(await runDomFile('test/dom/securityDialogs.dom.tsx'));
  }, 180_000);
});
