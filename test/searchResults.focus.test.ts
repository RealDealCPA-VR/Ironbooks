/**
 * Gap audit (B007, bug 54): a search hit (Ctrl+K, Records) for a bill, payment, journal entry,
 * expense, estimate, sales order, sales receipt, credit memo, purchase order or account opened
 * the bare list page, though those pages open a record from ?focus=<id>. Every such hit now
 * carries ?focus=<id>, and every page a focus link goes to reads it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildResults } from '@/app/api/search/results';

const HITS = {
  cust: [{ id: 'c-1', label: 'Acme LLC' }],
  vend: [{ id: 'v-1', label: 'Paper Co' }],
  itm: [{ id: 'i-1', label: 'Widget' }],
  inv: [{ id: 'inv-1', num: 1042, ref: null }],
  bill: [{ id: 'b-1', num: 'B-7788' }],
  pay: [{ id: 'p-1', reference: 'CHK 55', amount: '250.00' }],
  emp: [{ id: 'e-1', name: 'Pat Lee' }],
  acct: [{ id: 'a-1', code: '6400', name: 'Rent' }],
  je: [{ id: 'j-1', entryNumber: 77, description: 'Depreciation' }],
  docs: [
    { id: 'est-1', kind: 'estimate' as const, num: 'Q-1' },
    { id: 'so-1', kind: 'sales_order' as const, num: 'SO-1' },
    { id: 'sr-1', kind: 'sales_receipt' as const, num: 'SR-1' },
    { id: 'cm-1', kind: 'credit_memo' as const, num: 'CM-1' },
    { id: 'po-1', kind: 'purchase_order' as const, num: 'PO-1' },
  ],
  amtInv: [],
  amtBill: [{ id: 'b-2', num: null, total: '99.00' }],
  amtExp: [{ id: 'x-1', payee: 'Shell', total: '45.00' }],
};

describe('global search result links', () => {
  const results = buildResults(HITS);
  const hrefOf = (type: string, id: string) => results.find((r) => r.type === type && r.id === id)?.href;

  it.each([
    ['Bill', 'b-1', '/bills?focus=b-1'],
    ['Bill', 'b-2', '/bills?focus=b-2'],
    ['Payment', 'p-1', '/payments?focus=p-1'],
    ['Journal Entry', 'j-1', '/journal?focus=j-1'],
    ['Expense', 'x-1', '/expenses?focus=x-1'],
    ['Account', 'a-1', '/accounts?focus=a-1'],
    ['Estimate', 'est-1', '/estimates?focus=est-1'],
    ['Sales Order', 'so-1', '/sales-orders?focus=so-1'],
    ['Sales Receipt', 'sr-1', '/sales-receipts?focus=sr-1'],
    ['Credit Memo', 'cm-1', '/credit-memos?focus=cm-1'],
    ['Purchase Order', 'po-1', '/purchase-orders?focus=po-1'],
    ['Customer', 'c-1', '/customers?focus=c-1'],
    ['Invoice', 'inv-1', '/invoices?focus=inv-1'],
    // B202: the Employee Center now reads ?focus too (it opened the bare list before).
    ['Employee', 'e-1', '/employees?focus=e-1'],
  ])('%s %s opens the record (%s)', (type, id, href) => {
    expect(hrefOf(type, id)).toBe(href);
  });

  it('every search hit links to its record (no type is left on a bare list)', () => {
    for (const r of results) expect(r.href, r.type).toMatch(/\?focus=/);
  });

  it('every page a focus link goes to opens the record from ?focus', () => {
    const pages = new Set(results.filter((r) => r.href.includes('?focus=')).map((r) => r.href.split('?')[0]));
    expect(pages.size).toBeGreaterThanOrEqual(15);
    for (const p of pages) {
      const src = fs.readFileSync(path.join(process.cwd(), 'app', p, 'page.tsx'), 'utf8');
      expect(/useFocus(Param|Id)\(/.test(src), `${p}/page.tsx reads ?focus=`).toBe(true);
    }
  });

  it('a hit whose page reads ?focus always carries it (the bug: the pages read it, the links did not)', () => {
    for (const r of results) {
      const page = r.href.split('?')[0];
      const src = fs.readFileSync(path.join(process.cwd(), 'app', page, 'page.tsx'), 'utf8');
      if (/useFocus(Param|Id)\(/.test(src)) expect(r.href, `${r.type} → ${page}`).toBe(`${page}?focus=${r.id}`);
    }
  });
});
