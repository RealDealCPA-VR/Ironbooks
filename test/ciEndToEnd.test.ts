/**
 * Gap audit F33-04 / F51-03: none of the end-to-end scripts ran in CI or before a release. The CI
 * build job now runs the built-server smoke (npm run test:e2e), the crawl of every page and API
 * route (npm run test:crawl) and the company file on two workstations (npm run test:e2e:file) on
 * the production build it has just made, and RELEASING.md lists the packaged-app end-to-end scripts
 * to run by hand on the commit being tagged.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const releasing = fs.readFileSync(path.join(root, 'RELEASING.md'), 'utf8').replace(/\r\n/g, '\n');
const scripts = (JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;

describe('end-to-end scripts in CI and before a release', () => {
  it('the CI build job runs the built-server smoke after the production build', () => {
    const job = ci.slice(ci.indexOf('\n  build:'));
    const build = job.indexOf('run: npm run build');
    const e2e = job.indexOf('run: npm run test:e2e\n');
    expect(build).toBeGreaterThan(0);
    expect(e2e, 'npm run test:e2e in the build job').toBeGreaterThan(build);
    expect(scripts['test:e2e']).toBe('node scripts/e2e.mjs');
  });

  it('the CI build job crawls every page and API route of that build', () => {
    const job = ci.slice(ci.indexOf('\n  build:'));
    const build = job.indexOf('run: npm run build');
    const crawl = job.indexOf('run: npm run test:crawl\n');
    expect(crawl, 'npm run test:crawl in the build job').toBeGreaterThan(build);
    expect(scripts['test:crawl']).toBe('node scripts/crawl.mjs');
    // The crawl took 177 s on a fast computer; the job leaves room for a slower runner.
    expect(Number(/timeout-minutes: (\d+)/.exec(job)?.[1])).toBeGreaterThanOrEqual(45);
  });

  it('the CI build job opens one company file on two workstations with that build', () => {
    const job = ci.slice(ci.indexOf('\n  build:'));
    const crawl = job.indexOf('run: npm run test:crawl\n');
    const file = job.indexOf('run: npm run test:e2e:file\n');
    expect(file, 'npm run test:e2e:file in the build job').toBeGreaterThan(crawl);
    expect(crawl).toBeGreaterThan(job.indexOf('run: npm run build'));
    expect(scripts['test:e2e:file']).toBe('node scripts/e2e-company-file.mjs');
  });

  it("the servers of the crawl and the company file keep idle connections open over Next's start-up pause", () => {
    // Next loads every route module just after it starts and answers nothing for several seconds;
    // a kept-alive connection idle over that pause outlived Node's 5 s keep-alive timeout and was
    // dropped (ECONNRESET), which the crawl counts as an error and which failed the company file's
    // "A's sign-in does not carry over" (gap audit F51-03).
    for (const script of ['crawl.mjs', 'e2e-company-file.mjs']) {
      const text = fs.readFileSync(path.join(root, 'scripts', script), 'utf8');
      const timeout = Number(/KEEP_ALIVE_TIMEOUT: '(\d+)'/.exec(text)?.[1]);
      expect(timeout, script).toBeGreaterThanOrEqual(60_000);
    }
  });

  it('RELEASING.md names every other end-to-end script to run before tagging', () => {
    const before = releasing.slice(releasing.indexOf('## Before tagging'), releasing.indexOf('## Cut a release'));
    const others = Object.keys(scripts).filter((k) => (k.startsWith('test:e2e') && k !== 'test:e2e') || k === 'test:crawl');
    expect(others.length).toBeGreaterThanOrEqual(8);
    for (const k of others) expect(before, k).toContain(`npm run ${k}`);
  });
});
