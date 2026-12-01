/**
 * Resize report columns by dragging a heading's edge
 * (app/reports/_components/ReportColumnSizer.tsx), in a real browser window
 * (test/dom/reportColumns.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('report column widths', () => {
  it('drag to resize, remembered per report, double-click to reset', async () => {
    expectAllPassed(await runDomFile('test/dom/reportColumns.dom.tsx'), [
      'Dragging a heading edge resizes that column, without sorting, and is remembered',
      'A column can be made narrower; double-clicking the edge resets the widths',
    ]);
  }, 180_000);
});
