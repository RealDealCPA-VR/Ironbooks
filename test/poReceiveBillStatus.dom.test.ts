/**
 * Purchase Orders' Receive & Bill window: Received and Billed apart (gap audit F28-06 / F40-12),
 * in a browser window (test/dom/poReceiveBillStatus.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('purchase order Receive & Bill in the browser', () => {
  it('shows ordered, received, billed and remaining per line', async () => {
    expectAllPassed(await runDomFile('test/dom/poReceiveBillStatus.dom.tsx'));
  }, 180_000);
});
