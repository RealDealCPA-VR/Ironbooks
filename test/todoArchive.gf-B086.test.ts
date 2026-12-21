/**
 * TODO.md is the frozen record of the 2026-06-09 audit (gap audit F07-01, F08-03, F09-04, F10-11,
 * F11-09).
 *
 * Its header still called it the source of truth for remaining work, said every item was done,
 * and pointed at `audit-findings.json` for the detail, a file taken out of the tree in commit
 * b5851c8f. Five older root documents sent readers to TODO.md "for the roadmap". The open work
 * is tracked in PARITY.md, so the header now says the file is archived, sends readers there, and
 * says how to read the old detail file from git history.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const exists = (f: string) => fs.existsSync(path.join(root, f));

const todo = read('TODO.md');
/** Everything above the first section after the status block: the part people read first. */
const header = todo.slice(0, todo.indexOf('\n## Execution plan'));

describe('the TODO.md header', () => {
  it('is found', () => {
    expect(todo.indexOf('\n## Execution plan')).toBeGreaterThan(0);
  });

  it('says it is an archived record and sends readers to PARITY.md for open work', () => {
    expect(header).not.toMatch(/source of truth for remaining work/i);
    expect(header).toMatch(/Archived record of the 2026-06-09 audit/);
    expect(header).toContain('[PARITY.md](PARITY.md)');
    expect(exists('PARITY.md')).toBe(true);
  });

  it('does not claim, as current, that every item is done', () => {
    expect(header).not.toMatch(/^## .*100% COMPLETE/m);
    expect(header).not.toContain('Every item in this file is done.');
    expect(header).toMatch(/^## .*Status as recorded on 2026-06-09/m);
  });

  it('names the PARITY.md section that checks the old "100% complete" claim, and it exists', () => {
    expect(header.replace(/\n> /g, ' ')).toContain('"0. Checking the TODO.md "100% complete" claim"');
    expect(read('PARITY.md')).toMatch(/^## 0\. Checking the TODO\.md "100% complete" claim$/m);
  });

  it('links only to files that exist', () => {
    const links = [...header.matchAll(/\]\(([^)#\s]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(exists(l), l).toBe(true);
  });

  it('names no file that is gone unless it says how to read it from git history', () => {
    const named = [...header.matchAll(/`([\w./-]+\.(?:md|json|js|cjs|mjs|ts))`/g)].map((m) => m[1]);
    expect(named).toContain('audit-findings.json');
    for (const f of named) {
      if (exists(f)) continue;
      const fromHistory = new RegExp(`\`git show [0-9a-f]{7,40}:${f.replace(/[.]/g, '\\.')}\``);
      expect(header, `${f} is not in the tree`).toMatch(fromHistory);
    }
  });
});

describe('the older root documents', () => {
  const docs = fs.readdirSync(root).filter((f) => f.endsWith('.md') && f !== 'TODO.md');

  it('no longer send readers to TODO.md for the roadmap', () => {
    expect(docs).toEqual(expect.arrayContaining(['GETTING_STARTED.md', 'SUMMARY.md', 'IMPLEMENTATION_GUIDE.md', 'PROJECT_SPEC.md', 'PUSH_TO_GITHUB.md']));
    for (const f of docs) {
      const text = read(f);
      expect(text, f).not.toMatch(/roadmap[^.\n]*\[TODO\.md\]|\[TODO\.md\]\(TODO\.md\)[^.\n]*roadmap/i);
    }
  });

  it('send readers to PARITY.md for open work instead', () => {
    for (const f of ['GETTING_STARTED.md', 'SUMMARY.md', 'IMPLEMENTATION_GUIDE.md', 'PROJECT_SPEC.md', 'PUSH_TO_GITHUB.md']) {
      expect(read(f).split('\n').slice(0, 6).join('\n'), f).toMatch(/open work[^\n]*\[PARITY\.md\]\(PARITY\.md\)|\[PARITY\.md\]\(PARITY\.md\) for open work/);
    }
  });
});
