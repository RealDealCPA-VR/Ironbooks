/**
 * The Conversion Assistant's "How much history?" choice: Full history from the General Ledger
 * (gap audit F03-01 / F16-03 / F43-03), in a real browser window
 * (test/dom/conversionFullHistory.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Conversion Assistant: full history', () => {
  it('offers Full history with its own checklist and sends the choice with every request', async () => {
    expectAllPassed(await runDomFile('test/dom/conversionFullHistory.dom.tsx'), [
      'Full history: its own checklist, the choice goes with every request, rehearse, then convert',
      'Changing the choice reads the files again for it and drops a rehearsal made for the other',
    ]);
  }, 180_000);
});
