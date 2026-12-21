/**
 * The report toolbar's Email (through the mail server), the report it names for the Print right,
 * and the custom header kept with a memorized report (gap audit B011), in a browser window
 * (test/dom/reportToolbar.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('report toolbar in the browser', () => {
  it('emails the report, names it for the Print right, and memorizes its custom header', async () => {
    expectAllPassed(await runDomFile('test/dom/reportToolbar.dom.tsx'));
  }, 180_000);
});
