/**
 * Gap audit F20-10: the README said "9,100+" tests in its badge and its stat tile and "850 files ·
 * 9,100+ tests" beside `npm test`, while the suite had grown to more than 1,000 files and 13,300
 * tests (the last full run counted 13,365 passed in 1,018 files). docs/agents/README.md said the
 * full run was "about 850 files".
 *
 * The number of tests that pass is known only from a full run, so this test checks what can be
 * counted without one: the three README figures agree, the file count is no more than the files
 * `npm test` runs, and neither figure has fallen far behind what is in the tree (a quarter or
 * more), so they are refreshed as the suite grows.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const num = (s: string) => Number(s.replace(/,/g, ''));

/** Every file vitest.config.ts includes: lib/**\/*.test.ts and test/**\/*.test.ts. */
function testFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.test.ts')) out.push(p);
    }
  };
  walk(path.join(root, 'lib'));
  walk(path.join(root, 'test'));
  return out;
}

/**
 * The it( / test( calls written in those files. A loop or it.each runs one written test many
 * times, so the suite runs more tests than this (13,365 when about 12,000 were written).
 */
function writtenTests(files: string[]): number {
  const call = /(?:^|[^\w.$])(?:it|test)(?:\.(?:each|skip|only|todo|concurrent|fails|sequential)\b[^(\n]*)?\(/gm;
  return files.reduce((n, f) => n + (fs.readFileSync(f, 'utf8').match(call) ?? []).length, 0);
}

describe('README test figures', () => {
  const readme = read('README.md');
  const badge = /img\.shields\.io\/badge\/tests-([\d%C]+)%2B%20passing/.exec(readme);
  const tile = /<h3>([\d,]+)\+<\/h3>Automated tests/.exec(readme);
  const npmTest = /^npm test\s+# ([\d,]+)\+ files · ([\d,]+)\+ tests/m.exec(readme);

  it('are all there', () => {
    expect(badge, 'badge').not.toBeNull();
    expect(tile, 'stat tile').not.toBeNull();
    expect(npmTest, 'npm test line').not.toBeNull();
  });

  it('give the same number of tests in the badge, the stat tile and beside npm test', () => {
    const fromBadge = num(badge![1].replace(/%2C/g, ','));
    expect(num(tile![1])).toBe(fromBadge);
    expect(num(npmTest![2])).toBe(fromBadge);
  });

  it('do not claim more test files than npm test runs, nor fall far behind them', () => {
    const files = testFiles().length;
    const claimed = num(npmTest![1]);
    expect(claimed).toBeLessThanOrEqual(files);
    expect(claimed, `README says ${claimed}+ files; there are ${files}`).toBeGreaterThanOrEqual(Math.floor(files * 0.75));
  });

  it('do not fall far behind the tests written in those files', () => {
    const written = writtenTests(testFiles());
    const claimed = num(npmTest![2]);
    expect(written).toBeGreaterThan(10_000);
    expect(claimed, `README says ${claimed}+ tests; ${written} are written`).toBeGreaterThanOrEqual(Math.floor(written * 0.75));
    // Loops and it.each add some, but not half as many again.
    expect(claimed).toBeLessThanOrEqual(Math.ceil(written * 1.5));
  });
});

describe('docs/agents/README.md', () => {
  it('gives a size for the full run that is not out of date', () => {
    const m = /The full test run is long \(more than ([\d,]+) files/.exec(read('docs/agents/README.md'));
    expect(m).not.toBeNull();
    const files = testFiles().length;
    expect(num(m![1])).toBeLessThanOrEqual(files);
    expect(num(m![1])).toBeGreaterThanOrEqual(Math.floor(files * 0.75));
    expect(read('docs/agents/README.md')).not.toMatch(/about 850 files/);
  });
});
