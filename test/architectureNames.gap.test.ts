/**
 * Gap audit F18-07: ARCHITECTURE.md named four functions that no longer existed
 * (redactCompanySettings, redactSecretsDeep, purchaseLayers, liabilityAccountForItem), so a reader
 * searching for them found nothing. The real ones are stripSecrets (lib/permissions/mask.ts),
 * insertLayersWorth and purchaseLayerRefs (lib/services/fifo.ts) and liabilityAccountResolver
 * (lib/services/liabilityPayments.ts).
 *
 * This test reads every code-style name in the document (a word in camelCase, such as
 * assertPeriodOpen) and looks for it in the source: the code of lib, app, components, electron, mcp,
 * scripts and the migrations, and the names of the files there (a test cited by name, such as
 * tieout.review4). A name found nowhere is a rename the document missed. KNOWN holds those seen in
 * the sections other work is refreshing, each with the name it should be.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const SKIP_DIRS = new Set(['node_modules', '.git', '_vr_tmp', 'dist', 'release', 'out', 'coverage']);
const CODE = /\.(ts|tsx|js|mjs|cjs|sql)$/;

/** Names the document gives that no source has yet, with what they should be. Fix the document, then remove the entry. */
const KNOWN: Record<string, string> = {};

function sourceText(): { code: string; fileNames: Set<string> } {
  let code = '';
  const fileNames = new Set<string>();
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (CODE.test(e.name)) {
        fileNames.add(e.name);
        // Test files are cited by name only: what they contain is not the code the document describes.
        if (!/\.test\.tsx?$/.test(e.name)) code += `${fs.readFileSync(p, 'utf8')}\n`;
      }
    }
  };
  for (const d of ['lib', 'app', 'components', 'electron', 'mcp', 'scripts', 'drizzle', 'test']) {
    if (fs.existsSync(path.join(ROOT, d))) walk(path.join(ROOT, d));
  }
  for (const f of ['middleware.ts']) {
    if (fs.existsSync(path.join(ROOT, f))) code += fs.readFileSync(path.join(ROOT, f), 'utf8');
  }
  return { code, fileNames };
}

/**
 * The camelCase words of the document, those after a module name included (posting.postJournalEntry),
 * but not the folders and file names of a path (lib/services/fiscalPeriods.ts).
 */
function docNames(doc: string): string[] {
  return [...new Set([...doc.matchAll(/(?<![\w/-])([a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)(?![\w-])/g)].map((m) => m[1]))];
}

describe('ARCHITECTURE.md names only code that exists', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'ARCHITECTURE.md'), 'utf8');
  const names = docNames(doc);
  const { code, fileNames } = sourceText();
  const words = new Set(code.match(/[A-Za-z_$][\w$]*/g) ?? []);
  const exists = (name: string) => words.has(name) || [...fileNames].some((f) => f.startsWith(`${name}.`));

  it('reads the names of the document', () => {
    expect(names.length).toBeGreaterThan(300);
    expect(names).toContain('postJournalEntry');
  });

  it('every camelCase name in it is in the source, beyond KNOWN', () => {
    const missing = names.filter((n) => !exists(n) && !KNOWN[n]);
    expect(missing, 'Rename these in ARCHITECTURE.md to what the code calls them now').toEqual([]);
  });

  it('the four names of F18-07 are gone and their real names are there', () => {
    for (const old of ['redactCompanySettings', 'redactSecretsDeep', 'purchaseLayers', 'liabilityAccountForItem']) {
      expect(names, old).not.toContain(old);
    }
    for (const now of ['stripSecrets', 'insertLayersWorth', 'purchaseLayerRefs', 'liabilityAccountResolver']) {
      expect(names, now).toContain(now);
      expect(exists(now), now).toBe(true);
    }
  });

  it('reads a camelCase word as a name, but not a path or a file name', () => {
    expect(
      docNames('posts through postJournalEntry (lib/services/fiscalPeriods.ts, app/api/bank-accounts), fifo.insertLayersWorth and payrollWave2.retest'),
    ).toEqual(['postJournalEntry', 'insertLayersWorth', 'payrollWave2']);
  });
});
