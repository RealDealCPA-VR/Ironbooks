/**
 * State withholding figures checked against each state's own published guide on 2026-12-20
 * (gap audit batch B003: Utah and California 2026 entered, the unconfirmed list worked through,
 * Georgia 2026 settled; batch B201: New York 2026 Method II). Where a guide prints a worked
 * example, the example is the test.
 */
import { describe, it, expect } from 'vitest';
import { calculateStateWithholding, UNCONFIRMED_TABLES, type StateW4 } from './statePayrollTax';

const calc = (
  state: string,
  year: number,
  wages: string,
  periods: number,
  w4: StateW4 = {},
  dates: { payDate?: string; periodStart?: string } = {},
) => calculateStateWithholding({ state, year, wagesPerPeriod: wages, periodsPerYear: periods, stateW4: w4, ...dates });

const unconfirmed = (notes: string[]) => notes.some((n) => /not yet confirmed/.test(n));
const fallback = (notes: string[]) => notes.some((n) => /not in this version/.test(n));
const midYear = (notes: string[]) => notes.some((n) => /changed its \d{4} withholding figures/.test(n));

describe('California: EDD Method B for 2025, 2026 and 2027', () => {
  it('2026 has its own table and matches EDD Examples E and F', () => {
    const e = calc('CA', 2026, '2400', 24, { filingStatus: 'married', allowances: 4 });
    expect(e.amount).toBe('4.13');
    expect(e.tableYear).toBe(2026);
    expect(fallback(e.notes) || unconfirmed(e.notes)).toBe(false);
    expect(calc('CA', 2026, '4750', 12, { filingStatus: 'married', allowances: 4 }).amount).toBe('7.17');
  });

  it('2025 uses the 2025 figures (EDD Example E: $5.47)', () => {
    const e = calc('CA', 2025, '2400', 24, { filingStatus: 'married', allowances: 4 });
    expect(e.amount).toBe('5.47');
    expect(unconfirmed(e.notes)).toBe(false);
  });

  it('2027 has its own table (EDD Example E: $2.52)', () => {
    const e = calc('CA', 2027, '2400', 24, { filingStatus: 'married', allowances: 4 });
    expect(e.amount).toBe('2.52');
    expect(e.tableYear).toBe(2027);
    expect(fallback(e.notes)).toBe(false);
  });

  it('wages at or under the low income exemption have nothing withheld (Step 1)', () => {
    // $700 biweekly = $18,200 a year, under the 2026 single exemption of $18,896.
    expect(calc('CA', 2026, '700', 26, { filingStatus: 'single' }).amount).toBe('0.00');
    // Just over it, tax is withheld.
    expect(Number(calc('CA', 2026, '730', 26, { filingStatus: 'single' }).amount)).toBeGreaterThan(0);
    // Married with two allowances uses the higher column ($37,791).
    expect(calc('CA', 2026, '1400', 26, { filingStatus: 'married', allowances: 2 }).amount).toBe('0.00');
  });
});

describe('Utah: Pub 14 schedules by pay period start', () => {
  const after = { periodStart: '2026-06-15' };
  it('2026 (Rev. 4/26) matches the Pub 14 examples line for line', () => {
    // Example 2, biweekly single $2,600: 4.45% with the allowance fully phased out.
    const r = calc('UT', 2026, '2600', 26, { filingStatus: 'single' }, after);
    expect(r.amount).toBe('115.70');
    expect(r.tableYear).toBe(2026);
    expect(fallback(r.notes) || unconfirmed(r.notes) || midYear(r.notes)).toBe(false);
    // Example 3, semimonthly married $1,200: 53.40 − (40 − 421 × 1.3%).
    expect(calc('UT', 2026, '1200', 24, { filingStatus: 'married' }, after).amount).toBe('18.87');
    // Example 1, weekly single $400: 17.80 − (9 − 220 × 1.3%).
    expect(calc('UT', 2026, '400', 52, { filingStatus: 'single' }, after).amount).toBe('11.66');
    // Example 5, quarterly single $9,000: 400.50 − (121 − 6,663 × 1.3%).
    expect(calc('UT', 2026, '9000', 4, { filingStatus: 'single' }, after).amount).toBe('366.12');
  });

  it('head of household and married filing separately use the Single schedule', () => {
    const single = calc('UT', 2026, '1000', 26, { filingStatus: 'single' }, after).amount;
    expect(calc('UT', 2026, '1000', 26, { filingStatus: 'head_of_household' }, after).amount).toBe(single);
    expect(calc('UT', 2026, '1000', 26, { filingStatus: 'married_separate' }, after).amount).toBe(single);
  });

  it('a pay period that began before June 1 uses the earlier revision', () => {
    // Rev. 4/25 biweekly single: 45.00 − (17 − 650 × 1.3%) = 36.45.
    expect(calc('UT', 2026, '1000', 26, { filingStatus: 'single' }, { periodStart: '2026-05-20', payDate: '2026-06-05' }).amount).toBe('36.45');
    // Rev. 4/26 biweekly single: 44.50 − (19 − 640 × 1.3%) = 33.82.
    expect(calc('UT', 2026, '1000', 26, { filingStatus: 'single' }, after).amount).toBe('33.82');
    // 2025 before June 1 is Rev. 4/24: 45.50 − (17 − 661 × 1.3%) = 37.09.
    expect(calc('UT', 2025, '1000', 26, { filingStatus: 'single' }, { periodStart: '2025-03-01' }).amount).toBe('37.09');
    // 2025 from June 1 is Rev. 4/25.
    expect(calc('UT', 2025, '1000', 26, { filingStatus: 'single' }, { periodStart: '2025-07-01' }).amount).toBe('36.45');
  });

  it('without the date that decides, the newer figures are used and a note says so', () => {
    const r = calc('UT', 2026, '1000', 26, { filingStatus: 'single' });
    expect(r.amount).toBe('33.82');
    expect(r.notes.some((n) => /Utah changed its 2026 withholding figures for pay periods beginning on or after June 1, 2026/.test(n))).toBe(true);
    // Only a pay date soon after June 1: the period may have begun before it.
    expect(midYear(calc('UT', 2026, '1000', 26, { filingStatus: 'single' }, { payDate: '2026-06-05' }).notes)).toBe(true);
    // A pay date well after June 1 settles it.
    expect(midYear(calc('UT', 2026, '1000', 26, { filingStatus: 'single' }, { payDate: '2026-07-10' }).notes)).toBe(false);
  });
});

describe('Georgia: Employer Tax Guide, rate changes by pay date', () => {
  it('2026 (from May 11): 4.99%, $30,000 / $15,000 standard deduction, $5,000 per allowance (guide example $27.03)', () => {
    const r = calc('GA', 2026, '2000', 24, { filingStatus: 'married', dependents: 1 }, { payDate: '2026-09-15' });
    expect(r.amount).toBe('27.03');
    expect(unconfirmed(r.notes) || midYear(r.notes)).toBe(false);
    // Table A weekly single, wages up to $705: 0 allowances 20.79, 1 allowance 15.99.
    expect(calc('GA', 2026, '705', 52, { filingStatus: 'single' }, { payDate: '2026-09-15' }).amount).toBe('20.79');
    expect(calc('GA', 2026, '705', 52, { filingStatus: 'single', dependents: 1 }, { payDate: '2026-09-15' }).amount).toBe('15.99');
  });

  it('a G-4 Georgia adjustments allowance is worth the same as a dependent allowance', () => {
    const dep = calc('GA', 2026, '2000', 26, { filingStatus: 'single', dependents: 1 }, { payDate: '2026-09-11' }).amount;
    expect(dep).toBe('61.42');
    expect(calc('GA', 2026, '2000', 26, { filingStatus: 'single', additionalAllowances: 1 }, { payDate: '2026-09-11' }).amount).toBe(dep);
  });

  it('checks paid before May 11, 2026 stay at 5.19% with the 2025 deductions', () => {
    expect(calc('GA', 2026, '2000', 26, { filingStatus: 'single' }, { payDate: '2026-03-13' }).amount).toBe('79.85');
    expect(calc('GA', 2026, '2000', 26, { filingStatus: 'single' }, { payDate: '2026-06-12' }).amount).toBe('71.01');
  });

  it('2025: 5.39% before July 1, then 5.19% (guide example $15.79)', () => {
    expect(calc('GA', 2025, '1470.83', 24, { filingStatus: 'married', dependents: 1 }, { payDate: '2025-08-15' }).amount).toBe('15.79');
    expect(calc('GA', 2025, '2000', 26, { filingStatus: 'single' }, { payDate: '2025-05-16' }).amount).toBe('82.92');
  });
});

describe("Ohio: the state's withholding formula, not the income tax brackets", () => {
  it('October 2025 formula: 1.775%, then 2.99% + $462.39, then 3.64% + $2,673.50', () => {
    const r = calc('OH', 2025, '2000', 26, {}, { payDate: '2025-11-14' });
    expect(r.amount).toBe('47.63');
    expect(unconfirmed(r.notes)).toBe(false);
    expect(calc('OH', 2025, '800', 26, {}, { payDate: '2025-11-14' }).amount).toBe('14.20');
    expect(calc('OH', 2025, '10000', 12, { allowances: 3 }, { payDate: '2025-11-14' }).amount).toBe('277.54');
  });

  it('August 2026 formula: 1.6%, then 2.99% + $416.80, then 3.4% + $2,627.91; earlier 2026 checks use October 2025', () => {
    expect(calc('OH', 2026, '2000', 26, {}, { payDate: '2026-08-14' }).amount).toBe('45.87');
    expect(calc('OH', 2026, '800', 26, {}, { payDate: '2026-08-14' }).amount).toBe('12.80');
    expect(calc('OH', 2026, '10000', 12, { allowances: 3 }, { payDate: '2026-08-14' }).amount).toBe('270.13');
    expect(calc('OH', 2026, '2000', 26, {}, { payDate: '2026-03-13' }).amount).toBe('47.63');
  });

  it('checks paid before October 2025 keep the figures first entered, marked unconfirmed', () => {
    const r = calc('OH', 2025, '2000', 26, {}, { payDate: '2025-05-16' });
    expect(r.amount).toBe('27.45');
    expect(unconfirmed(r.notes)).toBe(true);
  });
});

describe('Virginia: $8,750 standard deduction for wages paid after July 1, 2025', () => {
  it('after July 1, 2025 and in 2026 (guide example: $2,649 semimonthly, 5 exemptions)', () => {
    // The guide rounds its steps to whole dollars and shows $109.50; the formula gives 109.48.
    expect(calc('VA', 2025, '2649', 24, { allowances: 5 }, { payDate: '2025-08-15' }).amount).toBe('109.48');
    expect(calc('VA', 2026, '2649', 24, { allowances: 5 }, { payDate: '2026-02-13' }).amount).toBe('109.48');
  });

  it('before then, $8,500 (2024 guide example: $2,476 semimonthly, 5 exemptions)', () => {
    // The guide shows $100 after rounding; the formula gives 100.14.
    expect(calc('VA', 2025, '2476', 24, { allowances: 5 }, { payDate: '2025-03-14' }).amount).toBe('100.14');
    // "After July 1": a check paid on July 1 still uses the earlier figures.
    expect(calc('VA', 2025, '2476', 24, { allowances: 5 }, { payDate: '2025-07-01' }).amount).toBe('100.14');
  });
});

describe('New York 2026: NYS-50-T-NYS (1/26) Method II exact calculation', () => {
  const single = (n: number): StateW4 => ({ filingStatus: 'single', allowances: n });
  const married = (n: number): StateW4 => ({ filingStatus: 'married', allowances: n });

  it("matches the guide's single examples (pages 16-17)", () => {
    // Example 1, weekly $400, 3 exemptions: (199.95 − 163) × 4.40% + 6.38.
    const r = calc('NY', 2026, '400', 52, single(3));
    expect(r.amount).toBe('8.01');
    expect(r.tableYear).toBe(2026);
    expect(unconfirmed(r.notes) || fallback(r.notes)).toBe(false);
    // Example 3, monthly $50,000, 3 exemptions: line 10, 7.35% + 1,590.92.
    expect(calc('NY', 2026, '50000', 12, single(3)).amount).toBe('3576.63');
    // Example 4, daily $750, 2 exemptions: line 8, 6.40% + 37.20.
    expect(calc('NY', 2026, '750', 260, single(2)).amount).toBe('44.10');
    // Example 2, semimonthly $5,000, 1 exemption: 165 × 7.53% = 12.4245, + 246.08. The guide
    // rounds 12.4245 up to 12.43 and shows 258.51; rounded once it is 258.50.
    expect(calc('NY', 2026, '5000', 24, single(1)).amount).toBe('258.50');
  });

  it("matches the guide's married examples (pages 18-19)", () => {
    expect(calc('NY', 2026, '400', 52, married(4)).amount).toBe('6.69');
    // Example 3 lands on line 11 of the married monthly table: 7.35% + 2,300.00.
    expect(calc('NY', 2026, '50000', 12, married(3)).amount).toBe('3622.09');
    expect(calc('NY', 2026, '750', 260, married(2)).amount).toBe('44.58');
    // Example 2: 58.80 × 7.07% = 4.157, + 243.96 = 248.12 (the guide prints 4.15 and 248.11).
    expect(calc('NY', 2026, '5000', 24, married(3)).amount).toBe('248.12');
  });

  it('uses the withholding lines above $80,650, not the income tax brackets', () => {
    // Biweekly single $5,000: net 4,715.40 on line 7, (4,715.40 − 4,140) × 7.53% + 227.15.
    expect(calc('NY', 2026, '5000', 26, single(0)).amount).toBe('270.48');
    // Married withholding starts on the same lower lines as single (biweekly $2,000: line 4).
    expect(calc('NY', 2026, '2000', 26, married(0)).amount).toBe('85.14');
  });

  it('head of household and married filing separately use the single table', () => {
    const s = calc('NY', 2026, '3000', 26, single(1)).amount;
    expect(calc('NY', 2026, '3000', 26, { filingStatus: 'head_of_household', allowances: 1 }).amount).toBe(s);
    expect(calc('NY', 2026, '3000', 26, { filingStatus: 'married_separate', allowances: 1 }).amount).toBe(s);
  });

  it('net wages on the "Use Method III" line take the top rate on the annualized amount', () => {
    // Biweekly single $50,000: net 49,715.40 × 26 = 1,292,600.40 × 10.45% ÷ 26.
    expect(calc('NY', 2026, '50000', 26, single(0)).amount).toBe('5195.26');
    // Married goes to Method III only from $82,898 biweekly net; below that, line 12:
    // (49,694.20 − 41,444) × 7.65% + 3,052.65.
    expect(calc('NY', 2026, '50000', 26, married(0)).amount).toBe('3683.79');
    // Annualized $5,000,000 or more: 11.10%.
    expect(calc('NY', 2026, '250000', 26, single(0)).amount).toBe('27718.41');
  });

  it("other pay frequencies are converted as the guide's page 23 says", () => {
    // Quarterly = 3 × monthly: $6,750 married, 2 exemptions → monthly $2,250 → 63.03 × 3.
    expect(calc('NY', 2026, '2250', 12, married(2)).amount).toBe('63.03');
    expect(calc('NY', 2026, '6750', 4, married(2)).amount).toBe('189.09');
    // 28-day (13 a year) = 2 × biweekly.
    expect(calc('NY', 2026, '1500', 26, single(1)).amount).toBe('57.20');
    expect(calc('NY', 2026, '3000', 13, single(1)).amount).toBe('114.40');
    // Annual payroll: the annual tax rate schedule (whole-dollar column 5).
    // $60,000 − 7,400 − 1,000 = 51,600: (51,600 − 13,900) × 5.40% + 586.
    expect(calc('NY', 2026, '60000', 1, single(1)).amount).toBe('2621.80');
  });

  it('wages under the deduction and exemptions have nothing withheld', () => {
    expect(calc('NY', 2026, '300', 26, single(1)).amount).toBe('0.00');
  });
});

describe('the unconfirmed list after the check', () => {
  it('only Massachusetts 2025, New Jersey 2025-2026, and New York 2025 remain', () => {
    expect(UNCONFIRMED_TABLES).toEqual({ MA: [2025], NJ: [2025, 2026], NY: [2025] });
    for (const [state, year] of [['CA', 2025], ['GA', 2026], ['IL', 2025], ['KY', 2025], ['MI', 2025], ['NY', 2026], ['UT', 2025], ['VA', 2025]] as const) {
      expect(unconfirmed(calc(state, year, '2000', 26, { filingStatus: 'single' }).notes), `${state} ${year}`).toBe(false);
    }
    expect(unconfirmed(calc('NY', 2025, '2000', 26, { filingStatus: 'single' }).notes)).toBe(true);
    expect(unconfirmed(calc('NJ', 2025, '2000', 26, { filingStatus: 'single' }).notes)).toBe(true);
    expect(unconfirmed(calc('NJ', 2026, '2000', 26, { filingStatus: 'single' }).notes)).toBe(true);
  });
});
