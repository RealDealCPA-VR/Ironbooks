/**
 * Gap audit F49-11: "Warn me when a transaction has no class" said nothing about which forms it
 * covers. The forms the audit named (sales receipts, credit memos, estimates, vendor credits) were
 * wired since (gap fix B057, F35-01); the preference now names the forms that ask, and this test
 * keeps the list and the forms in step: every form it names asks before saving, and every screen
 * that asks is named.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { FIELD_META } from './preferenceFields';

const ROOT = process.cwd();

/** The words the help uses for each form, and the screen that saves it. */
const FORMS: Record<string, string> = {
  invoice: 'app/invoices/page.tsx',
  'sales receipt': 'app/sales-receipts/page.tsx',
  'credit memo': 'app/credit-memos/page.tsx',
  estimate: 'app/estimates/page.tsx',
  bill: 'app/bills/page.tsx',
  check: 'app/expenses/page.tsx',
  'vendor credit': 'app/vendor-credits/page.tsx',
  'purchase order': 'app/purchase-orders/page.tsx',
  'journal entry': 'app/journal/page.tsx',
};

const ASKS = /\b(classWarningApplies|confirmClassAssigned)\(/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...sourceFiles(rel));
    else if (/\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(rel);
  }
  return out;
}

describe('F49-11: which forms "Warn me when a transaction has no class" covers', () => {
  const help = FIELD_META.warnUnassignedClass.help ?? '';

  it('the preference says which forms ask', () => {
    expect(FIELD_META.warnUnassignedClass.label).toBe('Warn me when a transaction has no class');
    for (const name of Object.keys(FORMS)) expect(help, name).toMatch(new RegExp(`\\b${name}\\b`));
  });

  it('every form it names asks before saving', () => {
    for (const [name, file] of Object.entries(FORMS)) {
      expect(ASKS.test(fs.readFileSync(path.join(ROOT, file), 'utf8')), `${name} (${file})`).toBe(true);
    }
  });

  it('every screen that asks is named', () => {
    const asking = [...sourceFiles('app'), ...sourceFiles('components')].filter((f) => ASKS.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    expect(asking.sort()).toEqual(Object.values(FORMS).sort());
  });
});
