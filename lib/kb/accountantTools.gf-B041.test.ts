/**
 * Gap audit B041: Help knew nothing of the Accountant Center's clean-up tools. "Reclassify" was
 * sent to the journal entry article, and "for many at once use a journal entry" in Fix a mistake,
 * although Reclassify Transactions exists; Write Off Invoices and Batch Delete/Void were in no
 * article at all. Each now has its own how-to, and the old pointers lead to them.
 */
import { describe, expect, it } from 'vitest';
import { KB_ARTICLES, linksOf, searchArticles } from './index';

const article = (id: string) => KB_ARTICLES.find((a) => a.id === id)!;
const top = (q: string) => searchArticles(q)[0]?.article.id;

describe('Help for the Accountant Center tools', () => {
  it('has a how-to that opens each tool', () => {
    for (const [id, href] of [
      ['reclassify-transactions', '/accountant/reclassify'],
      ['write-off-invoices', '/accountant/write-off'],
      ['batch-void', '/accountant/batch-void'],
    ] as const) {
      const a = article(id);
      expect(a, id).toBeTruthy();
      expect(a.go?.href, id).toBe(href);
      expect(linksOf(a).some((l) => l.href === href), id).toBe(true);
    }
  });

  it('answers the questions people ask with the right tool', () => {
    const cases: [string, string][] = [
      ['How do I reclassify transactions?', 'reclassify-transactions'],
      ['reclassify', 'reclassify-transactions'],
      ['how do I move transactions to another account', 'reclassify-transactions'],
      ['How do I write off an invoice?', 'write-off-invoices'],
      ['how do I record bad debt', 'write-off-invoices'],
      ['the customer will never pay', 'write-off-invoices'],
      ['How do I void many transactions at once?', 'batch-void'],
      ['batch delete', 'batch-void'],
      // The questions these tools sit beside still find their own guides.
      ['how do I make a journal entry', 'journal-entry'],
      ['how do I void a check', 'fix-a-mistake'],
      ['how do I adjust inventory', 'adjust-inventory'],
    ];
    const wrong = cases.filter(([q, id]) => top(q) !== id).map(([q, id]) => `${q} -> ${top(q)} (wanted ${id})`);
    expect(wrong).toEqual([]);
  });

  it('no longer sends a reclassification to the journal entry form', () => {
    expect(article('journal-entry').asks).not.toContain('reclassify');
    const wrongAccount = article('fix-a-mistake').steps.find((s) => /wrong account/.test(s.text))!;
    expect(wrongAccount.text).not.toMatch(/journal entry/);
    expect(wrongAccount.link?.href).toBe('/accountant/reclassify');
  });
});
