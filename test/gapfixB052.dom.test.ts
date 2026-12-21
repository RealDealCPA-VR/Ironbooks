/**
 * Gap audit batch B052, in a browser window (test/dom/gapfixB052.dom.tsx): the Reconcile screen
 * sends the exchange rate typed for a foreign account's adjustments and card payment (F57-03), and
 * the reconciliation reports open a row's transaction (QuickZoom, F09-02).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('gap audit B052 in the browser', () => {
  it('foreign reconcile rates are sent and reconciliation report rows QuickZoom', async () => {
    expectAllPassed(await runDomFile('test/dom/gapfixB052.dom.tsx'));
  }, 180_000);
});
