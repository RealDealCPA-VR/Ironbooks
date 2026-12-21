/**
 * Gap audit F23-02: the 2027 federal withholding table and the FUTA credit reduction rows were
 * entered from a pre-print proof of Pub 15-T and never checked by the user. These pin them to the
 * final documents read on the IRS site on 2026-12-20:
 *  - Pub 15-T "For use in 2027" (https://www.irs.gov/pub/irs-pdf/p15t.pdf), section 1, the
 *    annual percentage-method tables: column A is the Adjusted Annual Wage, which is the annual
 *    wages less Worksheet 1A line 1g ($12,900 married filing jointly, $8,600 otherwise, nothing
 *    when the Step 2 box is checked) and less $4,300 per allowance on a 2019 or earlier W-4.
 *  - Schedule A (Form 940) for 2022 to 2026 (irs.gov/pub/irs-prior/f940sa--<year>.pdf and
 *    irs.gov/pub/irs-pdf/f940sa.pdf), "Credit reduction states for <year>".
 * Pure: no database.
 */
import { describe, it, expect } from 'vitest';
import { computeWithholding, futaCreditReductionFor } from './payrollTax';

/** Annual federal income tax withheld on one yearly payment in 2027. */
function annual2027(
  filingStatus: 'single' | 'married' | 'head_of_household',
  wages: number,
  w4?: Parameters<typeof computeWithholding>[0]['w4'],
): string {
  return computeWithholding({ grossPerPeriod: wages, periodsPerYear: 1, filingStatus, year: 2027, w4 }).federalIncomeTax;
}

describe('2027 withholding equals the final Pub 15-T annual tables', () => {
  it('STANDARD schedule (2020 or later W-4, Step 2 not checked): the start of the 37% row', () => {
    // Married filing jointly: "$813,950 ... $213,290.50 37% $813,950"; wages = 813,950 + 12,900.
    expect(annual2027('married', 826850)).toBe('213290.50');
    // Single: "$669,375 ... $199,237.75 37% $669,375"; wages = 669,375 + 8,600.
    expect(annual2027('single', 677975)).toBe('199237.75');
    // Head of household: "$677,675 ... $197,360.00"; wages = 677,675 + 8,600.
    expect(annual2027('head_of_household', 686275)).toBe('197360.00');
  });

  it('STANDARD schedule: a row in the middle of each table', () => {
    // Married: "$124,350 $238,550 $11,974.00 22% $124,350"; 30,000 over the row start.
    expect(annual2027('married', 124350 + 12900 + 30000)).toBe('18574.00');
    // Single: "$20,800 $60,025 $1,280.00 12% $20,800"; 30,600 over the row start.
    expect(annual2027('single', 20800 + 8600 + 30600)).toBe('4952.00');
    // Head of household: "$85,975 $125,425 $7,993.00 22% $85,975"; 10,000 over the row start.
    expect(annual2027('head_of_household', 85975 + 8600 + 10000)).toBe('10193.00');
  });

  it('Step 2 checkbox schedule: no line 1g, and the married 37% row starts at $413,425', () => {
    // Married filing jointly, Step 2 box checked: "$413,425 $106,645.25 37% $413,425".
    expect(annual2027('married', 413425, { step2Checkbox: true })).toBe('106645.25');
    expect(annual2027('married', 16600, { step2Checkbox: true })).toBe('0.00');
  });

  it('a 2019 or earlier W-4 takes $4,300 per allowance (lines 1j to 1l) and no line 1g', () => {
    // Married, 3 allowances: 826,850 − 3 × 4,300 = Adjusted Annual Wage 813,950 → the 37% row.
    expect(annual2027('married', 826850, { formYear: 2019, allowances: 3 })).toBe('213290.50');
    // Single, 2 allowances, $60,000: 60,000 − 8,600 = 51,400, in "$20,800 $60,025 $1,280.00
    // 12%" → 1,280 + 30,600 × 12%.
    expect(annual2027('single', 60000, { formYear: 2019, allowances: 2 })).toBe('4952.00');
  });
});

describe('FUTA credit reduction rows equal each year\'s Schedule A (Form 940)', () => {
  it('as printed under "Credit reduction states for <year>"', () => {
    // 2022: California, Connecticut, Illinois and New York 0.003; U.S. Virgin Islands 0.036.
    expect(futaCreditReductionFor(2022)).toEqual({ CA: '0.003', CT: '0.003', IL: '0.003', NY: '0.003', VI: '0.036' });
    // 2023: California and New York 0.006; U.S. Virgin Islands 0.039.
    expect(futaCreditReductionFor(2023)).toEqual({ CA: '0.006', NY: '0.006', VI: '0.039' });
    // 2024: California and New York 0.009; U.S. Virgin Islands 0.042.
    expect(futaCreditReductionFor(2024)).toEqual({ CA: '0.009', NY: '0.009', VI: '0.042' });
    // 2025: California 0.012; U.S. Virgin Islands 0.045.
    expect(futaCreditReductionFor(2025)).toEqual({ CA: '0.012', VI: '0.045' });
    // 2026: "Credit reduction state for 2026": California 0.015.
    expect(futaCreditReductionFor(2026)).toEqual({ CA: '0.015' });
  });
});
