/**
 * Gap audit F16-06: MIGRATION.md's cut-over checklist asked to "confirm the posting preview" of a
 * draft invoice, which does not exist (a pending invoice posts nothing, and the only view of what
 * a transaction posted is its Transaction Journal). The step now says what the app offers, and
 * this test checks every screen word it uses is still on those screens.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const read = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), 'utf8');

describe('F16-06: the item accounts step of the migration checklist', () => {
  const doc = read('MIGRATION.md');
  const step = doc.split('\n- [ ] ').find((s) => s.startsWith('Each **item** points at')) ?? '';

  it('no longer asks for a posting preview', () => {
    expect(step).not.toBe('');
    expect(doc).not.toMatch(/posting preview/i);
  });

  it('names only what the screens show', () => {
    // The item's own accounts on the Items screen.
    expect(step).toContain('Income Account and Expense / COGS Account');
    const items = read('app/items/page.tsx');
    expect(items).toContain("'Income Account'");
    expect(items).toContain('Expense / COGS Account');
    // A pending invoice posts nothing; a saved one shows its journal entry (Journal, Ctrl+Y).
    expect(step).toContain('not Pending');
    expect(read('app/invoices/page.tsx')).toMatch(/nothing has been posted to the GL yet/);
    expect(step).toMatch(/\*\*Journal\*\* \(Ctrl\+Y\)/);
    const nav = read('components/TransactionNav.tsx');
    expect(nav).toContain('Transaction Journal: the journal entry this transaction posted (Ctrl+Y)');
    expect(nav).toMatch(/<BookOpen[^>]*\/> Journal/);
    // And it is voided afterwards from the invoice list.
    expect(step).toContain('then void it');
  });
});
