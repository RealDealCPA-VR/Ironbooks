/**
 * Back Up & Restore, Company File, Sandbox and Accountant's Copy in a browser window (gap audit
 * F45-12): the restore preview and confirm, the protected-file passwords loops, a version from the
 * history, a backup handed over by the desktop shell, Restore Company as New, the portable file
 * open flow, the file password, the sandbox hand-offs, and the Accountant's Copy review, import,
 * cancel and open (test/dom/companyFileScreens.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('company file screens in the browser', () => {
  it('restore and open only after a look inside, ask for passwords, and send what the routes read', async () => {
    expectAllPassed(await runDomFile('test/dom/companyFileScreens.dom.tsx'), [
      'Restore from File: the backup is looked inside first, then restored only on confirm',
      'Restore from File: Cancel in the preview sends nothing more',
      'A damaged backup cannot be restored: the problems are listed and the button stays off',
      'A protected backup: the passwords are asked, asked again when wrong, and sent with the restore',
      'A protected backup: Cancel at the passwords shows why it could not be opened, and restores nothing',
      'A version from the backup history is looked inside and restored by its id',
      'A backup handed over by the desktop shell is read from disk by its ticket, not uploaded',
      'Restore Company as New sends the file and the new name, and lists the companies again',
      'Open Portable File: the file is checked first and restored as a new company file only on confirm',
      'Open Portable File: a protected file asks for its password, again when wrong, and the restore sends it',
      'Open Portable File in the desktop app: the shell opens the file, and the restored file can be opened',
      'File password: Set a password sends it once, checked against the confirm, and the card says Protected',
      'Sandbox: Try it on a copy makes the copy and hands it to the desktop app',
      'Sandbox: someone who is not an Admin of every company is told so and has no button',
      'Sandbox: Discard asks first, then goes back to the real books',
      'Sandbox: Keep as a training file sends the name and hands the training file to the desktop app',
      'Sandbox: when the copy could not be kept, the warning is shown before the app leaves',
      "Accountant's Copy: the changes file is reviewed first; a shared edit needs Keep mine; the import sends the same file",
      "Accountant's Copy: a file that is not a changes file is refused on the page and nothing is sent",
      "Accountant's Copy: Cancel the copy asks first, then unlocks the books",
      "Accountant's Copy: a protected transfer file asks for its password, then opens as a new company file",
    ]);
  }, 180_000);
});
