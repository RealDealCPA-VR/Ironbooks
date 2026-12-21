/**
 * Gap fix B061 (F57-09): currencies.convert() and currencies.revaluation() (and
 * exchangeRates.fromHome) were called by nothing but their own tests; the "FX revaluation report"
 * their comment announced is the Home Currency Adjustment preview. They are gone, and the helpers
 * that are used remain.
 */
import { describe, expect, it } from 'vitest';
import * as currencies from './currencies';
import * as exchangeRates from './exchangeRates';
import * as hca from './homeCurrencyAdjustment';

describe('the unused currency helpers are removed', () => {
  it('currencies.ts no longer exports convert or revaluation', () => {
    expect(Object.keys(currencies)).not.toContain('convert');
    expect(Object.keys(currencies)).not.toContain('revaluation');
    // What the app calls stays.
    for (const name of ['listCurrencies', 'setBaseCurrency', 'upsertCurrency', 'recordFxAdjustment', 'homeAmounts']) {
      expect(Object.keys(currencies), name).toContain(name);
    }
  });

  it('exchangeRates.ts no longer exports fromHome; toHome still converts to home currency', () => {
    expect(Object.keys(exchangeRates)).not.toContain('fromHome');
    expect(exchangeRates.toHome('100', '1.1').toFixed(2)).toBe('110.00');
  });

  it('the revaluation of foreign balances is the Home Currency Adjustment preview', () => {
    expect(typeof hca.previewHomeCurrencyAdjustment).toBe('function');
  });
});
