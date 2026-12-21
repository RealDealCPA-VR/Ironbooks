/**
 * Gap audit B008 on screen (test/dom/voidFormsReceiptJob.dom.tsx): a voided estimate or sales
 * order keeps Print but not Email, and a sales receipt takes a Customer:Job that every line is
 * saved with.
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('void forms and sales receipt jobs in the browser', () => {
  it('void rows have no Email; the sales receipt Customer:Job field saves the job on the lines', async () => {
    const results = await runDomFile('test/dom/voidFormsReceiptJob.dom.tsx');
    expectAllPassed(results);
    expect(results.map((r) => r.name)).toEqual([
      'Estimates: a voided estimate keeps Print but has no Email',
      'Sales orders: a voided sales order keeps Print but has no Email',
      'Sales receipt: picking a Customer:Job sets the customer and saves every line with the job',
      'Sales receipt: an edit shows the job the lines were saved with',
    ]);
  }, 240_000);
});
