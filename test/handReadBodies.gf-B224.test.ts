/**
 * Gap audit F32-02 (batch B224): POST /api/condense and POST /api/currencies/home-currency-adjustment
 * read their body by hand, so an agent's describe_operation showed field names only. Each now
 * checks its body with a described schema in lib/validation (condense.ts, currencies.ts) after its
 * own checks.
 *
 * This reads the route files the way the registry generator does (scripts/agent-registry.mjs
 * collect(), in its own process, like the inline-schema test in agentSchemas.described.test.ts), so
 * it proves the generator finds the schemas without waiting for `npm run agent:registry` to
 * rewrite routes.generated.ts. The routes' answers are tested in
 * lib/services/hcaCondenseRoutes.gf-B224.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(__dirname, '..');

describe('the registry generator reads a body schema for condense and the home currency adjustment', () => {
  it('names the lib/validation schema each POST handler parses its body with', () => {
    const url = pathToFileURL(path.join(root, 'scripts', 'agent-registry.mjs')).href;
    const script =
      `import { collect } from ${JSON.stringify(url)};` +
      `const want = ['/api/condense', '/api/currencies/home-currency-adjustment'];` +
      `const out = {};` +
      `for (const r of collect()) if (want.includes(r.pattern)) out[r.pattern] = r.methods.POST ?? null;` +
      `console.log(JSON.stringify(out));`;
    const raw = execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', timeout: 110_000 });
    const found = JSON.parse(raw.trim().split('\n').pop() ?? '{}') as Record<string, { bodySchema: string | null; body: string; bodyFields?: string[] } | null>;

    expect(found['/api/condense']?.body).toBe('json');
    expect(found['/api/condense']?.bodySchema).toBe('@/lib/validation/condense#condenseSchema');
    // With a schema the generator no longer falls back to the field names it read by hand.
    expect(found['/api/condense']?.bodyFields).toBeUndefined();

    expect(found['/api/currencies/home-currency-adjustment']?.body).toBe('json');
    expect(found['/api/currencies/home-currency-adjustment']?.bodySchema).toBe('@/lib/validation/currencies#homeCurrencyAdjustmentSchema');
    expect(found['/api/currencies/home-currency-adjustment']?.bodyFields).toBeUndefined();
  }, 120_000);
});
