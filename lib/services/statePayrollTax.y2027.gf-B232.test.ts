/**
 * Gap audit F52-03 (batch B232): the 2027 state withholding figures for Colorado, Michigan, New
 * York and Utah, each read from the state's own site on 2026-12-20 (the URL is beside each entry
 * in statePayrollTax.ts):
 *  - Colorado: 2027 DR 1098 (11/17/26), a graduated table, the new DR 0004 Line 3 tax credit
 *    allowance, and the W-4 amount when DR 0004 Line 2 is blank (also for 2026, DR 1098 (10/21/25));
 *  - Michigan: 4.25% after $6,100 per exemption;
 *  - New York: NYS-50-T-NYS (1/27) Method 2 tables;
 *  - Utah: Pub 14 Rev. 4/26 has no end date, so it holds for pay periods beginning before
 *    June 1, 2027, and later ones get a note until Utah publishes the next revision.
 * Before this, each of these 2027 checks used the 2026 table with the "not in this version" note.
 */
import { describe, it, expect } from 'vitest';
import { calculateStateWithholding, normalizeStateW4, type StateW4, type StateWithholdingCalcInput } from './statePayrollTax';

const calc = (state: string, year: number, wages: string, periods: number, w4: StateW4 = {}, extra: Partial<StateWithholdingCalcInput> = {}) =>
  calculateStateWithholding({ state, year, wagesPerPeriod: wages, periodsPerYear: periods, stateW4: w4, ...extra });

const fallback = (notes: string[]) => notes.some((n) => /not in this version/.test(n));
const unconfirmed = (notes: string[]) => notes.some((n) => /not yet confirmed/.test(n));

/** A 2027 check uses the state's own 2027 table, with no fallback or check-the-amount note. */
const own2027 = (r: ReturnType<typeof calc>) => {
  expect(r.tableYear).toBe(2027);
  expect(fallback(r.notes)).toBe(false);
  expect(unconfirmed(r.notes)).toBe(false);
};

describe('New York 2027: NYS-50-T-NYS (1/27) Method 2', () => {
  it('weekly, single, one allowance: Table 2-A line 4 at the 2027 rate', () => {
    // Net wages $1,000 - $142.30 - $19.25 = $838.45; ($838.45 - $267) x 0.0530 + $11.00.
    const r = calc('NY', 2027, '1000', 52, { filingStatus: 'single', allowances: 1 });
    expect(r.amount).toBe('41.29');
    own2027(r);
    // 2026 (0.0540 + $11.27) is unchanged.
    expect(calc('NY', 2026, '1000', 52, { filingStatus: 'single', allowances: 1 }).amount).toBe('42.13');
  });

  it('biweekly, married, two allowances: Table 2-B married line 7', () => {
    // Net wages $5,000 - $305.80 - $77.00 = $4,617.20; ($4,617.20 - $4,140) x 0.0697 + $221.08.
    const r = calc('NY', 2027, '5000', 26, { filingStatus: 'married', allowances: 2 });
    expect(r.amount).toBe('254.34');
    own2027(r);
  });

  it('annual and monthly tables agree with the annual rate schedule', () => {
    // $60,000 a year, single: ($60,000 - $7,400 - $13,900) x 0.0530 + $572.
    expect(calc('NY', 2027, '60000', 1, { filingStatus: 'single' }).amount).toBe('2623.10');
    // Monthly $5,000 married: net $4,337.50; ($4,337.50 - $1,158) x 0.0530 + $47.67.
    expect(calc('NY', 2027, '5000', 12, { filingStatus: 'married' }).amount).toBe('216.18');
  });

  it('Method 3 from the same $1,077,550 a year (single)', () => {
    // Weekly net $25,000 - $142.30 is over $20,722: 10.45% of the annualized amount.
    expect(calc('NY', 2027, '25000', 52, { filingStatus: 'single' }).amount).toBe('2597.63');
  });
});

describe('Michigan 2027: 4.25% after $6,100 per exemption', () => {
  it('uses the 2027 exemption', () => {
    // ($60,000 - $6,100) x 4.25% / 12
    const r = calc('MI', 2027, '5000', 12, { allowances: 1 });
    expect(r.amount).toBe('190.90');
    own2027(r);
    expect(calc('MI', 2026, '5000', 12, { allowances: 1 }).amount).toBe('191.60');
  });
});

describe('Colorado 2027: DR 1098 (11/17/26)', () => {
  it('graduated table after the DR 0004 Line 2 allowance', () => {
    // $52,000 - $14,500 = $37,500: $925 + ($37,500 - $25,000) x 4.2% = $1,450 a year.
    const r = calc('CO', 2027, '2000', 26, { annualAllowance: '14500' });
    expect(r.amount).toBe('55.77');
    own2027(r);
    // 2026 stays at a flat 4.4%: $37,500 x 4.4% / 26.
    expect(calc('CO', 2026, '2000', 26, { annualAllowance: '14500' }).amount).toBe('63.46');
  });

  it('each row of the table, with an allowance of zero entered', () => {
    const annual = (wages: string) => calc('CO', 2027, wages, 1, { annualAllowance: '0' }).amount;
    expect(annual('20000')).toBe('740.00'); // 3.7%
    expect(annual('25000')).toBe('925.00');
    expect(annual('100000')).toBe('4075.00');
    expect(annual('500000')).toBe('21675.00');
    expect(annual('750000')).toBe('40175.00');
    expect(annual('1000000')).toBe('59925.00');
    expect(annual('1200000')).toBe('76725.00'); // $59,925 + $200,000 x 8.4%
  });

  it('subtracts the 2027 DR 0004 Line 3 tax credit allowance, never below zero', () => {
    expect(calc('CO', 2027, '2000', 26, { annualAllowance: '14500', taxCreditAllowance: '260' }).amount).toBe('45.77');
    expect(calc('CO', 2027, '2000', 26, { annualAllowance: '14500', taxCreditAllowance: '5000', extraWithholding: '10' }).amount).toBe('10.00');
    // The line does not exist before 2027.
    expect(calc('CO', 2026, '2000', 26, { annualAllowance: '14500', taxCreditAllowance: '260' }).amount).toBe('63.46');
  });

  it('with DR 0004 Line 2 blank, subtracts the amount for the federal W-4 filing status', () => {
    const yearly = (year: number, federalFilingStatus: 'single' | 'married' | 'head_of_household') =>
      calc('CO', year, '60000', 1, {}, { federalFilingStatus });
    // 2027: $5,500 single, $11,000 married, $8,500 head of household.
    expect(yearly(2027, 'single').amount).toBe('2164.00');
    expect(yearly(2027, 'married').amount).toBe('1933.00');
    const hoh = yearly(2027, 'head_of_household');
    expect(hoh.amount).toBe('2038.00');
    expect(hoh.notes.join(' ')).toMatch(/\$8,500\.00 for their federal W-4 filing status was subtracted/);
    // 2026: $11,000 married, $5,500 otherwise (head of household too), at 4.4%.
    expect(yearly(2026, 'single').amount).toBe('2398.00');
    expect(yearly(2026, 'head_of_household').amount).toBe('2398.00');
    expect(yearly(2026, 'married').amount).toBe('2156.00');
  });

  it('a zero on DR 0004 Line 2 is used as entered; without the W-4 status or for 2025 nothing is subtracted', () => {
    expect(calc('CO', 2027, '60000', 1, { annualAllowance: '0' }, { federalFilingStatus: 'married' }).amount).toBe('2395.00');
    const none = calc('CO', 2027, '60000', 1);
    expect(none.amount).toBe('2395.00'); // $925 + $35,000 x 4.2%
    expect(none.notes.join(' ')).toMatch(/No Colorado DR 0004 allowance is entered for this employee, so none was subtracted/);
    // The 2025 worksheet is not entered, so 2025 keeps subtracting nothing.
    expect(calc('CO', 2025, '60000', 1, {}, { federalFilingStatus: 'married' }).amount).toBe('2640.00');
  });

  it('the employee certificate keeps a valid tax credit allowance and refuses a bad one', () => {
    expect(normalizeStateW4({ taxCreditAllowance: '250.00', annualAllowance: '14500' })).toEqual({ taxCreditAllowance: '250.00', annualAllowance: '14500' });
    expect(() => normalizeStateW4({ taxCreditAllowance: '-5' })).toThrow();
    expect(() => normalizeStateW4({ taxCreditAllowance: 'abc' })).toThrow();
  });
});

describe('Utah 2027: Pub 14 Rev. 4/26 until the next revision', () => {
  const ut = (extra: Partial<StateWithholdingCalcInput>) => calc('UT', 2027, '2000', 26, { filingStatus: 'single' }, extra);
  const pendingNote = (notes: string[]) => notes.some((n) => /pay periods beginning on or after June 1, 2027 are not in this version/.test(n));
  const rev426 = calc('UT', 2026, '2000', 26, { filingStatus: 'single' }, { periodStart: '2026-07-01' }).amount;

  it('a pay period beginning before June 1, 2027 uses Rev. 4/26 with no note', () => {
    const r = ut({ periodStart: '2027-03-01', payDate: '2027-03-12' });
    expect(r.amount).toBe(rev426);
    own2027(r);
    expect(pendingNote(r.notes)).toBe(false);
    // Only the pay date known, and it is before June 1: the period began before it too.
    expect(pendingNote(ut({ payDate: '2027-05-28' }).notes)).toBe(false);
  });

  it('from June 1, 2027 (or with no date) the same figures are used, with a note', () => {
    const june = ut({ periodStart: '2027-06-01', payDate: '2027-06-11' });
    expect(june.amount).toBe(rev426);
    expect(pendingNote(june.notes)).toBe(true);
    expect(june.notes.join(' ')).toMatch(/Utah publishes them in April/);
    // A June pay date may still be for a period that began in May: the note stays, to be safe.
    expect(pendingNote(ut({ payDate: '2027-06-05' }).notes)).toBe(true);
    expect(pendingNote(ut({}).notes)).toBe(true);
  });

  it('2028 falls back to 2027 with the usual note only', () => {
    const r = calc('UT', 2028, '2000', 26, { filingStatus: 'single' }, { periodStart: '2028-02-01' });
    expect(r.tableYear).toBe(2027);
    expect(r.notes.join(' ')).toMatch(/Utah withholding tables for 2028 are not in this version; the 2027 figures were used/);
    expect(pendingNote(r.notes)).toBe(false);
  });
});
