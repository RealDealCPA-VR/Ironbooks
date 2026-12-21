/**
 * The comments in lib/db/schema.ts are how a column's history is followed back to the migration
 * that added it, so they must name migrations that exist. And a table the comments call retired
 * must really be unused (and the other way round), so the next reader is not sent looking for
 * code that is gone.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SCHEMA = path.join(ROOT, 'lib', 'db', 'schema.ts');

function migrationNumbers(): Set<string> {
  const journal = JSON.parse(fs.readFileSync(path.join(ROOT, 'drizzle', 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string }[];
  };
  return new Set(journal.entries.map((e) => e.tag.slice(0, 4)));
}

/** The comment part of a line of TypeScript ('' when the line has none). */
function commentOf(line: string): string {
  const t = line.trim();
  if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) return t;
  const at = line.indexOf('//');
  if (at >= 0) return line.slice(at);
  const block = line.indexOf('/*');
  return block >= 0 ? line.slice(block) : '';
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !/\.dom\.tsx$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('lib/db/schema.ts comments', () => {
  it('cite only migrations that exist', () => {
    const known = migrationNumbers();
    const lines = fs.readFileSync(SCHEMA, 'utf8').split(/\r?\n/);
    const wrong: string[] = [];
    lines.forEach((line, i) => {
      for (const m of commentOf(line).matchAll(/\b(0\d{3})\b/g)) {
        if (!known.has(m[1])) wrong.push(`schema.ts:${i + 1} cites ${m[1]}: ${line.trim()}`);
      }
    });
    expect(wrong).toEqual([]);
    // The salesar columns came in with 0082 (there is no 0080).
    expect(known.has('0082')).toBe(true);
    expect(fs.existsSync(path.join(ROOT, 'drizzle', '0082_salesar.sql'))).toBe(true);
  });

  it('call backup_log retired, and nothing but the leave-it-out lists names it', () => {
    // The table from drizzle/0054 was replaced by the file-based backup history
    // (lib/services/backupHistory.ts); the "Needs attention" backup reminder reads that.
    const schema = fs.readFileSync(SCHEMA, 'utf8');
    const at = schema.indexOf("export const backupLog = pgTable('backup_log'");
    expect(at).toBeGreaterThan(0);
    const doc = schema.slice(schema.lastIndexOf('/**', at), at);
    expect(doc).toMatch(/Retired/);
    expect(doc).not.toMatch(/feeds the inbox/);

    const allowed = new Set(
      ['lib/db/schema.ts', 'lib/services/backup.ts', 'lib/services/periodCopy.ts'].map((f) => path.join(ROOT, f)),
    );
    const users: string[] = [];
    for (const dir of ['lib', 'app', 'components', 'electron', 'scripts']) {
      const abs = path.join(ROOT, dir);
      if (!fs.existsSync(abs)) continue;
      for (const f of sourceFiles(abs)) {
        if (allowed.has(f)) continue;
        // Code only: a comment may say the table is retired.
        const code = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
        if (/\bbackupLog\b|\bbackup_log\b/.test(code)) users.push(path.relative(ROOT, f));
      }
    }
    expect(users, 'a file uses the retired backup_log table: update its comment in schema.ts').toEqual([]);
    // The two places that leave it out of a per-company backup and a period copy still do.
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'services', 'backup.ts'), 'utf8')).toMatch(/\bbackup_log:/);
    expect(fs.readFileSync(path.join(ROOT, 'lib', 'services', 'periodCopy.ts'), 'utf8')).toMatch(/'backup_log'/);
  });
});
