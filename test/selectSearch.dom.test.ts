/**
 * Type to search any long drop-down list (components/SelectSearch.tsx), in a real browser window
 * (test/dom/selectSearch.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('search in long drop-down lists', () => {
  it('opens on a click or a letter, filters, chooses with Enter / Tab, Esc leaves it', async () => {
    expectAllPassed(await runDomFile('test/dom/selectSearch.dom.tsx'), [
      'A click on a long list opens a search box; typing filters; Enter chooses',
      'Typing a letter on the focused list starts the search; Tab chooses and moves on',
      'Several words in any order; Esc leaves the list as it was',
      'A short list stays a native drop-down',
      'Sales receipt: find an item on a line by typing part of its name',
    ]);
  }, 180_000);
});
