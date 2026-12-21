/**
 * Search hits open the record: the Employee Center opens /employees?focus=<id> in Edit Employee
 * (gap audit B202, bug 54), in a browser window (test/dom/employeeFocus.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('search hits open the employee, in the browser', () => {
  it('the Employee Center opens the employee named by ?focus', async () => {
    const results = await runDomFile('test/dom/employeeFocus.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(3);
  }, 240_000);
});
