/**
 * Gap audit F42-03: the README, the "How do I fix a mistake?" help and the web site said Undo
 * works for 30 seconds after ANY save, void or delete. It covers only the records in
 * lib/undoClient.ts UNDO_RESOURCES: paychecks, sales orders, item receipts, inventory
 * adjustments, time entries and more have none. The documents now name exactly what Undo covers,
 * and the help names what it does not. This test ties both lists to the code, so a record given
 * Undo (or losing it) has to be named in them.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { classifyWrite, UNDO_RESOURCES, type UndoResource } from '@/lib/undoClient';
import { KB_ARTICLES } from './articles';

/** How the documents name each record with Undo. */
const NAMES: Record<UndoResource, RegExp> = {
  invoices: /\binvoice\b/,
  bills: /\bbill\b(?! payment)/,
  expenses: /\bcheck\b/,
  deposits: /\bdeposit\b/,
  payments: /\bcustomer payment\b/,
  'bill-payments': /\bbill payment\b/,
  'journal-entries': /\bjournal entry\b/,
  estimates: /\bestimate\b/,
  'sales-receipts': /\bsales receipt\b/,
  'credit-memos': /\bcredit memo\b/,
  'purchase-orders': /\bpurchase order\b/,
  transfers: /\btransfer\b/,
  'vendor-credits': /\bvendor credit\b/,
  'expense-reports': /\bexpense report\b/,
  customers: /\bcustomer\b(?! payment)/,
  vendors: /\bvendor\b(?! credit)/,
  items: /\bitem\b/,
  accounts: /\baccount\b/,
};

/** Records the help says have no Undo, with a write the app sends for each. */
const NO_UNDO: { name: RegExp; method: string; path: string }[] = [
  { name: /\bpaychecks\b/, method: 'POST', path: '/api/payroll' },
  { name: /\bpayroll liability\b/, method: 'POST', path: '/api/pay-liabilities' },
  { name: /\bsales tax payments\b/, method: 'POST', path: '/api/sales-tax/pay' },
  { name: /\bsales orders\b/, method: 'POST', path: '/api/sales-orders' },
  { name: /\bitem receipts\b/, method: 'POST', path: '/api/item-receipts' },
  { name: /\binventory adjustments\b/, method: 'POST', path: '/api/inventory' },
  { name: /\binventory adjustments and transfers\b/, method: 'POST', path: '/api/inventory-transfers' },
  { name: /\bassembly builds\b/, method: 'POST', path: '/api/assemblies/build' },
  { name: /\btime entries\b/, method: 'POST', path: '/api/time-entries' },
  { name: /\bemployees\b/, method: 'POST', path: '/api/employees' },
  { name: /\bclasses\b/, method: 'POST', path: '/api/classes' },
  { name: /\bReverse on a journal entry\b/, method: 'POST', path: '/api/journal-entries/11111111-2222-4333-8444-555555555555/reverse' },
];

const ID = '66666666-7777-4888-9999-000000000000';
const read = (file: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8');
const fixAMistake = () => KB_ARTICLES.find((a) => a.id === 'fix-a-mistake')!;
const undoStep = () => fixAMistake().steps.find((s) => /\bUndo\b/.test(s.text))!.text;

/** The README's Undo bullet, joined across its wrapped lines. */
function readmeUndo(): string {
  const lines = read('README.md').split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('- **Undo for 30 seconds**'));
  expect(start, 'README has its Undo bullet').toBeGreaterThanOrEqual(0);
  const out = [lines[start]];
  for (let i = start + 1; i < lines.length && /^ {2}\S/.test(lines[i]); i++) out.push(lines[i].trim());
  return out.join(' ');
}

describe('what the documents say Undo covers matches lib/undoClient.ts', () => {
  it('every record with Undo has a name here, and nothing else does', () => {
    expect(Object.keys(NAMES).sort()).toEqual(Object.keys(UNDO_RESOURCES).sort());
  });

  it('no document promises Undo after any save, void or delete', () => {
    const anySave = /\b(any|every) (save|change)/i;
    expect(readmeUndo()).not.toMatch(anySave);
    expect(read('site/index.html')).not.toMatch(/Undo for 30 seconds<\/strong> after any/);
    for (const a of KB_ARTICLES) {
      for (const s of a.steps) if (/30 seconds/.test(s.text)) expect(s.text, a.id).not.toMatch(anySave);
    }
  });

  it('the README names every record with Undo', () => {
    const text = readmeUndo();
    for (const [resource, name] of Object.entries(NAMES)) expect(text, resource).toMatch(name);
  });

  it('the help step names every record with Undo, and only the actions that have it', () => {
    const text = undoStep();
    for (const [resource, name] of Object.entries(NAMES)) expect(text, resource).toMatch(name);
    // An estimate has Undo for a save only, a purchase order for a save or a void (as in QB).
    expect(text).toMatch(/after you save an estimate, or save or void a purchase order/);
    expect(classifyWrite('PATCH', `/api/estimates/${ID}`, {})).toMatchObject({ kind: 'update' });
    expect(classifyWrite('DELETE', `/api/estimates/${ID}`, null)).toBeNull();
    expect(classifyWrite('POST', `/api/purchase-orders/${ID}`, { action: 'void' })).toMatchObject({ kind: 'void' });
    expect(classifyWrite('DELETE', `/api/purchase-orders/${ID}`, null)).toBeNull();
    // A list record's delete is Make Inactive, which Undo reverses.
    expect(text).toMatch(/add, change or make inactive a customer, vendor, item or account/);
    expect(classifyWrite('DELETE', `/api/customers/${ID}`, null)).toMatchObject({ kind: 'delete' });
  });

  it('the help names what has no Undo, and those writes really arm none', () => {
    const note = fixAMistake().notes!.find((n) => /no Undo/.test(n));
    expect(note, 'fix-a-mistake has a note on what has no Undo').toBeTruthy();
    for (const r of NO_UNDO) {
      expect(note, String(r.name)).toMatch(r.name);
      expect(classifyWrite(r.method, r.path, {}), r.path).toBeNull();
    }
  });
});
