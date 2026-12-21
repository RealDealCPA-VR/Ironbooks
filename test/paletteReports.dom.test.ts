/**
 * The command bar (Ctrl+K) finds every report by its name (gap audit B007), in a browser window
 * (test/dom/paletteReports.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('reports in the command bar, in the browser', () => {
  it('a report typed by name is offered, first when named in full, and only when it may be opened', async () => {
    const results = await runDomFile('test/dom/paletteReports.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(4);
  }, 240_000);
});
