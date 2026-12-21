/** Add/Edit Multiple: reading an amount cell (lib/lists/bulk.ts parseAmount). */
import { describe, expect, it } from 'vitest';
import { parseAmount } from './bulk';

describe('parseAmount', () => {
  it.each([
    ['1234.50', '1234.50'],
    ['$1,234.50', '1234.50'],
    ['1,234', '1234'],
    ['12,345,678.9', '12345678.9'],
    ['(12.00)', '-12.00'],
    ['-1,000', '-1000'],
    ['.5', '0.5'],
    ['12', '12'],
  ])('%s -> %s', (typed, want) => {
    expect(parseAmount(typed)).toBe(want);
  });

  it.each(['12,50', '1,23', '1,2345', ',500', '1,,000', '12,5.00', '1.234,50', 'abc', ''])('"%s" is not a number (never read as a larger one)', (typed) => {
    expect(parseAmount(typed)).toBeNull();
  });
});
