/**
 * Receive Payments: a new payment is applied and saved; a form open past midnight keeps what was
 * typed (review item C9); a slow answer for an earlier payment does not take the form over (C8).
 * In a browser window (test/dom/receivePayments.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('receive payments in the browser', () => {
  it('a payment is saved, survives midnight, and late answers are dropped', async () => {
    expectAllPassed(await runDomFile('test/dom/receivePayments.dom.tsx'));
  }, 180_000);
});
