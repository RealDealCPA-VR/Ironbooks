/**
 * Gap fix B061 (F30-05, F48-11): Error Review's help promised a "miscategorized entries" check
 * that no rule makes. The scan (lib/services/errorDetection.ts) produces four kinds of finding;
 * the help article, the screen's labels and the scan must name the same four, so the help never
 * promises a check that does not run and a new rule never shows up unlabelled.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { KB_ARTICLES } from '@/lib/kb/articles';

const ROOT = process.cwd();
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** The error types the scan writes: every `errorType: '<type>'` in the service. */
function producedTypes(): string[] {
  const src = read('lib/services/errorDetection.ts');
  return [...new Set([...src.matchAll(/errorType:\s*'([a-z_]+)'/g)].map((m) => m[1]))].sort();
}

/** The keys of the Error Review screen's ERROR_TYPE_LABELS. */
function labelledTypes(): string[] {
  const src = read('app/errors/page.tsx');
  const block = src.slice(src.indexOf('const ERROR_TYPE_LABELS'), src.indexOf('};', src.indexOf('const ERROR_TYPE_LABELS')));
  return [...block.matchAll(/^\s*([a-z_]+):/gm)].map((m) => m[1]).sort();
}

describe('Error Review says what the scan checks, and nothing more', () => {
  it('the scan produces exactly the four kinds of finding the screen labels', () => {
    expect(producedTypes()).toEqual(['duplicate', 'missing_field', 'unbalanced', 'unusual_pattern']);
    expect(labelledTypes()).toEqual(producedTypes());
  });

  it('the how-to article names those checks and no miscategorization check', () => {
    const article = KB_ARTICLES.find((a) => a.id === 'error-review');
    expect(article).toBeDefined();
    const text = [article!.summary, ...(article!.steps ?? []).map((s) => s.text), ...(article!.notes ?? [])].join(' ').toLowerCase();
    expect(text).not.toMatch(/miscategori|wrong account|date inconsisten|account mismatch/);
    for (const named of ['unbalanced', 'duplicate', 'no description', 'zero-amount', 'larger than usual']) {
      expect(text, named).toContain(named);
    }
  });

  it('the README does not promise a miscategorization check either', () => {
    expect(read('README.md')).not.toMatch(/miscategori[sz]ed entries/);
  });
});
