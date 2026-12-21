/**
 * Gap audit F25-03, F25-04, F25-05: two old planning documents read as current.
 *
 * - AUDIT_REMEDIATION.md (2026-06-06) had no historical banner, and its "Deferred" lists still
 *   asked for columns that exist now (#3, #44), for Plaid sync paging (#32, Plaid was removed)
 *   and for hardening a cloud (Neon) path that does not exist (#25 / #46 / #47).
 * - TODO-archive-2026-06-06.md still said "This file is the single source of truth", called the
 *   removed Plaid bank feeds code complete, and had 91 unticked boxes under a snapshot saying all
 *   was done. Six of its items were never built and were carried into no current list; crash
 *   reporting and telemetry contradict PRIVACY.md ("None.").
 *
 * Both now open with a banner like the December 2025 documents; the archive's banner names the
 * items never built and strikes telemetry. These tests also check the banners stay true.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const read = (f: string) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const exists = (f: string) => fs.existsSync(path.join(root, f));
/** The opening blockquote of a document, as one line of text. */
const banner = (f: string) => {
  const lines = read(f).split('\n');
  const end = lines.findIndex((l) => !l.startsWith('>'));
  return lines.slice(0, end).map((l) => l.replace(/^>\s?/, '')).join(' ');
};
const links = (text: string) => [...text.matchAll(/\]\(([^)#\s]+)\)/g)].map((m) => m[1]);

/** Source files of the app (not tests), to check what the banners say is or is not built. */
function appSource(): string {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx|js|cjs|mjs)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(fs.readFileSync(p, 'utf8'));
    }
  };
  for (const d of ['app', 'components', 'lib', 'electron']) walk(path.join(root, d));
  return out.join('\n');
}

describe('AUDIT_REMEDIATION.md', () => {
  const top = banner('AUDIT_REMEDIATION.md');

  it('opens with a historical banner that sends readers to PARITY.md for open work', () => {
    expect(read('AUDIT_REMEDIATION.md').startsWith('> **⚠️ HISTORICAL DOCUMENT')).toBe(true);
    expect(top).toMatch(/NOT a list of open work/);
    expect(top).toMatch(/"Deferred" lists are as they stood on 2026-06-06 and are not kept up to date/);
    expect(top).toMatch(/\[PARITY\.md\]\(PARITY\.md\) for open work/);
    for (const l of links(top)) expect(exists(l), l).toBe(true);
  });

  it('says which deferred items were built or no longer apply, and that is still so', () => {
    expect(top).toMatch(/#3 was built/);
    expect(top).toMatch(/#44 was built/);
    expect(top).toMatch(/#32 went with Plaid, which was removed on 2026-10-17/);
    expect(top).toMatch(/#25 \/ #46 \/ #47 no\s+longer apply: there is no cloud \(Neon\) path/);
    const schema = read('lib/db/schema.ts');
    // #3: customer payments carry their own currency and rate.
    expect(schema).toMatch(/Payment currency \+ rate to base[\s\S]{0,200}currency: varchar\('currency'[\s\S]{0,80}exchangeRate: decimal\('exchange_rate'/);
    // #44: credits are kept apart from cash on a bill.
    expect(schema).toMatch(/amountCredited: decimal\('amount_credited'/);
    // #32 and the cloud path: no Plaid and no cloud database client in the app or its packages.
    const pkg = read('package.json');
    expect(pkg).not.toMatch(/plaid|@neondatabase/i);
    expect(fs.readdirSync(path.join(root, 'app', 'api')).some((d) => /plaid/i.test(d))).toBe(false);
  });
});

describe('TODO-archive-2026-06-06.md', () => {
  const text = read('TODO-archive-2026-06-06.md');
  const top = banner('TODO-archive-2026-06-06.md');

  it('opens with a historical banner before its old "single source of truth" line', () => {
    expect(text.startsWith('> **⚠️ HISTORICAL DOCUMENT')).toBe(true);
    expect(text.indexOf('HISTORICAL DOCUMENT')).toBeLessThan(text.indexOf('This file is the single source of truth.'));
    expect(top).toMatch(/NOT the current plan/);
    expect(top).toMatch(/a `\[ \]` here does not mean it is still to do/);
    expect(top).toMatch(/Plaid bank feeds it calls code complete were removed on 2026-10-17/);
    expect(top).toMatch(/\[PARITY\.md\]\(PARITY\.md\)/);
    for (const l of links(top)) expect(exists(l), l).toBe(true);
  });

  it('names every item never built, each waiting on a decision, and strikes telemetry', () => {
    for (const item of ['QBXML import (10.1)', 'export in QBO format (10.2', 'system tray icon', 'recent-files jump list (11.3)', 'translations (i18n, 11.5)', 'virtualized tables for very large lists (11.7)']) {
      expect(top, item).toContain(item);
    }
    expect(top).toMatch(/each waiting on a decision \(build it and add it to PARITY\.md, or drop it\)/);
    expect(top).toMatch(/Crash reporting and telemetry \(11\.6\) are dropped/);
    expect(text).toMatch(/^- \[ \] ~~11\.6 Crash reporting \+ opt-in telemetry[^\n]*~~ \*\*Dropped\*\*/m);
    // The reason: the privacy page promises none.
    expect(read('PRIVACY.md')).toMatch(/\| Telemetry \/ analytics \/ crash reports \| \*\*None\.\*\* \|/);
  });

  it('the items it calls never built are still not in the code (update the banner when one is)', () => {
    const src = appSource();
    expect(src.length).toBeGreaterThan(1_000_000);
    expect(src).not.toMatch(/qbxml/i);
    expect(src).not.toMatch(/new Tray\(|setJumpList|addRecentDocument/);
    expect(src).not.toMatch(/crashReporter/);
    expect(src).not.toMatch(/from ['"](i18next|react-i18next|next-intl|react-window|react-virtualized|@tanstack\/react-virtual)['"]/);
  });
});
