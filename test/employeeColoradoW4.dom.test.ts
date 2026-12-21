/**
 * Employee Center: the Colorado DR 0004 Line 3 tax credit allowance is on the employee form and
 * kept on save (gap fix B242, F52-03), in a browser window (test/dom/employeeColoradoW4.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('the Colorado state W-4 on the employee form, in the browser', () => {
  it('shows, sends and keeps the DR 0004 Line 3 allowance', async () => {
    const results = await runDomFile('test/dom/employeeColoradoW4.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(2);
  }, 240_000);
});
