/**
 * Gap audit B026 (F50-05): Preferences > Accounting and the setup interview offer the same home
 * currencies (lib/homeCurrencies.ts), and a code that is on neither list still shows as itself.
 */
import { describe, expect, it } from 'vitest';
import { HOME_CURRENCIES, homeCurrencyOptions } from './homeCurrencies';

describe('home currency choices', () => {
  it('include every currency the setup interview used to offer', () => {
    const codes = HOME_CURRENCIES.map((c) => c.value);
    for (const code of ['USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'JPY', 'CHF', 'INR', 'MXN', 'BRL', 'SGD', 'HKD']) {
      expect(codes).toContain(code);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it('a company on a listed currency gets the list as it is', () => {
    expect(homeCurrencyOptions('NZD')).toEqual([...HOME_CURRENCIES]);
    expect(homeCurrencyOptions(undefined)).toEqual([...HOME_CURRENCIES]);
    expect(homeCurrencyOptions('')).toEqual([...HOME_CURRENCIES]);
  });

  it('a code that is not listed is added as stored, so the box can show it', () => {
    const opts = homeCurrencyOptions('ZAR');
    expect(opts.slice(0, HOME_CURRENCIES.length)).toEqual([...HOME_CURRENCIES]);
    expect(opts[opts.length - 1]).toEqual({ value: 'ZAR', label: 'ZAR' });
  });

  it('does not change the shared list', () => {
    const before = HOME_CURRENCIES.length;
    homeCurrencyOptions('ZAR').push({ value: 'XXX', label: 'XXX' });
    expect(HOME_CURRENCIES.length).toBe(before);
  });
});
