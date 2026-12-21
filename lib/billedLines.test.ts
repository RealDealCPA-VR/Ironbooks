/** The Void question's warning about lines billed to a customer (lib/billedLines.ts). */
import { describe, expect, it } from 'vitest';
import { billedLineCount, billedLinesWarning } from './billedLines';

describe('lines billed to a customer', () => {
  it('nothing billed: no warning', () => {
    expect(billedLinesWarning('bill', [])).toBe('');
    expect(billedLinesWarning('bill', null)).toBe('');
    expect(billedLinesWarning('transaction', [{ billedInvoiceId: null }, {}])).toBe('');
    expect(billedLineCount([{ billedInvoiceId: null }, {}])).toBe(0);
  });

  it('one line on one invoice', () => {
    const w = billedLinesWarning('bill', [{ billedInvoiceId: 'inv-1' }, { billedInvoiceId: null }]);
    expect(w).toContain('1 line of this bill was already billed to a customer on an invoice.');
    expect(w).toContain('Voiding the bill does not change that invoice');
  });

  it('several lines, counted by line and by invoice', () => {
    const w = billedLinesWarning('transaction', [{ billedInvoiceId: 'inv-1' }, { billedInvoiceId: 'inv-1' }, { billedInvoiceId: 'inv-2' }]);
    expect(w).toContain('3 lines of this transaction were already billed to a customer on 2 invoices.');
    expect(w).toContain('does not change those invoices');
    expect(billedLineCount([{ billedInvoiceId: 'inv-1' }, { billedInvoiceId: 'inv-2' }, {}])).toBe(2);
  });
});
