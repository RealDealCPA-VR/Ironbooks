/**
 * Packages the code uses but does not declare. A package that is installed only because another
 * one depends on it can disappear with any dependency change, so:
 *
 *  - every package the code imports is named in package.json (but for the few waiting to be added
 *    below: the list may only shrink);
 *  - ajv, which the JSON Schema checks of the agent tools need, is loaded through
 *    test/helpers/ajv.ts by every test that uses it, so without it those checks fail, saying why,
 *    and are never skipped.
 */
import fs from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { AJV_MISSING, ajv2020, loadRequired } from './helpers/ajv';

const ROOT = path.resolve(__dirname, '..');

/** The folders whose code runs or is tested with this package.json, and the files at the top. */
const SOURCE_DIRS = ['app', 'components', 'lib', 'electron', 'mcp', 'scripts', 'test', 'types'];
const SOURCE_FILE = /\.(?:c|m)?[jt]sx?$/;

/**
 * Imported today but not yet in package.json: each is installed only because another package
 * brings it (ajv and app-builder-lib with electron-builder, esbuild with drizzle-kit, js-yaml with
 * electron-updater). They wait for a devDependencies entry and a refreshed package-lock.json; take
 * each off this list when it is declared.
 */
const WAITING_FOR_PACKAGE_JSON = ['ajv', 'app-builder-lib', 'esbuild', 'js-yaml'];

function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (SOURCE_FILE.test(e.name)) out.push(p);
    }
  };
  for (const d of SOURCE_DIRS) walk(path.join(ROOT, d));
  for (const f of fs.readdirSync(ROOT)) if (SOURCE_FILE.test(f) && fs.statSync(path.join(ROOT, f)).isFile()) out.push(path.join(ROOT, f));
  return out;
}

/** The package an import names ("next/server" -> "next", "@scope/pkg/x" -> "@scope/pkg"), or null for a file or a built-in. */
function packageOf(spec: string): string | null {
  if (spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('@/') || spec.startsWith('node:') || /^[a-zA-Z]:[\\/]/.test(spec)) return null;
  const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
  return builtinModules.includes(name) ? null : name;
}

const rel = (f: string) => path.relative(ROOT, f).replace(/\\/g, '/');

describe('every package the code uses is declared in package.json', () => {
  it('no import, require or import() names a package that package.json leaves out (but for those waiting to be added)', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const declared = new Set([...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]);
    const undeclared = new Map<string, Set<string>>();
    const files = sourceFiles();
    expect(files.length).toBeGreaterThan(1_000);
    for (const file of files) {
      // TypeScript's own scanner: static imports, export ... from, require('x') and import('x').
      const { importedFiles } = ts.preProcessFile(fs.readFileSync(file, 'utf8'), true, true);
      for (const { fileName } of importedFiles) {
        const name = packageOf(fileName);
        if (!name || declared.has(name)) continue;
        if (!undeclared.has(name)) undeclared.set(name, new Set());
        undeclared.get(name)!.add(rel(file));
      }
    }
    const notWaiting = Object.fromEntries([...undeclared].filter(([n]) => !WAITING_FOR_PACKAGE_JSON.includes(n)).map(([n, where]) => [n, [...where].sort()]));
    expect(notWaiting, 'imported but not in package.json: add each to dependencies (the app needs it) or devDependencies (tests and scripts only)').toEqual({});
    const settled = WAITING_FOR_PACKAGE_JSON.filter((n) => declared.has(n) || !undeclared.has(n));
    expect(settled, 'declared in package.json now, or no longer imported: take these off WAITING_FOR_PACKAGE_JSON').toEqual([]);
  }, 60_000);

  it('can tell a package from a file or a built-in', () => {
    expect(packageOf('next/server')).toBe('next');
    expect(packageOf('@electric-sql/pglite/vector')).toBe('@electric-sql/pglite');
    expect(packageOf('ajv/dist/2020')).toBe('ajv');
    for (const spec of ['./x', '../x', '@/lib/money', 'node:fs', 'fs/promises', 'path', 'C:\\x.js']) expect(packageOf(spec), spec).toBeNull();
  });
});

describe('the JSON Schema checks of the agent tools cannot go quiet', () => {
  it('ajv is installed here, and is the draft 2020-12 validator in strict mode', () => {
    const Ajv2020 = ajv2020();
    expect(Ajv2020).toBeTypeOf('function');
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    // prefixItems is draft 2020-12 only: an older dialect refuses it in strict mode.
    const validate = ajv.compile({ type: 'array', prefixItems: [{ type: 'string' }], minItems: 1, items: false });
    expect(validate(['a'])).toBe(true);
    expect(validate(['a', 'b'])).toBe(false);
    expect(validate([1])).toBe(false);
  });

  it('a package that cannot be loaded fails the test that asked for it, saying what is missing', () => {
    const load = () => createRequire(import.meta.url)('ironbooks-no-such-package/dist/2020');
    expect(() => loadRequired(load, AJV_MISSING)).toThrow(AJV_MISSING);
    expect(() => loadRequired(load, AJV_MISSING)).toThrow(/ironbooks-no-such-package/);
    // A module with a default export gives the default; one without gives the module itself.
    expect(loadRequired(() => ({ default: 7 }), 'x')).toBe(7);
    expect(loadRequired(() => 'whole', 'x')).toBe('whole');
  });

  it('no test loads ajv on its own or skips when it is missing: they all go through test/helpers/ajv.ts', () => {
    const helper = path.join(ROOT, 'test', 'helpers', 'ajv.ts');
    const self = path.join(ROOT, 'test', 'declaredPackages.gf-B085.test.ts');
    // A quoted "ajv" or "ajv/..." specifier, however it is loaded (import, require, createRequire(...)(...)).
    const loadsAjv = new RegExp(`['"\`]ajv(?:/[^'"\`]*)?['"\`]`);
    const skipsWithoutAjv = /\.skipIf\(\s*!\s*ajv/i;
    const users: string[] = [];
    const offenders: string[] = [];
    for (const file of sourceFiles()) {
      if (file === helper || file === self) continue;
      const src = fs.readFileSync(file, 'utf8');
      if (/\bajv2020\(\)/.test(src)) users.push(rel(file));
      if (loadsAjv.test(src)) offenders.push(`${rel(file)}: loads ajv itself`);
      if (skipsWithoutAjv.test(src)) offenders.push(`${rel(file)}: skips its JSON Schema checks without ajv`);
    }
    expect(offenders).toEqual([]);
    // The five files that hold the agent tools' schemas to JSON Schema 2020-12 all still do.
    expect(users).toEqual(
      expect.arrayContaining([
        'lib/agent/jsonSchema.test.ts',
        'lib/agent/operations/schemas.test.ts',
        'test/mcp/entryTools.test.ts',
        'test/mcp/operations.test.ts',
        'test/mcp/reportTools.test.ts',
      ]),
    );
  }, 60_000);
});
