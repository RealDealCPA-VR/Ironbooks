/**
 * Gap audit F19-06 to F19-10 and F33-10 (batch B091): ARCHITECTURE.md had drifted from the code.
 *  - Section 10 did not describe the Conversion Assistant at all (/api/conversion, conversion_runs,
 *    the report card, the list of what is left after converting).
 *  - Sections 8 to 14 listed as known limits problems the code has since fixed (settings written
 *    back whole, no 2FA recovery codes, reusable TOTP codes, the Accountant's Copy refusing Save
 *    Now, missing QB keys, Modal closing without asking, no DOM tests, ...), some "handed off" to
 *    notes that do not exist.
 *  - It named files that are elsewhere (app/deposits/depositEdit.ts is lib/depositEdit.ts).
 *
 * The document is read as text; the facts it states are checked against the code they name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { conversionChecklistSchema, conversionSchema, conversionSignOffSchema } from '@/lib/validation/conversion';
import { GLOBAL_SHORTCUTS, gridKeyAction, isEditableTarget } from '@/lib/shortcuts';
import { RECOVERY_CODE_COUNT } from '@/lib/services/recoveryCodes';

const ROOT = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r\n/g, '\n');
const doc = read('ARCHITECTURE.md');

/** One numbered section of the document, heading to the next heading of its level. */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}. `);
  expect(start, `section ${n}`).toBeGreaterThan(0);
  const end = doc.indexOf('\n## ', start + 4);
  return doc.slice(start, end < 0 ? undefined : end);
}

/** The bullet list under a section's "### <title>" heading. */
function list(n: number, title: string): string {
  const s = section(n);
  const start = s.indexOf(`### ${title}`);
  expect(start, `section ${n} ${title}`).toBeGreaterThan(0);
  const end = s.indexOf('\n### ', start + 4);
  return s.slice(start, end < 0 ? undefined : end);
}

describe('ARCHITECTURE.md names only files that exist', () => {
  it('every source file path in it is in the tree', () => {
    const paths = [
      ...new Set(
        [...doc.matchAll(/(?<![\w/.-])((?:app|lib|components|electron|test|scripts|mcp)\/[\w\-./[\]]+\.(?:tsx?|js|mjs|cjs))/g)].map((m) => m[1]),
      ),
    ].filter((p) => !p.includes('*'));
    expect(paths.length).toBeGreaterThan(300);
    expect(paths).toContain('lib/depositEdit.ts');
    expect(paths).not.toContain('app/deposits/depositEdit.ts');
    const missing = paths.filter((p) => !fs.existsSync(path.join(ROOT, p)));
    expect(missing, 'Correct these paths in ARCHITECTURE.md').toEqual([]);
  });

  it('points ?next= targets at lib/safeNext.ts, not a safeAppPath that never existed', () => {
    expect(doc).not.toMatch(/safeAppPath/);
    expect(section(14)).toContain('lib/safeNext.ts');
    expect(read('lib/safeNext.ts')).toMatch(/export function safeNext\(/);
  });

  it('sends nobody to handoff notes the repository does not have', () => {
    expect(doc).not.toMatch(/handed off|see handoffs/i);
  });
});

describe('section 10 describes the Conversion Assistant', () => {
  const s10 = section(10);

  it('names its route, table, screens and every module of lib/services/conversion', () => {
    for (const name of ['Conversion Assistant', '/api/conversion', 'conversion_runs', 'app/qb-import/ConversionAssistant.tsx', 'ReportCardView', 'AfterConversion']) {
      expect(s10, name).toContain(name);
    }
    expect(fs.existsSync(path.join(ROOT, 'drizzle/0098_conversion_runs.sql'))).toBe(true);
    const modules = fs
      .readdirSync(path.join(ROOT, 'lib/services/conversion'))
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(modules.length).toBeGreaterThanOrEqual(6);
    for (const f of modules) expect(s10, f).toContain(f);
  });

  it('names every action the route takes', () => {
    const actions = [...conversionSchema.shape.action.options, conversionSignOffSchema.shape.action.value, conversionChecklistSchema.shape.action.value];
    expect(actions).toEqual(['plan', 'opening', 'rehearse', 'run', 'sign-off', 'checklist']);
    for (const a of actions) expect(s10, a).toContain(`'${a}'`);
  });

  it('has rules and limits for it, and drops the two limits the code fixed', () => {
    const rules = list(10, 'Rules that always hold');
    expect(rules).toMatch(/Conversion Assistant conversion is all or nothing/);
    expect(rules).toMatch(/runTbOpening/);
    const limits = list(10, 'Known limits');
    expect(limits).toMatch(/at most 12 files, 60 MB/);
    // openItemsImport.ts itemKey: a numbered row's tag leaves the open amount out, and a moved
    // amount is reported as changed instead of becoming a second document.
    expect(limits).not.toMatch(/key a document by its open amount/);
    expect(read('lib/services/openItemsImport.ts')).toMatch(/NOT the open amount/);
    // accounts.ts updateAccount takes no code and refuses making a system account inactive.
    expect(limits).not.toMatch(/can still be renumbered or deactivated/);
    expect(read('lib/services/accounts.ts')).toMatch(/so it can't be made inactive/);
  });
});

describe('the known limits of sections 9, 12, 13 and 14 are still true', () => {
  it('section 9: reminder totals are home currency, automatic templates need more than Lists', () => {
    const limits = list(9, 'Known limits');
    expect(limits).not.toMatch(/Reminders totals add foreign-currency/);
    expect(read('lib/services/reminders.ts')).toMatch(/i\.homeAmount \?\? i\.amount/);
    expect(limits).toMatch(/assertMayAutomate/);
    expect(read('lib/services/recurring.ts')).toMatch(/if \(mode === 'automatic'\) await assertMayAutomate/);
  });

  it('section 12: settings merges, audit, Save Now, recovery codes, notices and TOTP reuse', () => {
    const limits = list(12, 'Known limits');
    expect(limits).not.toMatch(/read-modify-written/);
    expect(read('lib/services/company.ts')).toMatch(/settings: sql`coalesce\(\$\{companies\.settings\}, '\{\}'::jsonb\) \|\| \$\{JSON\.stringify\(settingsPatch\)\}::jsonb`/);
    expect(limits).not.toMatch(/updateCompany audits the whole settings object/);
    expect(limits).not.toMatch(/route gate does not allow/);
    const gate = read('lib/services/accountantCopy/routeGate.ts');
    expect(gate).toContain("'/api/company-file/save'");
    expect(gate).toContain("'/api/single-user'");
    expect(limits).not.toMatch(/no backup codes/);
    expect(RECOVERY_CODE_COUNT).toBe(10);
    expect(limits).toMatch(/ten recovery codes/);
    // ...and then the company file's recovery key (a file protected with passwords) still lets an
    // Admin in: /api/auth/recover sets a new password and turns their two-factor sign-in off.
    expect(limits).toMatch(/company file's recovery key/);
    expect(read('app/api/auth/recover/route.ts')).toMatch(/totpEnabled: false, totpSecret: null/);
    expect(limits).not.toMatch(/the UI does not say so/);
    expect(read('app/users/page.tsx')).toMatch(/setNotice\(n \?\? null\)/);
    expect(limits).not.toMatch(/TOTP codes can be reused/);
    expect(list(12, 'Rules that always hold')).toMatch(/totp_last_step/);
  });

  it('sections 13 and 14: DOM tests, Modal asks, Bank Review in one request, the QB keys', () => {
    const s13 = section(13);
    const s14 = section(14);
    for (const s of [s13, s14]) {
      expect(s).not.toMatch(/no DOM (test environment|in the vitest)/i);
      expect(s).not.toMatch(/without (asking|checking) (about|for) unsaved changes/);
    }
    expect(s13).toContain('test/domHarness.ts');
    expect(read('components/ui.tsx')).toMatch(/const attemptClose = React\.useCallback/);
    expect(s13).not.toMatch(/one request per unreviewed row/);
    expect(read('app/bank-review/page.tsx')).toMatch(/Match candidates for every unreviewed row in ONE request/);

    expect(s14).not.toMatch(/Missing QB keys/);
    const keys = GLOBAL_SHORTCUTS.map((k) => k.keys);
    for (const k of ['Ctrl+R', 'Ctrl+G', 'Ctrl+U', 'F2']) {
      expect(keys, k).toContain(k);
      expect(s14, k).toContain(k);
    }
    const lineKey = (letter: string) => gridKeyAction({ key: letter, ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }, { tag: 'input', type: 'text' });
    expect(lineKey('y')).toBe('copy-line');
    expect(lineKey('v')).toBe('paste-line');

    expect(s14).not.toMatch(/isEditableTarget counts checkboxes/);
    expect(isEditableTarget({ tagName: 'INPUT', type: 'checkbox' } as unknown as EventTarget)).toBe(false);
    expect(isEditableTarget({ tagName: 'INPUT', type: 'text' } as unknown as EventTarget)).toBe(true);
  });
});
