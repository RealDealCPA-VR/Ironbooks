/**
 * Build Assemblies: serial numbers and lots of the components, on Build and on Finalize (gap
 * audit G14), in a browser window (test/dom/assemblyComponents.dom.tsx).
 */
import { describe, expect, it } from 'vitest';
import { expectAllPassed, runDomFile } from './domHarness';

describe('build assemblies in the browser', () => {
  it('Build and Finalize send each tracked component’s lot and serial numbers', async () => {
    const results = await runDomFile('test/dom/assemblyComponents.dom.tsx');
    expectAllPassed(results);
    expect(results).toHaveLength(3);
  }, 240_000);
});
