/**
 * Custom fields on the vendor and item forms (gap audit G15), in a browser window
 * (test/dom/recordCustomFields.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('custom fields on vendors and items in the browser', () => {
  it('the forms show the defined fields and save their values', async () => {
    const results = await runDomFile('test/dom/recordCustomFields.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(3);
  }, 240_000);
});
