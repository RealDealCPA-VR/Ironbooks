/**
 * Gap audit F17-08 / F25-07, F15-11, F15-12 and F20-08: hand-written documents that had drifted
 * from the code and from each other.
 *  - AGENTS.md and docs/agents/README.md said ARCHITECTURE.md had fourteen sections; the fifteenth,
 *    agent access, was missing from the index a coding agent reads first.
 *  - docs/START-HERE.md and the kb sent macOS and Linux users to INSTALL.md, which covered Windows
 *    only, although package.json builds a dmg, an AppImage and a deb.
 *  - INSTALL.md said "Nothing leaves your machine" and PRIVACY.md's opening said the app makes no
 *    connection you have not turned on, while update checks are on by default (lib/net/policy.ts).
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_NETWORK_POLICY } from '@/lib/net/policy';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

describe('the ARCHITECTURE.md index for coding agents', () => {
  const sections = [...read('ARCHITECTURE.md').matchAll(/^## (\d+)\. (.+)$/gm)].map((m) => ({ n: Number(m[1]), title: m[2] }));

  it('AGENTS.md and docs/agents/README.md give the number of sections ARCHITECTURE.md has', () => {
    expect(sections.length).toBeGreaterThanOrEqual(15);
    expect(sections.map((s) => s.n)).toEqual(sections.map((_, i) => i + 1));
    const count = WORDS[sections.length];
    expect(read('AGENTS.md')).toMatch(new RegExp(`in ${count} sections`));
    expect(read('docs/agents/README.md')).toMatch(new RegExp(`${count[0].toUpperCase()}${count.slice(1)} sections by subsystem`));
    for (const f of ['AGENTS.md', 'docs/agents/README.md']) {
      expect(read(f), f).not.toMatch(new RegExp(`\\b${WORDS[sections.length - 1]} sections`, 'i'));
    }
  });

  it('the section table of docs/agents/README.md has a row for every section, agent access included', () => {
    const rows = [...read('docs/agents/README.md').matchAll(/^\| (\d+) \| ([^|]+) \|/gm)].map((m) => Number(m[1]));
    expect(rows).toEqual(sections.map((s) => s.n));
    expect(sections[14].title).toMatch(/^Agent access/);
    expect(read('docs/agents/README.md')).toMatch(/^\| 15 \| Agent access/m);
  });
});

describe('INSTALL.md for macOS and Linux', () => {
  type Pkg = { scripts: Record<string, string>; build: { mac: { target: string[] }; linux: { target: string[] } } };
  const pkg = JSON.parse(read('package.json')) as Pkg;
  const install = read('INSTALL.md');
  const section = install.slice(install.indexOf('## macOS and Linux'), install.indexOf('\n## ', install.indexOf('## macOS and Linux') + 4));

  it('has the build steps for the targets package.json builds', () => {
    expect(install).toContain('## macOS and Linux (build it yourself)');
    expect(pkg.scripts['desktop:dist']).toMatch(/electron-builder/);
    expect(section).toContain('npm run desktop:dist');
    expect(pkg.build.mac.target).toContain('dmg');
    expect(pkg.build.linux.target).toEqual(expect.arrayContaining(['AppImage', 'deb']));
    for (const ext of ['.dmg', '.AppImage', '.deb']) expect(section, ext).toContain(ext);
  });

  it('the pointers that send macOS and Linux users there still say INSTALL.md', () => {
    expect(read('docs/START-HERE.md')).toContain('(../INSTALL.md#macos-and-linux-build-it-yourself)');
    expect(read('lib/kb/articles.ts')).toMatch(/macOS and Linux: build it from the source code for now \(see INSTALL\.md\)/);
  });
});

describe('what leaves the computer', () => {
  it('update checks really are on by default (what the documents now say)', () => {
    expect(DEFAULT_NETWORK_POLICY.cloudOptIn.updates).toBe(true);
    expect(DEFAULT_NETWORK_POLICY.cloudOptIn.ai).toBe(false);
    expect(DEFAULT_NETWORK_POLICY.cloudOptIn.email).toBe(false);
  });

  it('INSTALL.md no longer says nothing leaves, and points to PRIVACY.md for what can', () => {
    const install = read('INSTALL.md');
    expect(install).not.toMatch(/Nothing leaves your machine/);
    expect(install).toMatch(/Your company data stays on your computer/);
    expect(install).toMatch(/\[PRIVACY\.md\]\(\.\/PRIVACY\.md\): the check for app\s+updates, which is on by default/);
  });

  it("PRIVACY.md's opening says the company file is one file and names the update check as on by default", () => {
    const opening = read('PRIVACY.md').split('\n## ')[0];
    expect(opening).not.toMatch(/is a folder/);
    expect(opening).not.toMatch(/makes no network\s+connection you have not turned on/);
    expect(opening).toMatch(/one file \(such as `ABC Company\.ironbooks`\)/);
    expect(opening).toMatch(/The one\s+connection that is on by default is the check for app updates/);
  });
});
