/**
 * The report toolbar follows the report's Print right on all five buttons (gap audit F31-04), in a
 * browser window (test/dom/reportPrintRight.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('report toolbar and the Print right in the browser', () => {
  it('greys out CSV, Excel, PDF, Print and Email without the report\'s Print right', async () => {
    expectAllPassed(await runDomFile('test/dom/reportPrintRight.dom.tsx'));
  }, 180_000);
});
