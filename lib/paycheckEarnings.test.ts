/** Hours and rate read back from a saved paycheck line (lib/paycheckEarnings.ts). */
import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { earningLineParts } from './paycheckEarnings';

const pay = (hours: string, rate: string) => new Decimal(hours).times(rate).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);

describe('earningLineParts', () => {
  it('a line without hours is only its label', () => {
    expect(earningLineParts('Bonus', '500.00')).toEqual({ label: 'Bonus', hours: '', rate: '' });
    expect(earningLineParts('  Gross Pay ', '2000.00')).toEqual({ label: 'Gross Pay', hours: '', rate: '' });
  });

  it('a rate that gives the amount back is kept as shown', () => {
    expect(earningLineParts('Regular (40.00 hrs @ 25.00)', '1000.00')).toEqual({ label: 'Regular', hours: '40.00', rate: '25.00' });
    expect(earningLineParts('Overtime (2.5 hrs @ 37.50)', '93.75')).toEqual({ label: 'Overtime', hours: '2.5', rate: '37.50' });
  });

  it('a rate that was rounded to cents in the name is read from the amount', () => {
    // A 50,000 salary over 2,080 hours: 24.0385 an hour, shown as 24.04. 40 hours paid 961.54.
    const salary = earningLineParts('Regular (40.00 hrs @ 24.04)', '961.54');
    expect(salary.rate).toBe('24.0385');
    expect(pay(salary.hours, salary.rate)).toBe('961.54');
    // Time and a half of 25.13 is 37.695, shown as 37.70 (or 37.69).
    const overtime = earningLineParts('Overtime (10.00 hrs @ 37.70)', '376.95');
    expect(overtime.rate).toBe('37.695');
    expect(pay(overtime.hours, overtime.rate)).toBe('376.95');
  });

  it('changing only the hours then moves the pay by the real rate', () => {
    const p = earningLineParts('Regular (40.00 hrs @ 24.04)', '961.54');
    // 41 hours at 24.0385 is 985.58. At the rounded 24.04 it was 985.64.
    expect(pay('41', p.rate)).toBe('985.58');
  });

  it('an amount that is plainly not hours times that rate keeps the rate shown', () => {
    expect(earningLineParts('Regular (40.00 hrs @ 25.00)', '500.00').rate).toBe('25.00');
    expect(earningLineParts('Regular (0 hrs @ 25.00)', '100.00').rate).toBe('25.00');
    expect(earningLineParts('Regular (40.00 hrs @ 25.00)', 'n/a').rate).toBe('25.00');
  });
});
