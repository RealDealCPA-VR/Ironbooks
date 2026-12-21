/**
 * The invoice form's Memorize button (lib/invoiceMemorize.ts): the template is the Save body less
 * what belongs to one invoice only. Pure — no DB (the entered invoice is checked in
 * lib/services/recurring.memorized.test.ts).
 */
import { describe, expect, it } from 'vitest';
import { memorizedInvoiceTemplate } from './invoiceMemorize';

const saveBody = {
  customerId: 'cust-1',
  date: '2026-03-01',
  dueDate: '2026-03-31',
  terms: 'Net 30',
  taxRateId: 'tax-1',
  jobId: 'job-1',
  classId: 'class-east',
  salesRepId: 'rep-1',
  discount: '10',
  discountType: 'percent',
  currency: 'EUR',
  exchangeRate: '1.0850',
  retainagePercent: '5',
  memo: 'Monthly service',
  customFields: { Region: 'North' },
  customerMessageId: 'msg-1',
  toBePrinted: true,
  toBeEmailed: false,
  shipDate: '2026-03-02T00:00:00.000Z',
  shipVia: 'UPS',
  fob: 'Origin',
  trackingNumber: '1Z999',
  poNumber: 'PO-77',
  shipTo: { line1: '1 Main St' },
  status: 'open',
  refNumber: 'INV-1042',
  allowDuplicateNumber: true,
  checkStock: true,
  overrideCreditLimit: true,
  billables: { billLineIds: ['b1'], expenseLineIds: [], timeEntryIds: [], markupPercent: '0' },
  lines: [
    { itemId: 'item-1', description: 'Service', quantity: '2', rate: '100.00', taxable: true, salesTaxCodeId: 'code-tax', jobId: 'job-1', classId: 'class-west', taxRateId: 'tax-line', siteId: 'site-1', binId: 'bin-1', serialNumbers: ['S1'], lotNumber: 'L9', lotExpiration: '2027-01-01T00:00:00.000Z', estimateLineId: 'est-1', billableSource: { kind: 'bill', id: 'b1' } },
    { itemId: 'item-subtotal', description: null, quantity: 1, rate: 0, taxable: false },
    { itemId: 'item-discount', description: '10% off', quantity: 1, rate: '-20.00', taxable: true, salesTaxCodeId: 'code-tax', jobId: null, classId: null },
  ],
};

describe('the template an invoice memorizes', () => {
  const t = memorizedInvoiceTemplate(saveBody);

  it('keeps everything that repeats on every entry', () => {
    expect(t).toMatchObject({
      customerId: 'cust-1',
      date: '2026-03-01',
      dueDate: '2026-03-31',
      terms: 'Net 30',
      taxRateId: 'tax-1',
      jobId: 'job-1',
      classId: 'class-east',
      salesRepId: 'rep-1',
      discount: '10',
      discountType: 'percent',
      currency: 'EUR',
      retainagePercent: '5',
      memo: 'Monthly service',
      customFields: { Region: 'North' },
      customerMessageId: 'msg-1',
      toBePrinted: true,
      toBeEmailed: false,
      shipVia: 'UPS',
      fob: 'Origin',
      poNumber: 'PO-77',
      shipTo: { line1: '1 Main St' },
    });
  });

  it('keeps every line, subtotal and discount lines too, with its class and tax', () => {
    expect(t.lines).toEqual([
      { itemId: 'item-1', description: 'Service', quantity: '2', rate: '100.00', taxable: true, salesTaxCodeId: 'code-tax', taxRateId: 'tax-line', jobId: 'job-1', classId: 'class-west', siteId: 'site-1', binId: 'bin-1' },
      { itemId: 'item-subtotal', description: null, quantity: 1, rate: 0, taxable: false },
      // A percent discount line is stored as the dollars Save works out, not as its percent figure.
      { itemId: 'item-discount', description: '10% off', quantity: 1, rate: '-20.00', taxable: true, salesTaxCodeId: 'code-tax', jobId: null, classId: null },
    ]);
  });

  it('leaves out what belongs to one invoice only', () => {
    for (const key of ['status', 'refNumber', 'allowDuplicateNumber', 'checkStock', 'overrideCreditLimit', 'billables', 'exchangeRate', 'shipDate', 'trackingNumber']) {
      expect(t, key).not.toHaveProperty(key);
    }
    for (const line of t.lines as Array<Record<string, unknown>>) {
      for (const key of ['serialNumbers', 'lotNumber', 'lotExpiration', 'estimateLineId', 'billableSource']) {
        expect(line, key).not.toHaveProperty(key);
      }
    }
  });

  it('a line with no quantity or rate typed is memorized as 1 at 0, and a line that names nothing is left out', () => {
    const got = memorizedInvoiceTemplate({
      customerId: 'c',
      date: '2026-01-01',
      lines: [
        { itemId: null, description: 'Note to the customer', quantity: '', rate: '' },
        { itemId: 'item-1', description: null, quantity: '', rate: '25.00' },
        { itemId: null, description: null, quantity: '3', rate: '10.00' },
        { itemId: 'item-subtotal', description: null, quantity: 1, rate: 0, taxable: false },
      ],
    });
    expect(got.lines).toEqual([
      { itemId: null, description: 'Note to the customer', quantity: '1', rate: '0' },
      { itemId: 'item-1', description: null, quantity: '1', rate: '25.00' },
      { itemId: 'item-subtotal', description: null, quantity: 1, rate: 0, taxable: false },
    ]);
  });

  it('a field the form left out stays out (the server default applies)', () => {
    const small = memorizedInvoiceTemplate({ customerId: 'c', date: '2026-01-01', dueDate: undefined, lines: [{ description: 'x', quantity: '1', rate: '5' }] });
    expect(small).toEqual({ customerId: 'c', date: '2026-01-01', lines: [{ description: 'x', quantity: '1', rate: '5' }] });
  });
});
