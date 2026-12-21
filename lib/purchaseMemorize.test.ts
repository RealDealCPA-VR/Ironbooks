/** What Enter Bills and Write Checks memorize (lib/purchaseMemorize.ts). */
import { describe, expect, it } from 'vitest';
import { memorizedBillTemplate, memorizedExpenseTemplate } from './purchaseMemorize';

describe('memorizedBillTemplate', () => {
  const saveBody = {
    vendorId: 'v1',
    billNumber: 'INV-2291',
    date: '2026-03-01',
    dueDate: '2026-03-31',
    terms: 'net_30',
    memo: 'Monthly rent',
    classId: 'class-east',
    exchangeRate: '1.25',
    lines: [
      { accountId: 'a-rent', description: 'Rent', amount: '1500.00', classId: 'class-east', customerId: 'c1', jobId: 'j1' },
      { itemId: 'i-paper', quantity: '4', unitCost: '6.50', description: undefined, classId: null, customerId: null, jobId: null, serialNumbers: ['S1'] },
    ],
  };

  it('keeps the terms, memo, class and each line’s class, customer and job', () => {
    expect(memorizedBillTemplate(saveBody)).toEqual({
      vendorId: 'v1',
      date: '2026-03-01',
      dueDate: '2026-03-31',
      terms: 'net_30',
      memo: 'Monthly rent',
      classId: 'class-east',
      lines: [
        { accountId: 'a-rent', description: 'Rent', amount: '1500.00', classId: 'class-east', customerId: 'c1', jobId: 'j1' },
        { itemId: 'i-paper', quantity: '4', unitCost: '6.50' },
      ],
    });
  });

  it('leaves out what belongs to one bill: its number, the exchange rate, serial numbers', () => {
    const t = memorizedBillTemplate(saveBody);
    expect(t).not.toHaveProperty('billNumber');
    expect(t).not.toHaveProperty('exchangeRate');
    expect((t.lines as Array<Record<string, unknown>>)[1]).not.toHaveProperty('serialNumbers');
  });

  it('an item line with no quantity or cost can still be entered later; an unfinished account line is left out', () => {
    const t = memorizedBillTemplate({
      vendorId: 'v1',
      date: '2026-03-01',
      lines: [
        { itemId: 'i-paper', quantity: '', unitCost: '' },
        { itemId: 'i-toner', quantity: '2', amount: '90.00' },
        { accountId: 'a-rent', amount: '' },
        { accountId: '', amount: '10.00' },
        { accountId: 'a-fees', amount: '-25.00' },
      ],
    });
    expect(t.lines).toEqual([
      { itemId: 'i-paper', quantity: '1', unitCost: '0' },
      { itemId: 'i-toner', quantity: '2', amount: '90.00' },
      { accountId: 'a-fees', amount: '-25.00' },
    ]);
  });
});

describe('memorizedExpenseTemplate', () => {
  it('keeps item lines and each line’s job (item lines used to be dropped)', () => {
    const t = memorizedExpenseTemplate({
      vendorId: 'v1',
      date: '2026-03-05',
      method: 'check',
      isRefund: false,
      reference: '1042',
      toPrint: false,
      paymentAccountId: 'bank',
      memo: 'Supplies',
      exchangeRate: undefined,
      lines: [
        { itemId: 'i-paper', quantity: '3', unitCost: '6.50', amount: undefined, classId: 'class-east', customerId: 'c1', jobId: 'j1' },
        { accountId: 'a-fees', description: 'Delivery', amount: '12.00', classId: undefined, customerId: undefined },
      ],
    });
    expect(t).toEqual({
      vendorId: 'v1',
      date: '2026-03-05',
      method: 'check',
      isRefund: false,
      toPrint: false,
      paymentAccountId: 'bank',
      memo: 'Supplies',
      lines: [
        { itemId: 'i-paper', quantity: '3', unitCost: '6.50', classId: 'class-east', customerId: 'c1', jobId: 'j1' },
        { accountId: 'a-fees', description: 'Delivery', amount: '12.00' },
      ],
    });
  });

  it('a typed payee or an Other Names payee is kept; the check number is not', () => {
    const typed = memorizedExpenseTemplate({ payeeName: 'City Parking', date: '2026-03-05', method: 'cash', paymentAccountId: 'cash', reference: 'R-9', lines: [] });
    expect(typed).toMatchObject({ payeeName: 'City Parking', method: 'cash' });
    expect(typed).not.toHaveProperty('reference');
    expect(memorizedExpenseTemplate({ otherNameId: 'o1', date: '2026-03-05', method: 'check', paymentAccountId: 'bank', lines: [] })).toMatchObject({ otherNameId: 'o1' });
  });
});
