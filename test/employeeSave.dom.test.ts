/**
 * Employee Center: Add Employee and Edit Employee save the employee record (gap audit F33-06), in
 * a browser window (test/dom/employeeSave.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('saving an employee, in the browser', () => {
  it('Add Employee and Edit Employee send the record and keep what the server refused', async () => {
    const results = await runDomFile('test/dom/employeeSave.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(3);
  }, 240_000);
});
