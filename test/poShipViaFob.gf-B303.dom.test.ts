/**
 * Purchase order Ship Via and F.O.B. on the P.O. form (gap audit F49-04, batch B303), in a browser
 * window (test/dom/poShipViaFob.gf-B303.dom.tsx).
 */
import { describe, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('purchase order Ship Via and F.O.B. in the browser', () => {
  it('the form loads them and saves what is typed', async () => {
    expectAllPassed(await runDomFile('test/dom/poShipViaFob.gf-B303.dom.tsx'));
  }, 180_000);
});
