/**
 * Back Up and Restore page: a backup named by the desktop shell is previewed and restored by its
 * ticket, and a picked file too large to send is not sent (gap audit F45-01), in a browser window
 * (test/dom/backupLocalFile.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Back Up and Restore page with large backups, in the browser', () => {
  it('names the backup by its ticket and refuses to send one too large', async () => {
    expectAllPassed(await runDomFile('test/dom/backupLocalFile.dom.tsx'));
  }, 180_000);
});
