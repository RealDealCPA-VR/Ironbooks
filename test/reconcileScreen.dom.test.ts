/**
 * Reconcile screen: start, tick, Unmark All asks first (review item C5), Mark All, Finish and
 * Undo Last Reconciliation, in a browser window (test/dom/reconcileScreen.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('reconcile screen in the browser', () => {
  it('a reconciliation is started, ticked, finished and undone; Unmark All asks first', async () => {
    expectAllPassed(await runDomFile('test/dom/reconcileScreen.dom.tsx'));
  }, 180_000);
});
