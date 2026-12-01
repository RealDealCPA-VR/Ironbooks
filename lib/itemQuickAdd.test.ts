import { describe, expect, it } from 'vitest';
import { parseQuickPrice, suggestedIncomeAccount } from './itemQuickAdd';

describe('item quick add rules', () => {
  const accounts = [
    { id: 'other', subtype: 'other_income' },
    { id: 'sales', subtype: 'sales' },
    { id: 'service', subtype: 'service_revenue' },
  ];

  it('suggests Service Income for a service and Sales Income for goods and charges', () => {
    expect(suggestedIncomeAccount(accounts, 'service')).toBe('service');
    expect(suggestedIncomeAccount(accounts, 'non_inventory')).toBe('sales');
    expect(suggestedIncomeAccount(accounts, 'other_charge')).toBe('sales');
  });

  it('falls back to Sales Income, then the first income account, then none', () => {
    expect(suggestedIncomeAccount(accounts.slice(0, 2), 'service')).toBe('sales');
    expect(suggestedIncomeAccount(accounts.slice(0, 1), 'service')).toBe('other');
    expect(suggestedIncomeAccount([], 'service')).toBe('');
  });

  it('reads a typed price', () => {
    expect(parseQuickPrice('125')).toBe('125');
    expect(parseQuickPrice(' $1,250.50 ')).toBe('1250.50');
    expect(parseQuickPrice('')).toBe('');
    expect(parseQuickPrice('   ')).toBe('');
    expect(parseQuickPrice('abc')).toBeNull();
    expect(parseQuickPrice('-5')).toBeNull();
    expect(parseQuickPrice('1.2.3')).toBeNull();
  });
});
