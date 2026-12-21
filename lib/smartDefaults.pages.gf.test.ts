/**
 * SMART_DATE_PAGES is the record of which transaction pages pick their own default date through
 * useSmartDefaults; PAGE_FORM_KEYS lists the pages whose date the generic filler in
 * components/PreferenceBehaviors.tsx sets. A page must be in exactly one of them: in both, two
 * fillers race over one field; in neither, "Default date: last date entered" stops working there.
 * This checks both lists against the pages that really call the hook.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { PAGE_FORM_KEYS, SMART_DATE_PAGES } from './smartDefaults';

const ROOT = process.cwd();
const CALL = /\buseSmartDefaults\(/;

/** Every .ts / .tsx source file under `dir` (tests left out), as paths relative to the repo. */
function sources(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      const p = path.join(abs, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(path.relative(ROOT, p).split(path.sep).join('/'));
    }
  };
  walk(path.join(ROOT, dir));
  return out;
}

/** "app/sales-orders/page.tsx" -> "/sales-orders"; null for anything that is not a page file. */
function pageRoute(file: string): string | null {
  const m = /^app\/(.+)\/page\.tsx$/.exec(file);
  return m ? `/${m[1]}` : null;
}

describe('SMART_DATE_PAGES matches the pages that pick their own date', () => {
  const callers = [...sources('app'), ...sources('components')].filter((f) =>
    CALL.test(fs.readFileSync(path.join(ROOT, f), 'utf8')),
  );

  it('every caller of useSmartDefaults is a page listed in SMART_DATE_PAGES, and every listed page calls it', () => {
    // A component calling the hook would hide which page sets its own date: list its pages instead.
    expect(callers.filter((f) => pageRoute(f) === null)).toEqual([]);
    expect(callers.map((f) => pageRoute(f)).sort()).toEqual([...SMART_DATE_PAGES].sort());
  });

  it('no page is filled both by its own form and by the generic filler', () => {
    const generic = Object.keys(PAGE_FORM_KEYS);
    // The generic filler matches a page and anything under it (components/PreferenceBehaviors.tsx).
    const both = SMART_DATE_PAGES.filter((s) => generic.some((g) => s === g || s.startsWith(g + '/')));
    expect(both).toEqual([]);
  });

  it('every page in either list exists', () => {
    for (const p of [...SMART_DATE_PAGES, ...Object.keys(PAGE_FORM_KEYS)]) {
      expect(fs.existsSync(path.join(ROOT, 'app', ...p.slice(1).split('/'), 'page.tsx')), p).toBe(true);
    }
  });
});
