/**
 * IRS business mileage rate by trip date (gap audit 2026-12-20, F52-07): the table's periods,
 * the 2026 mid-year increase (IRS Announcement 2026-11: 76 cents from July 1, 2026), the 2027 rate
 * (IR-2026-155: 76.5 cents from January 1, 2027), and a trip past the table (a 2028 trip before the
 * 2028 rate is added) is flagged instead of being passed off as its year's rate.
 */
import { describe, expect, it } from 'vitest';
import { irsMileageRateFor, irsMileageRateInfo } from './mileageRates';

describe('irsMileageRateFor', () => {
  it('gives each period its rate, both halves of 2022 and of 2026 included', () => {
    expect(irsMileageRateFor('2022-06-30')).toBe('0.585');
    expect(irsMileageRateFor('2022-07-01')).toBe('0.625');
    expect(irsMileageRateFor('2024-06-01')).toBe('0.67');
    expect(irsMileageRateFor('2025-12-31')).toBe('0.70');
    expect(irsMileageRateFor('2026-01-01')).toBe('0.725');
    expect(irsMileageRateFor('2026-06-30')).toBe('0.725');
    expect(irsMileageRateFor('2026-07-01')).toBe('0.76');
    expect(irsMileageRateFor(new Date('2026-12-31T00:00:00.000Z'))).toBe('0.76');
    expect(irsMileageRateFor('2027-01-01')).toBe('0.765');
    expect(irsMileageRateFor(new Date('2027-12-31T00:00:00.000Z'))).toBe('0.765');
  });
});

describe('irsMileageRateInfo', () => {
  it("a trip inside the table has its own year's rate", () => {
    expect(irsMileageRateInfo('2026-08-15')).toEqual({ rate: '0.76', from: '2026-07-01', tripYear: 2026, outsideTable: null });
    expect(irsMileageRateInfo('2019-03-01').outsideTable).toBeNull();
    expect(irsMileageRateInfo('2027-01-04')).toEqual({ rate: '0.765', from: '2027-01-01', tripYear: 2027, outsideTable: null });
  });

  it('a trip after the table uses the newest rate and says it is outside the table', () => {
    expect(irsMileageRateInfo('2028-01-04')).toEqual({ rate: '0.765', from: '2027-01-01', tripYear: 2028, outsideTable: 'after' });
    expect(irsMileageRateInfo(new Date('2029-05-01T00:00:00.000Z')).outsideTable).toBe('after');
  });

  it('a trip before the table uses the oldest rate and says so', () => {
    expect(irsMileageRateInfo('2018-11-20')).toEqual({ rate: '0.58', from: '2019-01-01', tripYear: 2018, outsideTable: 'before' });
  });
});
