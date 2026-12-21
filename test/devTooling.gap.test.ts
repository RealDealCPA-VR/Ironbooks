/**
 * Gap audit F25-08 / F30-09 / F51-01, F33-11 and F51-06: leftovers of the early cloud plan (Neon
 * Postgres and NextAuth on Vercel, never built) in the developer tooling.
 *  - The four db:* scripts ran drizzle-kit against DATABASE_URL, which nothing sets: the books are
 *    an embedded PGlite database per company file, and migrations are written by hand (drizzle/meta
 *    has snapshots only up to 0016, so `drizzle-kit generate` would write one huge wrong
 *    migration). The scripts and drizzle.config.ts are gone.
 *  - `npm run lint` ran `next lint` with no ESLint installed or configured.
 *  - The packaging exclusion list named packages the app no longer has, .gitignore kept a Vercel
 *    entry and .env.example said the cloud variables were kept "for reference".
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
type Pkg = {
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  build: { files: string[] };
};
const pkg = JSON.parse(read('package.json')) as Pkg;
const DB_SCRIPT = /\bdb:(generate|migrate|push|studio)\b/;

/** Every file under `dir` (no node_modules), for a text search. */
function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
    if (e.name === 'node_modules') continue;
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (/\.(ts|tsx|js|mjs|cjs|md|json|ya?ml)$/.test(e.name)) out.push(rel);
  }
  return out;
}

describe('drizzle-kit scripts of the cloud plan', () => {
  it('no npm script runs drizzle-kit, and its config file is gone', () => {
    for (const [name, cmd] of Object.entries(pkg.scripts)) {
      expect(name, name).not.toMatch(DB_SCRIPT);
      expect(cmd, name).not.toMatch(/drizzle-kit/);
    }
    expect(fs.existsSync(path.join(root, 'drizzle.config.ts'))).toBe(false);
  });

  it('nothing current tells anyone to run one (the historical planning documents say not to follow them)', () => {
    const current = [
      ...['lib', 'scripts', 'electron', 'mcp', 'app', 'components', '.github'].flatMap((d) => walk(d)),
      'AGENTS.md', 'README.md', 'ARCHITECTURE.md', 'DESKTOP.md', 'RELEASING.md', 'INSTALL.md',
      'MIGRATION.md', 'docs/agents/README.md', '.env.example',
    ];
    for (const f of current) expect(read(f), f).not.toMatch(DB_SCRIPT);
  });
});

describe('npm run lint', () => {
  it('is there only when there is a linter for it to run', () => {
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    expect('lint' in pkg.scripts, 'a lint script needs ESLint in the dependencies').toBe('eslint' in deps);
  });
});

describe('hosted-stack leftovers', () => {
  it('the packaging exclusion list names only packages that are in the installed tree', () => {
    const glob = pkg.build.files.find((f) => f.startsWith('!node_modules/{'));
    expect(glob).toBeDefined();
    const names = glob!.slice('!node_modules/{'.length, glob!.indexOf('}')).split(',');
    expect(names).toContain('next');
    const installed = Object.keys((JSON.parse(read('package-lock.json')) as { packages: Record<string, unknown> }).packages);
    // At any depth: npm may nest a package (sharp under next) or hoist it.
    const inTree = (n: string) =>
      n.startsWith('@')
        ? installed.some((k) => k.startsWith(`node_modules/${n}/`) || k.includes(`/node_modules/${n}/`))
        : installed.some((k) => k === `node_modules/${n}` || k.endsWith(`/node_modules/${n}`));
    expect(names.filter((n) => !inTree(n))).toEqual([]);
  });

  it('.gitignore has no Vercel entry and .env.example does not offer the cloud variables', () => {
    expect(read('.gitignore')).not.toMatch(/vercel/i);
    const env = read('.env.example');
    expect(env).not.toMatch(/Kept here only for reference|deploying the web build/);
    expect(env).not.toMatch(/^\s*#?\s*(DATABASE_URL|NEXTAUTH_\w+)\s*=/m);
    expect(env).toMatch(/Nothing reads DATABASE_URL or NEXTAUTH_\*/);
  });
});
