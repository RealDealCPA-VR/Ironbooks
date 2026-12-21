/**
 * FIFO costing on the inventory screens (gap audit F40-08, F40-03, F07-02; batch B019), in a
 * browser window (test/dom/fifoCostNotes.dom.tsx): the FIFO Consume and Build Assemblies notes say
 * what is really posted, and the Batch Count grid counts FIFO items.
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('FIFO costing on the inventory screens', () => {
  it('notes match what is posted, and FIFO items can be counted', async () => {
    expectAllPassed(await runDomFile('test/dom/fifoCostNotes.dom.tsx'));
  }, 180_000);
});
