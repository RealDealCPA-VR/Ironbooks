/**
 * Pay Bills for several vendors (gap audit F37-06): the ticked bills are split into one payment per
 * vendor, and a typed check number goes on one check only.
 */
import { describe, it, expect } from 'vitest';
import { ALL_VENDORS, groupByVendor, referenceForVendorPayment } from './payBillsVendors';

describe('Pay Bills: one payment per vendor', () => {
  it('groups the ticked bills by vendor, vendors in the order their first bill is listed', () => {
    const groups = groupByVendor([
      { id: 'b1', vendorId: 'v2' },
      { id: 'b2', vendorId: 'v1' },
      { id: 'b3', vendorId: 'v2' },
    ]);
    expect(groups).toEqual([
      { vendorId: 'v2', items: [{ id: 'b1', vendorId: 'v2' }, { id: 'b3', vendorId: 'v2' }] },
      { vendorId: 'v1', items: [{ id: 'b2', vendorId: 'v1' }] },
    ]);
    expect(groupByVendor([])).toEqual([]);
  });

  it('a typed check number goes on the first check only; the others take the next numbers', () => {
    const check = { method: 'check', toPrint: false, reference: ' 1042 ' };
    expect(referenceForVendorPayment(0, check)).toBe('1042');
    expect(referenceForVendorPayment(1, check)).toBeUndefined();
    expect(referenceForVendorPayment(2, check)).toBeUndefined();
  });

  it('a check to be printed has no number yet, and nothing typed sends nothing', () => {
    expect(referenceForVendorPayment(0, { method: 'check', toPrint: true, reference: '1042' })).toBeUndefined();
    expect(referenceForVendorPayment(0, { method: 'check', toPrint: false, reference: '  ' })).toBeUndefined();
    expect(referenceForVendorPayment(0, { method: 'ach', toPrint: false, reference: '' })).toBeUndefined();
  });

  it('any other method keeps the reference on every payment (a batch reference)', () => {
    const ach = { method: 'ach', toPrint: false, reference: 'BATCH-7' };
    expect(referenceForVendorPayment(0, ach)).toBe('BATCH-7');
    expect(referenceForVendorPayment(3, ach)).toBe('BATCH-7');
  });

  it('the All vendors choice can never be a vendor id', () => {
    expect(ALL_VENDORS).not.toMatch(/^[0-9a-f-]{36}$/i);
  });
});
