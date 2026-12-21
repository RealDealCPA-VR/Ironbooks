/**
 * Help & Glossary shows the QuickBooks names list (gap fix B064, F21-12), in a browser window
 * (test/dom/helpQuickBooksNames.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('Help & Glossary QuickBooks names in the browser', () => {
  it('lists every QuickBooks name with a link to its Ironbooks screen', async () => {
    expectAllPassed(await runDomFile('test/dom/helpQuickBooksNames.dom.tsx'));
  }, 180_000);
});
