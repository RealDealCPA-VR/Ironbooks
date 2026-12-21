/**
 * Gap audit batch B045, in a browser window (test/dom/gapfixB045.dom.tsx):
 *  - F56-11: the standard report viewer's Excel and PDF files hold the collapsed rows on screen,
 *    and the PDF prints the amounts in the Fonts & Numbers format.
 *  - F41-08 / F55-08: Preferences > Send Forms offers and saves the Scheduled Report email.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('standard report files and the Scheduled Report email template in the browser', () => {
  it('a collapsed report exports collapsed; the PDF uses the number format; Send Forms has the Scheduled Report email', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB045.dom.tsx'), [
      'Excel and PDF of a collapsed report hold the rows on screen; the PDF uses the number format',
      'Preferences > Send Forms offers the Scheduled Report email and saves its wording',
    ]);
  }, 180_000);
});
