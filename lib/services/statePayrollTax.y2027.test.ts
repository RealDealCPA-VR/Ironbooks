/**
 * 2027 state withholding tables (gap audit batch B097, finding F26-05). Each figure was read from
 * the state's own 2027 publication on 2026-12-20 (the URL is beside each entry in
 * statePayrollTax.ts). Where the publication prints a worked example, the example is the test.
 * A state whose 2027 figures are not entered yet keeps using 2026 with the "not in this version"
 * note.
 */
import { describe, it, expect } from 'vitest';
import { calculateStateWithholding, type StateW4 } from './statePayrollTax';

const calc = (state: string, year: number, wages: string, periods: number, w4: StateW4 = {}) =>
  calculateStateWithholding({ state, year, wagesPerPeriod: wages, periodsPerYear: periods, stateW4: w4 });

const fallback = (notes: string[]) => notes.some((n) => /not in this version/.test(n));

/** A 2027 check uses the state's own 2027 table, with no fallback note. */
const own2027 = (r: ReturnType<typeof calc>) => {
  expect(r.tableYear).toBe(2027);
  expect(fallback(r.notes)).toBe(false);
};

describe('2027 state tables', () => {
  it("Illinois: IL-700-T 2027, $3,025 per Line 1 allowance (the booklet's example: $31.94)", () => {
    // $800 weekly, two Line 1 and two Line 2 allowances.
    const r = calc('IL', 2027, '800', 52, { allowances: 2, additionalAllowances: 2 });
    expect(r.amount).toBe('31.94');
    own2027(r);
    // The 2026 figure ($2,925) still applies to 2026 checks.
    expect(calc('IL', 2026, '800', 52, { allowances: 2, additionalAllowances: 2 }).amount).toBe('32.13');
  });

  it('Indiana: Departmental Notice #1 (R48), 2.90% after $1,000 per exemption and $1,500 per dependent', () => {
    const r = calc('IN', 2027, '5000', 12, { allowances: 1, dependents: 1 });
    // ($60,000 - $2,500) x 2.90% / 12
    expect(r.amount).toBe('138.96');
    own2027(r);
    expect(calc('IN', 2026, '5000', 12, { allowances: 1, dependents: 1 }).amount).toBe('141.35');
  });

  it('Kentucky: 2027 K-4, 3.5% after the $3,470 standard deduction', () => {
    const r = calc('KY', 2027, '1500', 26);
    // ($39,000 - $3,470) x 3.5% / 26
    expect(r.amount).toBe('47.83');
    own2027(r);
  });

  it("North Carolina: NC-30 2027, 3.59%, rounded to the whole dollar (the publication's example: $4.00)", () => {
    // $450 weekly, single, two allowances.
    const r = calc('NC', 2027, '450', 52, { filingStatus: 'single', allowances: 2 });
    expect(r.amount).toBe('4.00');
    own2027(r);
    // A married employee takes the same $12,750 as a single one; head of household $19,125.
    expect(calc('NC', 2027, '1000', 52, { filingStatus: 'married' }).amount).toBe('27.00');
    expect(calc('NC', 2027, '1000', 52, { filingStatus: 'single' }).amount).toBe('27.00');
    expect(calc('NC', 2027, '1000', 52, { filingStatus: 'head_of_household' }).amount).toBe('23.00');
  });

  it('Virginia: $9,200 standard deduction for wages paid in 2027 (example: $2,649 semimonthly, 5 exemptions)', () => {
    // The publication rounds the annual tax to $2,602 and shows $108.42; the formula gives 108.41.
    const r = calc('VA', 2027, '2649', 24, { allowances: 5 });
    expect(r.amount).toBe('108.41');
    own2027(r);
  });

  it('Arizona and Pennsylvania: the same rates carry into 2027', () => {
    const az = calc('AZ', 2027, '2000', 26);
    expect(az.amount).toBe('40.00');
    own2027(az);
    expect(calc('AZ', 2027, '2000', 26, { rate: '3.5' }).amount).toBe('70.00');
    const pa = calc('PA', 2027, '2000', 26);
    expect(pa.amount).toBe('61.40');
    own2027(pa);
  });

  it('a state whose 2027 figures are not entered still uses 2026 and says so', () => {
    // Michigan's 2027 figures are in now (statePayrollTax.y2027.gf-B232.test.ts); Mississippi had
    // published none on 2026-12-20.
    const r = calc('MS', 2027, '5000', 12, { filingStatus: 'single' });
    expect(r.tableYear).toBe(2026);
    expect(r.notes.join(' ')).toMatch(/Mississippi withholding tables for 2027 are not in this version; the 2026 figures were used/);
  });

  it('2028 uses the 2027 table and says so', () => {
    const r = calc('IL', 2028, '2000', 26, { allowances: 1 });
    expect(r.tableYear).toBe(2027);
    // ($52,000 - $3,025) x 4.95% / 26
    expect(r.amount).toBe('93.24');
    expect(r.notes.join(' ')).toMatch(/Illinois withholding tables for 2028 are not in this version; the 2027 figures were used/);
  });
});
